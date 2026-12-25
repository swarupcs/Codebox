import { describe, it } from 'node:test';
import assert from 'node:assert';
import { runTestCases, summarizeTestCases } from '../src/executor/testCases.js';
import { buildBatchCommand, packTests, parseBatchOutput } from '../src/executor/IsolateExecutor.js';
import { getLanguageById, getStatusById } from '../src/languages/index.js';

const tests = (n) => Array.from({ length: n }, (_, i) => ({ stdin: String(i), expected_output: String(i) }));
const ok = (stdout) => ({ status: getStatusById(3), stdout, time: '0.001', memory: 1000 });
const crash = () => ({ status: getStatusById(11), stdout: null, stderr: 'boom', exit_code: 1 });
const echo = async ({ stdin }) => ok(stdin);
const echoAll = async (group) => group.map(({ stdin }) => ok(stdin));
const ids = ({ results }) => results.map((result) => result.status.id);

describe('runTestCases', () => {
  it('runs everything in growing batches', async () => {
    const sizes = [];
    const outcome = await runTestCases(tests(500), {
      runOne: () => assert.fail('not needed'),
      runBatch: (group) => { sizes.push(group.length); return echoAll(group); },
      seconds: 5,
    });
    assert.deepStrictEqual(sizes, [10, 100, 390]);
    assert.deepStrictEqual(outcome.results.map((result) => result.stdout), tests(500).map((test) => test.stdin));
  });

  it('runs big batches as two halves while a slot is free', async () => {
    const sizes = [];
    let borrowed = 0;
    let free = true;
    const outcome = await runTestCases(tests(1200), {
      runOne: () => assert.fail('not needed'),
      runBatch: async (group) => {
        sizes.push(group.length);
        if (sizes.length === 5) free = false;
        // The second half finishes first; the order must not change
        await new Promise((resolve) => { setTimeout(resolve, sizes.length % 2 ? 1 : 10); });
        return echoAll(group);
      },
      borrowSlot: () => { if (!free) return null; borrowed++; return () => { borrowed--; }; },
      seconds: 5,
    });
    assert.deepStrictEqual(sizes, [10, 50, 50, 250, 250, 590]);
    assert.strictEqual(borrowed, 0);
    assert.deepStrictEqual(outcome.results.map((result) => result.stdout), tests(1200).map((test) => test.stdin));
  });

  it('keeps the right verdicts when a half ends early, and then stops splitting', async () => {
    for (const bad of [20, 80]) {
      let borrowed = 0;
      const outcome = await runTestCases(tests(500), {
        runOne: async (test) => (Number(test.stdin) === bad ? crash() : echo(test)),
        runBatch: async (group) => {
          const at = group.findIndex(({ stdin }) => Number(stdin) === bad);
          return echoAll(at < 0 ? group : group.slice(0, at));
        },
        borrowSlot: () => { borrowed++; return () => {}; },
        stopOnFailure: false,
        seconds: 5,
      });
      const expected = tests(500).map((_, i) => (i === bad ? 11 : 3));
      assert.deepStrictEqual([ids(outcome), borrowed], [expected, 1]);
    }
  });

  it('waits for the other half and returns the slot when one throws', async () => {
    let returned = 0;
    let done = 0;
    await assert.rejects(runTestCases(tests(300), {
      runOne: echo,
      runBatch: async (group) => {
        if (group.length === 10) return echoAll(group);
        if (group[0].stdin === '10') throw new Error('no sandbox');
        await new Promise((resolve) => { setTimeout(resolve, 20); });
        done++;
        return echoAll(group);
      },
      borrowSlot: () => () => { returned++; },
      seconds: 5,
    }), /no sandbox/);
    assert.deepStrictEqual([returned, done], [1, 1]);
  });

  it('stops at the first failure, or runs the rest', async () => {
    const cases = tests(20);
    cases[3].expected_output = 'x';
    const options = { runOne: echo, runBatch: echoAll, seconds: 5 };
    assert.deepStrictEqual(ids(await runTestCases(cases, options)), [3, 3, 3, 4]);
    const all = await runTestCases(cases, { ...options, stopOnFailure: false });
    assert.deepStrictEqual([all.results.length, ids(all)[3], ids(all)[19]], [20, 4, 3]);
  });

  it('never fails a program because its cases shared a process', async () => {
    // From the 5th case on, leftovers of earlier cases spoil the output
    const runBatch = async (group) => group.map(({ stdin }, i) => ok(i < 4 ? stdin : 'spoiled'));
    const outcome = await runTestCases(tests(50), { runOne: echo, runBatch, seconds: 5 });
    assert.deepStrictEqual([outcome.results.length, ...new Set(ids(outcome))], [50, 3]);
  });

  it('runs the case a batch could not finish on its own', async () => {
    const runOne = async (test) => (test.stdin === '7' ? crash() : echo(test));
    const runBatch = async (group) => echoAll(group.filter(({ stdin }) => Number(stdin) < 7));
    const outcome = await runTestCases(tests(50), { runOne, runBatch, seconds: 5 });
    assert.strictEqual(outcome.results.length, 8);
    const summary = summarizeTestCases(tests(50), outcome, 5);
    assert.deepStrictEqual([summary.status.id, summary.stderr, summary.tests_passed], [11, 'boom', 7]);
  });

  it('limits the output of all cases together', async () => {
    const megabyte = 'x'.repeat(1024 * 1024);
    const cases = tests(40).map(({ stdin }) => ({ stdin }));
    const outcome = await runTestCases(cases, { runOne: async () => ok(megabyte), stopOnFailure: false, seconds: 5 });
    assert.strictEqual(outcome.results.length, 17);
    assert.strictEqual(outcome.results[16].status.description, 'Output Limit Exceeded');
  });

  it('reports the time limit for all cases together', async () => {
    const runOne = async (test) => { await new Promise((resolve) => { setTimeout(resolve, 30); }); return echo(test); };
    const outcome = await runTestCases(tests(100), { runOne, seconds: 0.1 });
    const summary = summarizeTestCases(tests(100), outcome, 0.1);
    assert.strictEqual(summary.status.id, 5);
    assert(summary.tests_passed > 0 && summary.tests_passed < 100);
  });
});

