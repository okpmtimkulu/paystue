import { existsSync } from 'node:fs';
import { BlockList, isIPv4 } from 'node:net';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import statics from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { ZodError, type z } from 'zod';
import { config } from './config.ts';
import { can, readSession, type Permission, type Session } from './domain/access.ts';
import type { Actor } from './domain/audit.ts';
import type { Services } from './jobs.ts';
import { safeEqual, sha256 } from './lib/crypto.ts';
import { AppError, denied } from './lib/util.ts';
import authRoutes from './routes/auth.ts';
import linkRoutes from './routes/links.ts';
import paymentRoutes from './routes/payments.ts';
import financeRoutes from './routes/finance.ts';
import adminRoutes from './routes/admin.ts';
import selfRoutes from './routes/self.ts';

declare module 'fastify' { interface FastifyRequest { session: Session | null } }

export const COOKIE = 'paystue';
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> { return schema.parse(data ?? {}); }
export const actorOf = (r: FastifyRequest): Actor & { id: string } => ({ id: r.session!.id, name: r.session!.name, role: r.session!.role, ip: r.ip });

/** Route guard for staff permissions. */
export const need = (p: Permission) => ({
  preHandler: async (r: FastifyRequest) => {
    if (!r.session) throw new AppError(401, 'SIGN_IN', 'Please sign in');
    if (r.session.kind !== 'user' || !can(r.session.role, p)) throw denied('Your role does not allow this');
  },
});
/** Route guard for students and accommodation providers. */
export const needSelf = {
  preHandler: async (r: FastifyRequest) => { if (r.session?.kind !== 'beneficiary') throw new AppError(401, 'SIGN_IN', 'Please sign in'); },
};

/** Machine clients: API key plus an address allow-list. */
export async function machineClient(s: Services, r: FastifyRequest, scope: 'ITS' | 'CASH_PARTNER') {
  const key = /^Bearer (.+)$/.exec(r.headers.authorization ?? '')?.[1] ?? '', [id] = key.split('.');
  const c = await s.db.first('select * from api_clients where id = $1 and scope = $2 and active', [id, scope]);
  if (!c || !safeEqual(c.key_hash, sha256(key))) throw new AppError(401, 'KEY', 'Unknown API key');
  const list = new BlockList();
  for (const a of c.allowed_ips as string[]) {
    const [net, bits] = a.split('/'), v = isIPv4(net) ? 'ipv4' : 'ipv6';
    if (bits) list.addSubnet(net, Number(bits), v); else list.addAddress(net, v);
  }
  const ip = r.ip.replace(/^::ffff:/, '');
  if (!list.check(ip, isIPv4(ip) ? 'ipv4' : 'ipv6')) throw denied(`Address ${ip} is not on the allow-list`, 'ADDRESS');
  return c as { id: string; name: string };
}

export async function buildApp(s: Services): Promise<FastifyInstance> {
  const app = Fastify({ logger: config.appEnv === 'production' ? { redact: ['req.headers.authorization', 'req.headers.cookie'] } : false, trustProxy: config.trustProxy, bodyLimit: 60 * 1024 * 1024 });
  await app.register(helmet, {
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'self'"], imgSrc: ["'self'", 'data:'], styleSrc: ["'self'", "'unsafe-inline'"], fontSrc: ["'self'"], connectSrc: ["'self'"], scriptSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'self'"], formAction: ["'self'"] } },
    hsts: config.publicUrl.startsWith('https'),
  });
  await app.register(cookie);
  // A whole campus can share one address, so signed-in people are limited by session. Sign-in has its own limits per account.
  await app.register(rateLimit, { max: (r) => (r.session ? 600 : 6000), keyGenerator: (r) => r.session?.tokenHash ?? r.ip, timeWindow: '1 minute' });
  app.decorateRequest('session', null);
  app.addContentTypeParser(['application/octet-stream', 'application/pgp-encrypted', 'text/plain', 'text/csv'], { parseAs: 'buffer' }, (_r, body, done) => done(null, body));

  app.addHook('onRequest', async (r, reply) => {
    if (!r.url.startsWith('/api/')) return;
    reply.header('cache-control', 'no-store');
    // Cookies are SameSite=Strict; requiring a custom header as well stops cross-site form posts outright.
    if (!['GET', 'HEAD'].includes(r.method) && r.headers['x-paystue'] !== '1') throw denied('Missing request header', 'CSRF');
    r.session = await readSession(s.db, r.cookies[COOKIE]);
  });
  app.setErrorHandler((e: any, r, reply) => {
    if (e instanceof AppError) return reply.code(e.status).send({ code: e.code, message: e.message });
    if (e instanceof ZodError) return reply.code(400).send({ code: 'INVALID', message: e.issues.map((i) => `${i.path.join('.') || 'Request'}: ${i.message}`).join('. ') });
    if (e.code === 'P0001') return reply.code(409).send({ code: 'RULE', message: e.message }); // raised by a database control
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ code: 'REQUEST', message: e.message });
    console.error(r.method, r.url, e);
    return reply.code(500).send({ code: 'ERROR', message: 'Something went wrong on our side. Nothing was changed. Please try again.' });
  });

  app.get('/healthz', async () => { await s.db.query('select 1'); return { ok: true, env: config.appEnv }; });
  authRoutes(app, s); paymentRoutes(app, s); financeRoutes(app, s); adminRoutes(app, s); selfRoutes(app, s); linkRoutes(app, s);

  const dist = join(import.meta.dirname, '../web/dist');
  if (existsSync(dist)) {
    await app.register(statics, { root: dist, setHeaders: (res, path) => { res.header('cache-control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'); } });
    app.setNotFoundHandler((r, reply) => (r.method === 'GET' && !/^\/(api|h2h|partner)\//.test(r.url) ? reply.sendFile('index.html') : reply.code(404).send({ code: 'NOT_FOUND', message: 'Not found' })));
  }
  return app;
}
