import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Store } from './store.js';

/** A folder of small JSON files. Enough for one process; use your database for more. */
export function fileStore(dir: string): Store {
  const path = (k: string) => join(dir, `${createHash('sha256').update(k).digest('hex')}.json`);
  const ready = mkdir(dir, { recursive: true, mode: 0o700 });
  return {
    async get<T>(k: string) { await ready; try { return JSON.parse(await readFile(path(k), 'utf8')) as T; } catch { return undefined; } },
    async put(k, v) { await ready; const tmp = `${path(k)}.${process.pid}.tmp`; await writeFile(tmp, JSON.stringify(v), { mode: 0o600 }); await rename(tmp, path(k)); },
    async create(k, v) { await ready; try { await writeFile(path(k), JSON.stringify(v), { flag: 'wx', mode: 0o600 }); return true; } catch (e: any) { if (e?.code === 'EEXIST') return false; throw e; } },
    async delete(k) { await ready; await rm(path(k), { force: true }); },
  };
}
