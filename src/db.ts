import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createDb(url: string, max: number): Db {
  const pool = new pg.Pool({ connectionString: url, max });
  // An idle connection dropping must not take the process down; the pool replaces it.
  pool.on('error', (err) => console.error('postgres: idle client error:', err.message));
  return pool;
}

export async function transaction<T>(
  db: Db,
  fn: (tx: Tx) => Promise<T>,
  begin = 'BEGIN',
): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query(begin);
    const result = await fn(tx);
    await tx.query('COMMIT');
    tx.release();
    return result;
  } catch (err) {
    await tx.query('ROLLBACK').then(
      () => tx.release(),
      (rollbackErr) => tx.release(rollbackErr),
    );
    throw err;
  }
}

const MIGRATIONS = new URL('../migrations/', import.meta.url);

/** Applies pending SQL files in order. The lock lets several processes boot at once. */
export async function migrate(db: Db): Promise<void> {
  const files = (await readdir(MIGRATIONS)).filter((f) => f.endsWith('.sql')).sort();
  await transaction(db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(727001)');
    await tx.query('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY)');
    const { rows } = await tx.query<{ name: string }>('SELECT name FROM migrations');
    const applied = new Set(rows.map((r) => r.name));
    for (const file of files.filter((f) => !applied.has(f))) {
      await tx.query(await readFile(new URL(file, MIGRATIONS), 'utf8'));
      await tx.query('INSERT INTO migrations (name) VALUES ($1)', [file]);
    }
  });
}
