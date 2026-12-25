// Runs a Node program once per test case in one process. See README.md in this
// directory. Every case gets a new module scope and restored globals.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');
const { Readable } = require('stream');
const { Worker } = require('worker_threads');

const [testsPath, cpuLimit, wallLimit, fsizeKb, program, ...programArgs] = process.argv.slice(2);
const outputLimit = Number(fsizeKb) * 1024;
const file = path.resolve(program);
const realExit = process.reallyExit.bind(process);
const { readSync, readFileSync, writeSync, writeFileSync } = fs;
const { setImmediate, clearImmediate } = globalThis;
const cpuUsage = process.cpuUsage.bind(process);
const hrtime = process.hrtime.bigint;

const tests = readFileSync(testsPath);
const source = readFileSync(file, 'utf8').replace(/^#!.*/, '');
// Compiled once: later cases also reuse the optimized machine code
const compiled = vm.compileFunction(source, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: file });

// ── Time limit ──────────────────────────────────────────────────────────────
// A busy loop blocks this thread, so another one watches the clock. clock[0]
// counts cases. When time is up it ends the process without a record, and the
// worker runs that case again on its own.
const clock = new Int32Array(new SharedArrayBuffer(4));
new Worker(`
  const { workerData: { clock, cpu, wall } } = require('worker_threads');
  let seen = -1, start, used;
  setInterval(() => {
    const now = Atomics.load(clock, 0), u = process.cpuUsage(), t = (u.user + u.system) / 1e6;
    if (now !== seen) { seen = now; start = performance.now(); used = t; return; }
    if (t - used > cpu || performance.now() - start > wall * 1000) process.kill(process.pid, 'SIGKILL');
  }, 20);
`, { eval: true, workerData: { clock, cpu: Number(cpuLimit), wall: Number(wallLimit) } }).unref();

// ── Per-case stdin, stdout and stderr ───────────────────────────────────────
let current;
const isStdin = (target) => target === 0 || target === '/dev/stdin';
const toBuffer = (data, encoding) => (typeof data === 'string'
  ? Buffer.from(data, typeof encoding === 'string' ? encoding : 'utf8')
  : Buffer.from(data.buffer, data.byteOffset, data.byteLength));

function collect(stream, data) {
  if (current.exited) return;
  stream.size += data.length;
  if (stream.size > outputLimit) realExit(0);
  stream.chunks.push(Buffer.from(data));
}

fs.readFileSync = function (target, options) {
  if (!isStdin(target)) return readFileSync.apply(fs, arguments);
  const data = current.input.subarray(current.offset);
  current.offset = current.input.length;
  const encoding = typeof options === 'string' ? options : options?.encoding;
  return encoding && encoding !== 'buffer' ? data.toString(encoding) : Buffer.from(data);
};
fs.readSync = function (fd, buffer, offset, length, position) {
  if (fd !== 0) return readSync.apply(fs, arguments);
  if (offset !== null && typeof offset === 'object') ({ offset, length, position } = offset);
  offset ??= 0;
  length ??= buffer.byteLength - offset;
  const from = typeof position === 'number' && position >= 0 ? position : current.offset;
  const chunk = current.input.subarray(from, from + length);
  toBuffer(buffer).set(chunk, offset);
  if (from === current.offset) current.offset += chunk.length;
  return chunk.length;
};
fs.writeSync = function (fd, data, a, b) {
  if (fd !== 1 && fd !== 2) return writeSync.apply(fs, arguments);
  let bytes;
  if (typeof data === 'string') bytes = Buffer.from(data, typeof b === 'string' ? b : 'utf8');
  else bytes = toBuffer(data).subarray(a ?? 0, (a ?? 0) + (b ?? data.byteLength - (a ?? 0)));
  collect(fd === 1 ? current.out : current.err, bytes);
  return bytes.length;
};
fs.writeFileSync = function (target, data, options) {
  const fd = { 1: 1, 2: 2, '/dev/stdout': 1, '/dev/stderr': 2 }[target];
  if (!fd) return writeFileSync.apply(fs, arguments);
  collect(fd === 1 ? current.out : current.err, toBuffer(data, typeof options === 'string' ? options : options?.encoding));
};
for (const name of ['stdout', 'stderr']) {
  const stream = process[name];
  stream.write = (data, encoding, callback) => {
    if (typeof encoding === 'function') callback = encoding;
    collect(name === 'stdout' ? current.out : current.err, toBuffer(data, encoding));
    if (typeof callback === 'function') process.nextTick(callback);
    return true;
  };
}
Object.defineProperty(process, 'stdin', {
  configurable: true,
  get() {
    if (!current.stdin) {
      const rest = current.input.subarray(current.offset);
      current.offset = current.input.length;
      current.stdin = new Readable({ read() {} });
      if (rest.length) current.stdin.push(rest);
      current.stdin.push(null);
      current.stdin.fd = 0;
    }
    return current.stdin;
  },
});

// ── Ending a case ───────────────────────────────────────────────────────────
const EXIT = Symbol('process.exit');
process.exit = (code) => {
  if (code !== undefined) process.exitCode = code;
  current.exited = true;
  throw EXIT;
};
process.on('uncaughtException', (error) => {
  if (error !== EXIT) realExit(0);
});
// Emitted when nothing is left to do, which is when Node would have exited
process.on('beforeExit', () => {
  if (current) finishCase();
  if (!startNext()) realExit(0);
});

const globals = new Map(Reflect.ownKeys(globalThis).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const same = (a, b) => a && a.value === b.value && a.get === b.get && a.set === b.set;
function restoreGlobals() {
  for (const key of Reflect.ownKeys(globalThis)) {
    if (!globals.has(key) && !delete globalThis[key]) realExit(0);
  }
  for (const [key, descriptor] of globals) {
    if (!same(Object.getOwnPropertyDescriptor(globalThis, key), descriptor)) {
      Object.defineProperty(globalThis, key, descriptor);
    }
  }
}

function finishCase() {
  const { out, err, startCpu, startWall } = current;
  if (Number(process.exitCode ?? 0) !== 0) realExit(0);
  const cpu = cpuUsage(startCpu);
  const wall = Number(hrtime() - startWall) / 1000;
  const record = Buffer.concat([
    Buffer.from(`#case OK 0 ${cpu.user + cpu.system} ${Math.round(wall)} 0 ${out.size} ${err.size}\n`),
    ...out.chunks, ...err.chunks,
  ]);
  for (let done = 0; done < record.length;) done += writeSync(1, record, done);
  current = null;
}

let position = 0;
function startNext() {
  if (position + 4 > tests.length) return false;
  const length = tests.readUInt32LE(position);
  const input = tests.subarray(position + 4, position + 4 + length);
  position += 4 + length;

  restoreGlobals();
  process.exitCode = undefined;
  process.argv = [process.argv[0], file, ...programArgs];
  for (const id of Object.keys(require.cache)) if (id !== __filename) delete require.cache[id];
  current = { input, offset: 0, out: { chunks: [], size: 0 }, err: { chunks: [], size: 0 } };

  setImmediate(() => {
    Atomics.add(clock, 0, 1);
    current.startCpu = cpuUsage();
    current.startWall = hrtime();
    const module = { exports: {}, id: '.', filename: file, loaded: false, children: [], paths: [] };
    const programRequire = createRequire(file);
    programRequire.main = module;
    compiled.call(module.exports, module.exports, programRequire, module, file, path.dirname(file));
    module.loaded = true;
  });
  return true;
}
startNext();
