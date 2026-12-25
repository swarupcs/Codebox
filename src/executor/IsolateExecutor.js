import { execFile } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import logger from '../utils/logger.js';
import config from '../utils/config.js';
import { getStatusById, MEMORY_LIMIT_EXCEEDED, OUTPUT_LIMIT_EXCEEDED } from '../languages/index.js';
import CompileCache from './CompileCache.js';

const execFileAsync = promisify(execFile);

const MULTI_FILE_LANGUAGE_ID = 89;

// Per-run files the worker keeps in /box; never part of a cached compile.
const IO_FILES = ['_stdin.txt', '_stdout.txt', '_stderr.txt'];

// Atomic box-ID counter (0-999). Safe in single-threaded Node.js event loop.
let nextBoxId = 0;
function allocateBoxId() {
  const id = nextBoxId;
  nextBoxId = (nextBoxId + 1) % 1000;
  return id;
}

const DEFAULT_FILE_SIZE_KB = 1024;

// Output of a failed run is only ever displayed, so it is cut to this length.
// A successful run keeps all of it (max_file_size is the bound): it is graded,
// possibly by the client, and a cut would turn a right answer into a wrong one.
const MAX_FAILED_OUTPUT_LENGTH = 65536;

// The runtime hit the heap limit we gave it and exited by itself.
const HEAP_EXHAUSTED = /java\.lang\.OutOfMemoryError|JavaScript heap out of memory/;

function truncate(text) {
  return text && text.length > MAX_FAILED_OUTPUT_LENGTH
    ? text.slice(0, MAX_FAILED_OUTPUT_LENGTH) + '\n[truncated]'
    : text;
}

/**
 * Command line that runs the program, with the language's limit-aware flags.
 * `exec` replaces the shell, so isolate sees the signal that ended the program
 * (SIGSEGV, SIGFPE, ...) rather than the shell's 128+n exit code.
 */
export function buildRunCommand({ language, memory_limit, command_line_arguments }) {
  let cmd = language.run_cmd;
  if (language.run_flags) {
    const heapMb = Math.max(16, Math.floor(memory_limit / 1024) - language.runtime_overhead_mb);
    const flags = language.run_flags.replace('{heap_mb}', heapMb);
    cmd = cmd.replace(/^\S+/, (runtime) => `${runtime} ${flags}`);
  }
  if (command_line_arguments) cmd += ` ${command_line_arguments}`;
  return `exec ${cmd}`;
}

class IsolateExecutor {
  constructor() {
    this.compileCache = new CompileCache({
      dir: config.compileCache.dir,
      maxBytes: config.compileCache.maxMb * 1024 * 1024,
    });
  }

  /**
   * Execute a submission inside an isolate sandbox.
   */
  async execute(submission) {
    const { language } = submission;

    try {
      // Without source_code the ZIP may carry its own run script, which is only
      // known after extraction, so those submissions are not cached.
      if (language.compile_cmd && submission.source_code) {
        return await this.executeCompiled(submission);
      }
      return await this.withBox((boxId, workDir) => this.executeInBox(boxId, workDir, submission));
    } catch (error) {
      logger.error({
        event: 'isolate_execution_error',
        token: submission.token,
        error: error.message,
      });
      return {
        status: getStatusById(13),
        message: error.message,
        time: null,
        wall_time: null,
        memory: null,
        stdout: null,
        stderr: null,
        compile_output: null,
        exit_code: null,
        exit_signal: null,
      };
    }
  }

  /**
   * Init a sandbox, hand it to `fn`, and always clean it up.
   */
  async withBox(fn) {
    const boxId = allocateBoxId();
    try {
      const { stdout: initOut } = await execFileAsync('isolate', [
        '--init', `--box-id=${boxId}`, '--cg',
      ]);
      const boxDir = initOut.trim();               // e.g. /var/local/lib/isolate/0
      const workDir = path.join(boxDir, 'box');    // host path: <root>/box/ maps to /box inside sandbox
      return await fn(boxId, workDir);
    } finally {
      try {
        await execFileAsync('isolate', ['--cleanup', `--box-id=${boxId}`, '--cg']);
      } catch { /* ignore */ }
    }
  }

  /**
   * Compiled language: compile in one sandbox (or reuse an earlier compile),
   * then run in a fresh one. The cached files are saved before any submitted
   * code has run and are only ever copied out, so a run cannot alter them.
   */
  async executeCompiled(submission) {
    return this.compileCache.use(
      this.compileKey(submission),
      (cacheDir) => this.withBox(async (boxId, workDir) => {
        await this.writeInputs(workDir, { ...submission, stdin: '' });
        const { failure, cacheable } = await this.compile(boxId, workDir, submission);
        if (!failure) {
          await Promise.all(IO_FILES.map((name) => fs.rm(path.join(workDir, name), { force: true })));
          await this.copyDir(workDir, cacheDir);
        }
        return { failure, cacheable };
      }),
      async ({ dir, failure, hit }) => {
        logger.info({ event: 'compile_cache', token: submission.token, hit });
        if (failure) return { ...failure };

        return this.withBox(async (boxId, workDir) => {
          // stdin goes first: the cache never contains IO_FILES, so nothing
          // from the submission (e.g. a symlink) can redirect this write.
          await this.writeStdin(workDir, submission);
          await this.copyDir(dir, workDir);
          return this.run(boxId, workDir, submission);
        });
      },
    );
  }

