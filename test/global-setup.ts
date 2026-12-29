import { Redis } from 'ioredis';
import { createDb, migrate } from '../src/db.ts';
import { DATABASE_URL, REDIS_URL } from './env.ts';

/** Recreates a dedicated database, so tests never touch development data. */
export default async function setup() {
  const url = new URL(DATABASE_URL);
  const name = url.pathname.slice(1);
  if (!name.endsWith('_test')) throw new Error(`refusing to wipe database "${name}"`);
  url.pathname = '/postgres';
  const admin = createDb(url.href, 1);
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();

  const db = createDb(DATABASE_URL, 1);
  await migrate(db);
  await db.end();

  const redis = new Redis(REDIS_URL);
  await redis.flushdb();
  redis.disconnect();
}
