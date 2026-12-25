import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import CompileCache from '../src/executor/CompileCache.js';

const MB = 1024 * 1024;

describe('CompileCache', () => {
  let parent;
  let dir;
  let compiles;

  beforeEach(async () => {
    parent = await fs.mkdtemp(path.join(os.tmpdir(), 'compile-cache-test-'));
    dir = path.join(parent, 'cache');
    compiles = 0;
  });
  afterEach(() => fs.rm(parent, { recursive: true, force: true }));

  const compileTo = (content) => async (out) => {
    compiles++;
    await fs.writeFile(path.join(out, 'main'), content);
    return { failure: null, cacheable: true };
  };
  const failWith = (failure, cacheable) => async () => {
    compiles++;
    return { failure, cacheable };
  };
  const readMain = ({ dir: entryDir }) => fs.readFile(path.join(entryDir, 'main'), 'utf-8');

  it('compiles once for concurrent and later jobs with the same key', async () => {
    const cache = new CompileCache({ dir, maxBytes: MB });
    const job = () => cache.use('a', compileTo('A'), readMain);

    assert.deepStrictEqual(await Promise.all([job(), job(), job()]), ['A', 'A', 'A']);
    assert.strictEqual(await job(), 'A');
    assert.strictEqual(compiles, 1);
  });

  it('keeps different keys apart', async () => {
    const cache = new CompileCache({ dir, maxBytes: MB });
    assert.strictEqual(await cache.use('a', compileTo('A'), readMain), 'A');
    assert.strictEqual(await cache.use('b', compileTo('B'), readMain), 'B');
    assert.strictEqual(compiles, 2);
  });

  it('reuses a compile error until it expires', async () => {
    const cache = new CompileCache({ dir, maxBytes: MB, failureTtlMs: 50 });
    const job = () => cache.use('a', failWith('syntax error', true), async (e) => e.failure);

    assert.strictEqual(await job(), 'syntax error');
    assert.strictEqual(await job(), 'syntax error');
    assert.strictEqual(compiles, 1);

    await new Promise((resolve) => setTimeout(resolve, 80));
    await job();
    assert.strictEqual(compiles, 2);
  });

  it('retries after uncacheable failures and thrown errors', async () => {
    const cache = new CompileCache({ dir, maxBytes: MB });
    assert.strictEqual(await cache.use('a', failWith('timeout', false), async (e) => e.failure), 'timeout');
    await assert.rejects(cache.use('a', async () => { throw new Error('boom'); }, readMain), /boom/);
    assert.strictEqual(await cache.use('a', compileTo('A'), readMain), 'A');
    assert.deepStrictEqual((await fs.readdir(dir)).length, 1);
  });

  it('evicts the least recently used entry, but never one in use', async () => {
    const cache = new CompileCache({ dir, maxBytes: 2.5 * MB });
    const big = 'x'.repeat(MB);

    await cache.use('a', compileTo(big), async (a) => {
      await cache.use('b', compileTo(big), readMain);
      await cache.use('c', compileTo(big), readMain); // over the limit: b goes, a is busy
      assert.strictEqual(await readMain(a), big);
    });
    assert.deepStrictEqual([...cache.entries.keys()], ['a', 'c']);
    assert.strictEqual((await fs.readdir(dir)).length, 2);
  });
});