  /**
   * Hash of everything that can change the result of a compile.
   */
  compileKey(submission) {
    const { language } = submission;
    return createHash('sha256').update(JSON.stringify([
      language.source_file,
      language.compile_cmd,
      submission.source_code,
      submission.compiler_options || null,
      submission.additional_files || null,
      this.compileMemoryLimit(submission),
      submission.max_processes_and_or_threads,
    ])).digest('hex');
  }

  compileMemoryLimit(submission) {
    return Math.max(submission.memory_limit, submission.language.min_memory || 0);
  }

  /**
   * Everything in a single sandbox: interpreted languages and ZIP-only submissions.
   */
  async executeInBox(boxId, workDir, submission) {
    const { language } = submission;

    await this.writeInputs(workDir, submission);

    // ── Multi-file program: language 89 or ZIP with run script ─────
    if (language.id === MULTI_FILE_LANGUAGE_ID) {
      return await this.executeMultiFile(boxId, workDir, submission);
    }
    // Detect multi-file mode: empty source_code + additional_files with run script
    if (!submission.source_code && submission.additional_files) {
      for (const name of ['run', 'run.sh']) {
        try {
          await fs.access(path.join(workDir, name));
          return await this.executeMultiFile(boxId, workDir, submission);
        } catch { /* try next */ }
      }
    }

    if (language.compile_cmd) {
      const { failure } = await this.compile(boxId, workDir, submission);
      if (failure) return failure;
    }

    return this.run(boxId, workDir, submission);
  }

  /**
   * Write source code, stdin and additional files into a sandbox.
   */
  async writeInputs(workDir, submission) {
    const { language } = submission;

    // Skip if empty or multi-file
    if (submission.source_code && language.source_file) {
      await fs.writeFile(path.join(workDir, language.source_file), submission.source_code);
    }
    await this.writeStdin(workDir, submission);
    if (submission.additional_files) {
      await this.extractAdditionalFiles(workDir, submission);
    }
  }

  async writeStdin(workDir, submission) {
    await fs.writeFile(path.join(workDir, '_stdin.txt'), submission.stdin || '');
  }

  /**
   * Copy a directory's contents, keeping modes and symlinks (never following them).
   */
  async copyDir(from, to) {
    await execFileAsync('cp', ['-a', `${from}/.`, to]);
  }

  /**
   * Compile the submission in place.
   * Returns { failure, cacheable }; failure is null on success. Timeouts, kills
   * and out-of-memory depend on load, so those failures are not cacheable.
   */
  async compile(boxId, workDir, submission) {
    let compileCmd = submission.language.compile_cmd;
    if (submission.compiler_options) {
      compileCmd += ` ${submission.compiler_options}`;
    }
    const result = await this.runIsolate(boxId, workDir, {
      cmd: compileCmd,
      timeLimit: config.execution.compileCpuTimeLimit,
      wallTimeLimit: config.execution.compileWallTimeLimit,
      memoryLimit: this.compileMemoryLimit(submission),
      processes: submission.max_processes_and_or_threads,
    });

    if (result.exitCode === 0 && !result.isoStatus) {
      return { failure: null, cacheable: true };
    }
    return {
      cacheable: result.isoStatus === 'RE' && !result.oomKilled,
      failure: {
        status: getStatusById(6),
        compile_output: result.stderr || result.stdout || result.message,
        time: null,
        wall_time: null,
        memory: null,
        stdout: null,
        stderr: null,
        exit_code: result.exitCode,
        exit_signal: result.exitSignal,
      },
    };
  }

  /**
   * Run the (already compiled) program against the submission's stdin.
   */
  async run(boxId, workDir, submission) {
    const result = await this.runIsolate(boxId, workDir, {
      cmd: buildRunCommand(submission),
      stdinFile: path.join(workDir, '_stdin.txt'),
      timeLimit: submission.cpu_time_limit,
      wallTimeLimit: submission.wall_time_limit,
      memoryLimit: submission.memory_limit,
      processes: submission.max_processes_and_or_threads,
      fsize: submission.max_file_size || DEFAULT_FILE_SIZE_KB,
    });

    return this.buildResult(result, submission);
  }

