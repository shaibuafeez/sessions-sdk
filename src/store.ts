/** Where a session remembers the bets it has sent, so a retry with the same requestId can never bet twice, and the
 *  receipts whose 1% fee reserve is still to be settled. Use a durable store in production (see `fileStore` in
 *  `@yosuku/sessions/node`, or wrap your database or KV). */
export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  /** Write only when the key is new. Returns false when it already existed. */
  create(key: string, value: unknown): Promise<boolean>;
  delete(key: string): Promise<void>;
}

/** Forgets everything when the process ends. Fine for scripts and tests, not for a bot. */
export function memoryStore(): Store {
  const m = new Map<string, string>();
  return {
    async get<T>(k: string) { const v = m.get(k); return v === undefined ? undefined : JSON.parse(v) as T; },
    async put(k, v) { m.set(k, JSON.stringify(v)); },
    async create(k, v) { if (m.has(k)) return false; m.set(k, JSON.stringify(v)); return true; },
    async delete(k) { m.delete(k); },
  };
}
