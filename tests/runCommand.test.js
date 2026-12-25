import { describe, it } from 'node:test';
import assert from 'node:assert';
import IsolateExecutor, { buildRunCommand } from '../src/executor/IsolateExecutor.js';
import { getLanguageById } from '../src/languages/index.js';

const submission = (id, extra = {}) => ({ language: getLanguageById(id), memory_limit: 128000, ...extra });

describe('buildRunCommand', () => {
  it('runs plain programs directly, with arguments', () => {
    assert.strictEqual(buildRunCommand(submission(54, { command_line_arguments: '1 2' })), 'exec ./main 1 2');
  });

  it('gives Java and Node a heap that fits the memory limit', () => {
    assert.match(buildRunCommand(submission(62)), /^exec java .*-Xmx88m -cp \S+ Main$/);
    assert.match(buildRunCommand(submission(62, { memory_limit: 512000 })), /-Xmx463m /);
    assert.match(buildRunCommand(submission(62, { memory_limit: 0 })), /-Xmx16m /);
    assert.match(buildRunCommand(submission(63)), /^exec node .*--max-old-space-size=80 .* main\.js$/);
    assert.match(buildRunCommand(submission(74)), /^exec node .*--max-old-space-size=80 .* ts-main\.js$/);
  });
});

describe('buildResult', () => {
  const executor = new IsolateExecutor();
  const verdict = (result) => executor.buildResult({
    stdout: '', stderr: '', exitCode: 0, exitSignal: null, isoStatus: null, oomKilled: false, outputLimitHit: false, ...result,
  }, {});

  it('keeps all output of a successful run and cuts it for a failed one', () => {
    const long = 'x'.repeat(200000);
    assert.strictEqual(verdict({ stdout: long }).stdout, long);
    assert(verdict({ stdout: long, exitCode: 1, isoStatus: 'RE' }).stdout.endsWith('[truncated]'));
  });

  it('names the reason a run failed', () => {
    const name = (result) => verdict(result).status.description;
    assert.strictEqual(name({ isoStatus: 'SG', exitSignal: 9, exitCode: null, oomKilled: true }), 'Memory Limit Exceeded');
    assert.strictEqual(name({ isoStatus: 'RE', exitCode: 1, stderr: 'java.lang.OutOfMemoryError: Java heap space' }), 'Memory Limit Exceeded');
    assert.strictEqual(name({ isoStatus: 'TO', exitCode: null }), 'Time Limit Exceeded');
    assert.strictEqual(name({ outputLimitHit: true }), 'Output Limit Exceeded');
    assert.strictEqual(name({ isoStatus: 'SG', exitSignal: 11, exitCode: null }), 'Runtime Error (SIGSEGV)');
    assert.strictEqual(name({ isoStatus: 'RE', exitCode: 1 }), 'Runtime Error (NZEC)');
    // Printing the words is not running out of memory
    assert.strictEqual(name({ stderr: 'java.lang.OutOfMemoryError' }), 'Accepted');
  });
});