  /**
   * Multi-file program (language_id 89): compile + run scripts from ZIP.
   */
  async executeMultiFile(boxId, workDir, submission) {
    // Verify run script exists (check both 'run' and 'run.sh')
    let runScript = null;
    for (const name of ['run', 'run.sh']) {
      try {
        await fs.access(path.join(workDir, name));
        runScript = name;
        break;
      } catch { /* try next */ }
    }
    if (!runScript) {
      return {
        status: getStatusById(6),
        compile_output: 'Multi-file program requires a "run" (or "run.sh") script in the ZIP archive',
        time: null,
        wall_time: null,
        memory: null,
        stdout: null,
        stderr: null,
        exit_code: null,
        exit_signal: null,
      };
    }

    const stdinPath = path.join(workDir, '_stdin.txt');

    // Optional compile step (check both 'compile' and 'compile.sh')
    let compileScript = null;
    for (const name of ['compile', 'compile.sh']) {
      try {
        await fs.access(path.join(workDir, name));
        compileScript = name;
        break;
      } catch { /* try next */ }
    }

    if (compileScript) {
      const compileResult = await this.runIsolate(boxId, workDir, {
        cmd: `bash /box/${compileScript}`,
        timeLimit: config.execution.compileCpuTimeLimit,
        wallTimeLimit: config.execution.compileWallTimeLimit,
        memoryLimit: Math.max(submission.memory_limit, 512000),
        processes: submission.max_processes_and_or_threads,
      });

      if (compileResult.exitCode !== 0 || compileResult.isoStatus) {
        return {
          status: getStatusById(6),
          compile_output: compileResult.stderr || compileResult.stdout || compileResult.message,
          time: null,
          wall_time: null,
          memory: null,
          stdout: null,
          stderr: null,
          exit_code: compileResult.exitCode,
          exit_signal: compileResult.exitSignal,
        };
      }
    }

    // Run
    const result = await this.runIsolate(boxId, workDir, {
      cmd: `bash /box/${runScript}`,
      stdinFile: stdinPath,
      timeLimit: submission.cpu_time_limit,
      wallTimeLimit: submission.wall_time_limit,
      memoryLimit: submission.memory_limit,
      processes: submission.max_processes_and_or_threads,
      fsize: submission.max_file_size || DEFAULT_FILE_SIZE_KB,
    });

    return this.buildResult(result, submission);
  }

  /**
   * Core isolate invocation.
   * Returns { stdout, stderr, outputLimitHit, time, wallTime, memory, exitCode, exitSignal, isoStatus }.
   */
  async runIsolate(boxId, workDir, opts) {
    const { cmd, stdinFile, timeLimit, wallTimeLimit, memoryLimit, processes, fsize = 10240 } = opts;

    const metaPath = `/tmp/isolate-meta-${boxId}.txt`;

    // Sandbox-relative paths (used by isolate flags)
    const sandboxStdout = '/box/_stdout.txt';
    const sandboxStderr = '/box/_stderr.txt';

    // Host paths (for reading results after execution)
    const hostStdoutPath = path.join(workDir, '_stdout.txt');
    const hostStderrPath = path.join(workDir, '_stderr.txt');

    const args = [
      `--box-id=${boxId}`,
      '--cg',
      `--cg-mem=${memoryLimit}`,           // cgroup memory limit (KB)
      `--meta=${metaPath}`,                // host path (written by parent process)
      `--time=${timeLimit}`,
      `--wall-time=${wallTimeLimit}`,
      `--processes=${processes}`,
      `--fsize=${fsize}`,                     // max output file size (KB)
      `--stdout=${sandboxStdout}`,          // sandbox path
      `--stderr=${sandboxStderr}`,          // sandbox path
      '--dir=/etc:noexec',                 // read-only /etc (Java, Python need it)
      '--dir=/tmp=',                       // writable /tmp
      '--env=PATH=/usr/local/bin:/usr/bin:/bin',
      '--env=HOME=/box',
      '--env=LANG=C.UTF-8',
    ];

    if (stdinFile) {
      args.push(`--stdin=/box/_stdin.txt`);  // sandbox path (file written to workDir on host)
    }

    args.push('--run', '--', '/bin/sh', '-c', `cd /box && ${cmd}`);

    try {
      await execFileAsync('isolate', args, {
        timeout: (wallTimeLimit + 10) * 1000,
      });
    } catch {
      // isolate exits non-zero on TLE, RE, etc. — that's normal
    }

    // Read outputs from HOST paths
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    try { stdout = await fs.readFile(hostStdoutPath); } catch { /* empty */ }
    try { stderr = await fs.readFile(hostStderrPath); } catch { /* empty */ }

    // Parse meta file (isolate's precise measurements)
    const meta = await this.parseMeta(metaPath);

    return {
      stdout: stdout.toString('utf-8'),
      stderr: stderr.toString('utf-8'),
      outputLimitHit: stdout.length >= fsize * 1024,
      ...meta,
    };
  }

