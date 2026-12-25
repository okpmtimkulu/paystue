import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import { COOKIE, parse } from '../app.ts';
import { config } from '../config.ts';
import { beginSetup, finishSetup, permissionsOf, requestOtp, ROLES, signIn, startSession, verifyOtp } from '../domain/access.ts';
import { audit } from '../domain/audit.ts';
import { FEE_ITEMS } from '../domain/billing.ts';
import { RULES } from '../domain/rules.ts';
import { TOPICS } from '../domain/service.ts';
import { getSettings } from '../domain/settings.ts';
import type { Services } from '../jobs.ts';
import { decrypt, totpAt, totpStep } from '../lib/crypto.ts';
import { AppError, BANKS, missing, zaDate } from '../lib/util.ts';
import { ssoFinish, ssoStart } from '../sso.ts';

export default function (app: FastifyInstance, s: Services) {
  const { db } = s, secure = config.publicUrl.startsWith('https');
  const setCookie = (reply: FastifyReply, t: string) => reply.setCookie(COOKIE, t, { path: '/', httpOnly: true, sameSite: 'strict', secure });
  /** Attempts are counted per account or number, not per address: a campus network is one address. */
  const perField = (field: string, max: number) => ({ config: { rateLimit: { max, timeWindow: '1 minute', hook: 'preHandler' as const, keyGenerator: (r: FastifyRequest) => `${field}:${String((r.body as any)?.[field] ?? r.ip).toLowerCase().slice(0, 200)}` } } });

  app.get('/api/me', async (r) => {
    const [settings, funders] = await Promise.all([getSettings(db), db.all('select code, name from funders where active order by code')]);
    const latest = await db.first(`select max(period) as p from payments where settled_at is not null`);
    return {
      env: config.appEnv, demo: config.demo, sso: !!config.oidc, today: zaDate(),
      session: r.session && { kind: r.session.kind, id: r.session.id, name: r.session.name, role: r.session.role, externalNo: r.session.externalNo, permissions: r.session.kind === 'user' ? permissionsOf(r.session.role) : [] },
      contact: settings.contact,
      ...(r.session && { funders, latestPeriod: latest?.p ?? zaDate().slice(0, 7), banks: BANKS, topics: TOPICS, roles: ROLES, rules: RULES, feeItems: FEE_ITEMS, allowPortalUpload: settings.allowPortalUpload }),
    };
  });

  app.post('/api/auth/login', perField('email', 10), async (r, reply) => {
    const b = parse(z.object({ email: z.string().max(200), password: z.string().max(200), code: z.string().regex(/^\d{6}$/, 'must be 6 digits') }), r.body);
    setCookie(reply, await signIn(db, b, r.ip, r.headers['user-agent'] ?? ''));
    return { ok: true };
  });
  app.post('/api/auth/logout', async (r, reply) => {
    if (r.session) await db.query('delete from sessions where token_hash = $1', [r.session.tokenHash]);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });
  app.post('/api/auth/otp/request', perField('number', 5), async (r) => ({ id: await requestOtp(db, parse(z.object({ number: z.string().min(3).max(20) }), r.body).number, 'LOGIN') }));
  app.post('/api/auth/otp/verify', perField('id', 10), async (r, reply) => {
    const b = parse(z.object({ id: z.uuid(), code: z.string().max(6) }), r.body), beneficiaryId = await verifyOtp(db, b.id, b.code, 'LOGIN');
    setCookie(reply, await db.tx(async (q) => {
      const t = await startSession(q, { beneficiaryId }, r.ip, r.headers['user-agent'] ?? '');
      const who = await q.one('select name, kind, external_no from beneficiaries where id = $1', [beneficiaryId]);
      await audit(q, { id: beneficiaryId, name: who.name, role: who.kind.toLowerCase(), ip: r.ip }, 'login', 'beneficiary', beneficiaryId, { method: 'one-time code' });
      return t;
    }));
    return { ok: true };
  });

  app.post('/api/auth/setup/begin', perField('token', 20), async (r) => {
    const u = await beginSetup(db, parse(z.object({ token: z.string().min(20) }), r.body).token);
    return { email: u.email, name: u.name, secret: u.secret, qr: await QRCode.toDataURL(u.uri, { margin: 1, width: 220 }) };
  });
  app.post('/api/auth/setup/finish', perField('token', 20), async (r) => {
    await finishSetup(db, parse(z.object({ token: z.string().min(20), password: z.string().max(200), code: z.string().regex(/^\d{6}$/) }), r.body), r.ip);
    return { ok: true };
  });

  app.get('/api/auth/sso/start', async (_r, reply) => {
    const { url, cookie } = await ssoStart();
    return reply.setCookie('paystue_sso', cookie, { path: '/api/auth/sso', httpOnly: true, sameSite: 'lax', secure, maxAge: 600 }).redirect(url);
  });
  app.get('/api/auth/sso/callback', async (r, reply) => {
    try {
      const t = await ssoFinish(db, r.query as any, r.cookies.paystue_sso, r.ip, r.headers['user-agent'] ?? '');
      setCookie(reply.clearCookie('paystue_sso', { path: '/api/auth/sso' }), t);
      return reply.redirect('/');
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      return reply.redirect(`/sign-in?problem=${encodeURIComponent(e.message)}`);
    }
  });

  if (config.demo) {
    /** A code works once, so after a sign-in or approval the next one may only become valid in a few seconds. */
    const nextCode = (u: Record<string, any>) => {
      const step = Math.max(totpStep(), u.totp_last_step + 1);
      return { code: totpAt(decrypt(u.totp_secret_enc), step), waitMs: Math.max(0, (step - 1) * 30_000 - Date.now() + 250) };
    };
    /** Demo only: sample staff accounts with their next usable authenticator code. */
    app.get('/api/demo/accounts', async () => {
      const users = await db.all(`select email, name, role, totp_secret_enc, totp_last_step from users where status = 'ACTIVE' and email like '%.example' order by role, name`);
      const people = await db.all(`(select external_no, name, kind from beneficiaries where kind = 'STUDENT' and active and cell is not null order by external_no limit 1) union all (select external_no, name, kind from beneficiaries where kind = 'STUDENT' and payout_method = 'CASH_VOUCHER' order by external_no limit 1) union all (select external_no, name, kind from beneficiaries where kind = 'PROVIDER' and accredited order by external_no limit 1)`);
      return { password: DEMO_PASSWORD, users: users.map((u) => ({ email: u.email, name: u.name, role: ROLES[u.role as keyof typeof ROLES].label, ...nextCode(u) })), people };
    });
    /** Demo only: what the SMS gateway would have delivered. */
    app.get('/api/demo/messages', async (r) => {
      const { number } = parse(z.object({ number: z.string().max(20) }), r.query);
      const rows = await db.all(`select n.id, n.body, n.secret_enc, n.created_at, n.recipient from notifications n join beneficiaries b on b.id = n.beneficiary_id where b.external_no = $1 order by n.id desc limit 6`, [number]);
      return rows.map((n) => ({ id: n.id, at: n.created_at, body: n.secret_enc ? n.body.replace('{{secret}}', decrypt(n.secret_enc)) : n.body }));
    });
    app.get('/api/demo/code', async (r) => {
      if (r.session?.kind !== 'user') throw missing('Code');
      const u = await db.one('select totp_secret_enc, totp_last_step from users where id = $1', [r.session.id]);
      return nextCode(u);
    });
  }
}
export const DEMO_PASSWORD = 'Demo-only-2026!';
