import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Store } from './store.js';

/** A folder of small JSON files. Enough for one process; use your database for more. */
export function fileStore(dir: string): Store {
  const path = (k: string) => join(dir, `${createHash('sha256').update(k).digest('hex')}.json`);
  const ready = mkdir(dir, { recursive: true, mode: 0o700 });
  return {
    async get<T>(k: string) {
      await ready;
      let raw: string;
      try { raw = await readFile(path(k), 'utf8'); } catch (e: any) { if (e?.code === 'ENOENT') return undefined; throw e; }
      try { return JSON.parse(raw) as T; } catch { throw new Error(`The saved record ${path(k)} is damaged. Check the chain for this request before you delete the file.`); }
    },
    async put(k, v) { await ready; const tmp = `${path(k)}.${process.pid}.${randomUUID()}.tmp`; await writeFile(tmp, JSON.stringify(v), { mode: 0o600 }); await rename(tmp, path(k)); },
    // Written whole to a temporary file, then linked into place: the record appears complete or not at all, and only once.
    async create(k, v) {
      await ready;
      const tmp = `${path(k)}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(tmp, JSON.stringify(v), { mode: 0o600 });
      try { await link(tmp, path(k)); return true; } catch (e: any) { if (e?.code === 'EEXIST') return false; throw e; } finally { await rm(tmp, { force: true }); }
    },
    async delete(k) { await ready; await rm(path(k), { force: true }); },
  };
}