  /**
   * Parse isolate's meta file.
   * Format: key:value per line.
   * Keys: time, time-wall, max-rss, cg-mem, status, exitcode, exitsig, message, killed
   */
  async parseMeta(metaPath) {
    const defaults = {
      time: null,
      wallTime: null,
      memory: null,
      exitCode: 0,
      exitSignal: null,
      isoStatus: null,
      oomKilled: false,
      message: null,
    };

    try {
      const content = await fs.readFile(metaPath, 'utf-8');
      const meta = {};
      for (const line of content.split('\n')) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
        }
      }

      return {
        time: meta.time ? parseFloat(meta.time) : null,
        wallTime: meta['time-wall'] ? parseFloat(meta['time-wall']) : null,
        memory: meta['max-rss'] ? parseInt(meta['max-rss']) : (meta['cg-mem'] ? parseInt(meta['cg-mem']) : null),
        // No exit code when the program was killed by a signal or a limit
        exitCode: meta.exitcode ? parseInt(meta.exitcode) : (meta.status ? null : 0),
        exitSignal: meta.exitsig ? parseInt(meta.exitsig) : null,
        isoStatus: meta.status || null,   // RE, SG, TO, XX
        oomKilled: 'cg-oom-killed' in meta,
        message: meta.message || null,
      };
    } catch {
      return defaults;
    }
  }

  /**
   * Extract base64-encoded ZIP into the work directory.
   */
  async extractAdditionalFiles(workDir, submission) {
    const tmpZip = path.join(workDir, '_additional.zip');

    try {
      const zipBuffer = Buffer.from(submission.additional_files, 'base64');
      await fs.writeFile(tmpZip, zipBuffer);

      // Path traversal check
      const { stdout: listing } = await execFileAsync('unzip', ['-l', tmpZip]);
      if (listing.includes('../') || listing.includes('/..')) {
        throw new Error('ZIP archive contains path traversal entries');
      }

      await execFileAsync('unzip', ['-n', '-qq', tmpZip, '-d', workDir]);
      await fs.unlink(tmpZip);

      logger.info({
        event: 'additional_files_extracted',
        token: submission.token,
        size: zipBuffer.length,
      });
    } catch (error) {
      try { await fs.unlink(tmpZip); } catch { /* ignore */ }
      throw new Error(`Failed to extract additional files: ${error.message}`);
    }
  }

  /**
   * Map isolate meta to a Judge0-compatible result object.
   */
  buildResult(result, submission) {
    const failed = result.isoStatus !== null || result.exitCode !== 0;
    let status;

    if (result.outputLimitHit) {
      // Some runtimes ignore the failed write and exit 0 with output missing
      status = OUTPUT_LIMIT_EXCEEDED;
    } else if (failed && result.isoStatus !== 'TO'
        && (result.oomKilled || HEAP_EXHAUSTED.test(result.stderr))) {
      status = MEMORY_LIMIT_EXCEEDED;
    } else if (result.isoStatus === 'TO') {
      status = getStatusById(5);            // Time Limit Exceeded
    } else if (result.isoStatus === 'SG') {
      // Killed by signal
      const sig = result.exitSignal;
      if (sig === 11) status = getStatusById(7);       // SIGSEGV
      else if (sig === 8) status = getStatusById(9);   // SIGFPE
      else if (sig === 6) status = getStatusById(10);  // SIGABRT
      else if (sig === 25) status = getStatusById(8);  // SIGXFSZ
      else if (sig === 9) status = getStatusById(5);   // SIGKILL → TLE/MLE
      else status = getStatusById(12);                 // Other
    } else if (result.isoStatus === 'RE') {
      status = getStatusById(11);           // NZEC
    } else if (result.isoStatus === 'XX') {
      status = getStatusById(13);           // Internal Error
    } else if (result.exitCode === 0) {
      status = getStatusById(3);            // Accepted
    } else {
      status = getStatusById(11);           // NZEC
    }

    let stdout = status.id === 3 ? result.stdout : truncate(result.stdout);
    let stderr = truncate(result.stderr);

    // Merge stderr into stdout if requested
    if (submission.redirect_stderr_to_stdout) {
      stdout = (stdout || '') + (stderr ? '\n' + stderr : '');
      stderr = null;
    }

    return {
      status,
      stdout: stdout || null,
      stderr: stderr || null,
      compile_output: null,
      time: result.time != null ? result.time.toFixed(3) : null,
      wall_time: result.wallTime != null ? result.wallTime.toFixed(3) : null,
      memory: result.memory != null ? result.memory : null,
      exit_code: result.exitCode,
      exit_signal: result.exitSignal,
      message: result.message,
    };
  }
}

export default IsolateExecutor;
