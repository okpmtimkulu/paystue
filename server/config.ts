import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const env = process.env;
if (existsSync('.env')) process.loadEnvFile('.env');

export type AppEnv = 'test' | 'parallel' | 'production';

const appEnv = (env.APP_ENV ?? 'test') as AppEnv;
if (!['test', 'parallel', 'production'].includes(appEnv)) throw new Error(`APP_ENV must be test, parallel or production (got ${appEnv})`);

const dataDir = resolve(env.DATA_DIR ?? '.data');

/** Outside production a random key is generated once and kept in the data directory. */
function fieldKey(): Buffer {
  if (env.FIELD_KEY) {
    const key = Buffer.from(env.FIELD_KEY, 'base64');
    if (key.length !== 32) throw new Error('FIELD_KEY must be 32 bytes, base64 encoded');
    return key;
  }
  if (appEnv === 'production') throw new Error('FIELD_KEY is required in production');
  const file = join(dataDir, 'field.key');
  if (!existsSync(file)) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(file, randomBytes(32).toString('base64'), { mode: 0o600 });
  }
  return Buffer.from(readFileSync(file, 'utf8'), 'base64');
}

export const config = {
  appEnv,
  port: Number(env.PORT ?? 8080),
  host: env.HOST ?? '127.0.0.1',
  publicUrl: env.PUBLIC_URL ?? `http://localhost:${env.PORT ?? 8080}`,
  /** Unset = embedded PostgreSQL (PGlite) in the data directory. */
  databaseUrl: env.DATABASE_URL,
  dataDir,
  fieldKey: fieldKey(),
  /** Demo helpers (sample sign-ins, visible one-time codes). Never available in production. */
  demo: env.DEMO ? env.DEMO === '1' : appEnv === 'test',
  rail: (env.RAIL ?? 'simulator') as 'simulator' | 'iso20022',
  railOutDir: env.RAIL_OUT_DIR ?? join(dataDir, 'rail/out'),
  railInDir: env.RAIL_IN_DIR ?? join(dataDir, 'rail/in'),
  debtor: {
    name: env.TRUST_ACCOUNT_NAME ?? 'PAYSTUE UNIVEN TRUST',
    account: env.TRUST_ACCOUNT_NUMBER ?? '4000000001',
    branch: env.TRUST_ACCOUNT_BRANCH ?? '632005',
  },
  h2h: {
    inDir: env.H2H_IN_DIR ?? join(dataDir, 'h2h/in'),
    outDir: env.H2H_OUT_DIR ?? join(dataDir, 'h2h/out'),
    keyDir: env.H2H_KEY_DIR ?? join(dataDir, 'keys'),
  },
  oidc: env.OIDC_ISSUER
    ? {
        issuer: env.OIDC_ISSUER.replace(/\/$/, ''),
        clientId: env.OIDC_CLIENT_ID ?? '',
        clientSecret: env.OIDC_CLIENT_SECRET ?? '',
      }
    : null,
  trustProxy: env.TRUST_PROXY === '1',
  jobs: env.JOBS !== '0',
};

export function assertProductionSafe() {
  if (config.appEnv !== 'production') return;
  const problems: string[] = [];
  if (config.demo) problems.push('DEMO must not be enabled');
  if (config.rail === 'simulator') problems.push('RAIL must not be "simulator"');
  if (!config.databaseUrl) problems.push('DATABASE_URL must point at a PostgreSQL server');
  if (!config.publicUrl.startsWith('https://')) problems.push('PUBLIC_URL must be https');
  if (problems.length) throw new Error(`Refusing to start in production: ${problems.join('; ')}`);
}
