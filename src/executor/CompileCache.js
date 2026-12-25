import fs from 'fs/promises';
import path from 'path';
import logger from '../utils/logger.js';

// Charged to every entry on top of its files, so that empty entries (cached
// compile errors) still count towards the size limit.
const ENTRY_OVERHEAD_BYTES = 64 * 1024;

/**
 * On-disk cache of compiled submissions, so that N test cases of the same code
 * compile once instead of N times.
 *
 * - Concurrent requests for the same key share a single compile.
 * - Entries are evicted least-recently-used first once maxBytes is exceeded,
 *   but never while a job is still copying from them.
 *
 * The directory belongs to one worker process and is wiped on first use.
 */
class CompileCache {
  constructor({ dir, maxBytes, failureTtlMs = 60000 }) {
    this.root = dir;
    this.maxBytes = maxBytes;
    this.failureTtlMs = failureTtlMs;
    this.entries = new Map(); // key -> entry, least recently used first
    this.totalBytes = 0;
    this.nextDirId = 0;
    this.initPromise = null;
  }

  /**
   * Run `consume` with the compiled output for `key`, compiling it if needed.
   *
   * @param {string} key - Must cover everything that affects the compile
   * @param {(dir: string) => Promise<{failure: object|null, cacheable: boolean}>} compile
   *   Writes the compiled files into `dir`, or reports a failure
   * @param {(entry: {dir: string, failure: object|null, hit: boolean}) => Promise<any>} consume
   *   `dir` holds files only when `failure` is null, and only until this resolves
   */
  async use(key, compile, consume) {
    let entry = this.entries.get(key);
    if (entry?.expiresAt && Date.now() >= entry.expiresAt) {
      this.forget(entry);
      entry = null;
    }

    const hit = Boolean(entry);
    if (entry) {
      // Move to the most-recently-used end
      this.entries.delete(key);
    } else {
      entry = {
        key,
        dir: path.join(this.root, String(this.nextDirId++)),
        bytes: 0,
        refs: 0,
        expiresAt: null,
      };
      entry.ready = this.build(entry, compile);
    }
    this.entries.set(key, entry);

    // Taken before the first await, so eviction can never race with this job
    entry.refs++;
    try {
      const failure = await entry.ready;
      return await consume({ dir: entry.dir, failure, hit });
    } finally {
      entry.refs--;
      await this.cleanup(entry);
    }
  }

  async build(entry, compile) {
    try {
      await this.init();
      await fs.mkdir(entry.dir, { mode: 0o700 });

      const { failure, cacheable } = await compile(entry.dir);
      if (!cacheable) {
        this.forget(entry);
      } else {
        entry.bytes = ENTRY_OVERHEAD_BYTES;
        if (failure) {
          entry.expiresAt = Date.now() + this.failureTtlMs;
          await fs.rm(entry.dir, { recursive: true, force: true });
        } else {
          entry.bytes += await directorySize(entry.dir);
        }
        this.totalBytes += entry.bytes;
      }
      return failure;
    } catch (error) {
      this.forget(entry);
      throw error;
    }
  }

  init() {
    this.initPromise ??= (async () => {
      await fs.rm(this.root, { recursive: true, force: true });
      await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    })().catch((error) => {
      this.initPromise = null; // let the next job retry
      throw error;
    });
    return this.initPromise;
  }

  /** Stop serving an entry. Its files go once the last user is done. */
  forget(entry) {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    this.totalBytes -= entry.bytes;
    entry.bytes = 0;
    entry.forgotten = true;
  }

  async cleanup(released) {
    const stale = [];
    if (released.forgotten && released.refs === 0) stale.push(released);

    for (const entry of this.entries.values()) {
      if (this.totalBytes <= this.maxBytes) break;
      if (entry.refs > 0) continue;
      this.forget(entry);
      stale.push(entry);
    }

    for (const entry of stale) {
      try {
        await fs.rm(entry.dir, { recursive: true, force: true });
      } catch (error) {
        // The result is already known; a leftover directory must not fail it
        logger.warn({ event: 'compile_cache_cleanup_failed', dir: entry.dir, error: error.message });
      }
    }
  }
}

async function directorySize(dir) {
  let total = 0;
  for (const item of await fs.readdir(dir, { withFileTypes: true })) {
    const itemPath = path.join(dir, item.name);
    total += item.isDirectory()
      ? await directorySize(itemPath)
      : (await fs.lstat(itemPath)).size;
  }
  return total;
}

export default CompileCache;
