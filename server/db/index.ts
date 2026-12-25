import { readdirSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.ts';

export type Row = Record<string, any>;
export interface Q {
  query<T = Row>(sql: string, params?: unknown[]): Promise<{ rows: T[]; count: number }>;
  /** Exactly one row, or throws. */
  one<T = Row>(sql: string, params?: unknown[]): Promise<T>;
  /** First row or null. */
  first<T = Row>(sql: string, params?: unknown[]): Promise<T | null>;
  all<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Q {
  engine: 'postgres' | 'pglite';
  tx<T>(fn: (q: Q) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

const TZ = 'Africa/Johannesburg';

/** All money is int8 cents. Anything past 2^53 would lose cents silently, so refuse it. */
function int8(v: string | number | bigint): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`Integer ${v} is outside the safe range`);
  return n;
}

function wrap(run: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; count: number }>): Q {
  return {
    query: run,
    async one(sql, params) {
      const { rows } = await run(sql, params);
      if (rows.length !== 1) throw new Error(`Expected one row, got ${rows.length}`);
      return rows[0];
    },
    async first(sql, params) { return (await run(sql, params)).rows[0] ?? null; },
    async all(sql, params) { return (await run(sql, params)).rows; },
  };
}

async function openPostgres(url: string): Promise<Db> {
  const pg = (await import('pg')).default;
  pg.types.setTypeParser(20, int8);            // int8
  pg.types.setTypeParser(1082, (v) => v);      // date stays 'YYYY-MM-DD'
  const pool = new pg.Pool({ connectionString: url, max: 10, options: `-c timezone=${TZ}` });
  // An idle connection can drop (failover, restart). The pool replaces it; without a handler Node would exit.
  pool.on('error', (e) => console.error('Idle database connection lost:', e.message));
  const runner = (c: { query: Function }) => wrap(async (sql, params) => {
    const r = await c.query(sql, params);
    return { rows: r.rows, count: r.rowCount ?? 0 };
  });
  return {
    ...runner(pool), engine: 'postgres',
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const out = await fn(runner(client));
        await client.query('commit');
        return out;
      } catch (e) {
        await client.query('rollback').catch(() => {});
        throw e;
      } finally { client.release(); }
    },
    async exec(sql) { await pool.query(sql); },
    async close() { await pool.end(); },
  };
}

async function openPglite(dir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  if (dir) mkdirSync(dir, { recursive: true });
  const lite = await PGlite.create({ dataDir: dir, parsers: { 20: int8, 1082: (v: string) => v } });
  await lite.exec(`set time zone '${TZ}'`);
  const runner = (c: { query: Function }) => wrap(async (sql, params) => {
    const r = await c.query(sql, params);
    return { rows: r.rows, count: r.affectedRows || r.rows.length };
  });
  return {
    ...runner(lite), engine: 'pglite',
    tx: (fn) => lite.transaction((t) => fn(runner(t))) as Promise<any>,
    async exec(sql) { await lite.exec(sql); },
    close: () => lite.close(),
  };
}

export async function migrate(db: Db) {
  await db.exec('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
  const dir = join(import.meta.dirname, 'migrations');
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (await db.first('select 1 from schema_migrations where name=$1', [name])) continue;
    await db.exec(readFileSync(join(dir, name), 'utf8'));
    await db.query('insert into schema_migrations(name) values ($1)', [name]);
  }
}

/** memory: throwaway embedded database, for tests. */
export async function openDb(opts: { memory?: boolean; url?: string } = {}): Promise<Db> {
  const url = opts.url ?? (opts.memory ? undefined : config.databaseUrl);
  const db = url ? await openPostgres(url) : await openPglite(opts.memory ? undefined : join(config.dataDir, 'pg'));
  await migrate(db);
  return db;
}