describe('runner protocol', () => {
  it('builds a command for every language with a runner', () => {
    const command = (id) => buildBatchCommand({
      language: getLanguageById(id), memory_limit: 128000, cpu_time_limit: 2, wall_time_limit: 10, max_file_size: 1024, command_line_arguments: 'a b',
    });
    const dir = '/usr/local/lib/codebox';
    assert.strictEqual(command(54), `exec ${dir}/runmany _tests.bin 2 10 1024 ./main a b`);
    assert.strictEqual(command(71), `exec python3 ${dir}/runmany.py _tests.bin 2 10 1024 main.py a b`);
    assert.match(command(62), /^exec java .*-Xmx88m .*-cp \/usr\/local\/lib\/codebox RunMany _tests\.bin 2 10 1024 Main a b$/);
    assert.match(command(74), /^exec node .* \/usr\/local\/lib\/codebox\/runmany\.cjs _tests\.bin 2 10 1024 ts-main\.js a b$/);
  });

  it('packs inputs and parses records, ignoring an unfinished one', () => {
    assert.deepStrictEqual([...packTests([{ stdin: 'é' }, { stdin: '' }])], [2, 0, 0, 0, 0xc3, 0xa9, 0, 0, 0, 0]);
    const parsed = parseBatchOutput(Buffer.from('#case OK 0 1500 2000 900 4 1\né\n!e#case SG 11 1 1 900 0 0\n#case OK 0 1 1 1 50 0\ncut'));
    assert.deepStrictEqual(parsed.map((item) => [item.stdout, item.stderr, item.isoStatus, item.exitSignal]),
      [['é\n!', 'e', null, null], ['', '', 'SG', 11]]);
  });
});
