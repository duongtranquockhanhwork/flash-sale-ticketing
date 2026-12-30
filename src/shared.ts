export interface Shared<K, V> {
  (key: K): Promise<V>;
  forget(key: K): void;
}

/**
 * Callers asking for the same thing at the same time share one query, and its
 * answer for `ttlMs` after that. The load on the database then no longer depends
 * on how many people are looking at the page.
 */
export function shared<K, V>(ttlMs: number, load: (key: K) => Promise<V>): Shared<K, V> {
  const entries = new Map<K, Promise<V>>();
  const get = (key: K): Promise<V> => {
    const known = entries.get(key);
    if (known) return known;
    const value = load(key);
    const drop = () => {
      if (entries.get(key) === value) entries.delete(key);
    };
    entries.set(key, value);
    value.then(() => setTimeout(drop, ttlMs).unref(), drop);
    return value;
  };
  return Object.assign(get, { forget: (key: K) => void entries.delete(key) });
}
