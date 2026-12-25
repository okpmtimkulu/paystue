import type { Db, Q } from '../db/index.ts';
import { randomInt } from 'node:crypto';
import { config } from '../config.ts';
import { decrypt, encrypt, hashPassword, newTotpSecret, safeEqual, sha256, token, verifyPassword, verifyTotp } from '../lib/crypto.ts';
import { AppError, bad, clock, conflict, denied, missing } from '../lib/util.ts';
import { audit, type Actor } from './audit.ts';
import { notify } from './notify.ts';

export type Role = 'univ_maker' | 'univ_approver' | 'univ_auditor' | 'psp_ops' | 'psp_admin';
export const ROLES: Record<Role, { label: string; org: string }> = {
  univ_maker: { label: 'Bursary officer', org: 'University' }, univ_approver: { label: 'Finance approver', org: 'University' }, univ_auditor: { label: 'Auditor', org: 'University' },
  psp_ops: { label: 'Payment operations', org: 'Provider' }, psp_admin: { label: 'System administrator', org: 'Provider' },
};
/** Segregation of duties: nobody can both create and approve, and no provider role can authorise a payment. */
const GRANTS = {
  read: ['univ_maker', 'univ_approver', 'univ_auditor', 'psp_ops', 'psp_admin'],
  'batch.create': ['univ_maker'], 'batch.approve': ['univ_approver'], 'exception.resolve': ['univ_approver', 'psp_ops'], 'payment.recall': ['univ_approver'], 'recall.complete': ['psp_ops'],
  'beneficiary.write': ['univ_maker', 'psp_ops'], 'deposit.advise': ['univ_maker', 'psp_ops'], 'statement.import': ['psp_ops'], 'refund.request': ['univ_maker', 'psp_ops'], 'refund.approve': ['univ_approver'],
  'recon.prepare': ['psp_ops'], 'recon.review': ['univ_approver'], 'invoice.issue': ['psp_ops'], 'invoice.approve': ['univ_approver'],
  'ticket.reply': ['univ_maker', 'psp_ops'], 'incident.write': ['psp_ops', 'psp_admin'], 'audit.read': ['univ_approver', 'univ_auditor', 'psp_admin'],
  'settings.write': ['psp_admin'], 'users.write': ['psp_admin'], 'users.countersign': ['univ_approver'], 'export.all': ['univ_approver', 'psp_admin'], 'its.manage': ['psp_ops', 'psp_admin', 'univ_maker'],
} as const satisfies Record<string, Role[]>;
export type Permission = keyof typeof GRANTS;
export const can = (role: string, p: Permission) => (GRANTS[p] as readonly string[]).includes(role);
export const permissionsOf = (role: string) => (Object.keys(GRANTS) as Permission[]).filter((p) => can(role, p));

const SESSION_HOURS = 8, IDLE_MINUTES = 30;
export interface Session { kind: 'user' | 'beneficiary'; id: string; name: string; role: string; email?: string; externalNo?: string; tokenHash: string }

export async function startSession(q: Q, who: { userId?: string; beneficiaryId?: string }, ip: string, agent: string): Promise<string> {
  const t = token(), now = clock.now();
  await q.query('insert into sessions (token_hash, user_id, beneficiary_id, created_at, expires_at, last_seen_at, ip, user_agent) values ($1,$2,$3,$4,$5,$4,$6,$7)',
    [sha256(t), who.userId ?? null, who.beneficiaryId ?? null, now, new Date(now.getTime() + SESSION_HOURS * 3600_000), ip, agent.slice(0, 200)]);
  return t;
}
export async function readSession(q: Q, t: string | undefined): Promise<Session | null> {
  if (!t) return null;
  const now = clock.now(), h = sha256(t);
  const s = await q.first(
    `select s.user_id, s.last_seen_at, u.name, u.role, u.email, u.status, b.id as bid, b.name as bname, b.kind, b.external_no, b.active
     from sessions s left join users u on u.id = s.user_id left join beneficiaries b on b.id = s.beneficiary_id where s.token_hash = $1 and s.expires_at > $2 and s.last_seen_at > $3`, [h, now, new Date(now.getTime() - IDLE_MINUTES * 60_000)]);
  if (!s || (s.user_id ? s.status !== 'ACTIVE' : !s.active)) return null;
  if (now.getTime() - s.last_seen_at.getTime() > 60_000) await q.query('update sessions set last_seen_at = $2 where token_hash = $1', [h, now]);
  return s.user_id ? { kind: 'user', id: s.user_id, name: s.name, role: s.role, email: s.email, tokenHash: h } : { kind: 'beneficiary', id: s.bid, name: s.bname, role: s.kind.toLowerCase(), externalNo: s.external_no, tokenHash: h };
}

/* ---------- staff: password, then authenticator code ---------- */
const WRONG = () => new AppError(401, 'LOGIN', 'Those details do not match an active account');
const DUMMY = 'scrypt.AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** Checks password and code together so an attacker cannot learn which one was wrong. */
export async function signIn(db: Db, i: { email: string; password: string; code: string }, ip: string, agent: string) {
  const now = clock.now(), u = await db.first('select * from users where email = $1', [i.email.toLowerCase().trim()]);
  const passwordOk = await verifyPassword(i.password, u?.password_hash ?? DUMMY);
  const locked = u?.locked_until && u.locked_until > now;
  const step = u?.totp_secret_enc ? verifyTotp(decrypt(u.totp_secret_enc), i.code, u.totp_last_step) : null;
  if (!u || u.status !== 'ACTIVE' || locked || !passwordOk || step === null) {
    if (u) await db.tx(async (q) => {
      const r = await q.one('update users set failed_logins = failed_logins + 1 where id = $1 returning failed_logins', [u.id]);
      if (r.failed_logins >= 5 && !locked) await q.query('update users set locked_until = $2, failed_logins = 0 where id = $1', [u.id, new Date(now.getTime() + 15 * 60_000)]);
      await audit(q, { id: u.id, name: u.name, role: u.role, ip }, 'login.failed', 'user', u.id, { locked: r.failed_logins >= 5 });
    });
    throw locked && passwordOk ? new AppError(423, 'LOCKED', 'Too many attempts. Try again in 15 minutes.') : WRONG();
  }
  return db.tx(async (q) => {
    const used = await q.query('update users set failed_logins = 0, locked_until = null, last_login_at = $2, totp_last_step = $3 where id = $1 and totp_last_step < $3 returning id', [u.id, now, step]);
    if (!used.rows.length) throw WRONG();
    const t = await startSession(q, { userId: u.id }, ip, agent);
    await audit(q, { id: u.id, name: u.name, role: u.role, ip }, 'login', 'user', u.id, { method: 'password and authenticator' });
    return t;
  });
}

/** Fresh authenticator code for approvals. A code is accepted once, so a watched code cannot be replayed. */
export async function confirmCode(db: Db, userId: string, code: string, ip: string) {
  const u = await db.one('select * from users where id = $1', [userId]);
  if (!u.totp_secret_enc) throw denied('Set up an authenticator app before approving', 'NO_MFA');
  const step = verifyTotp(decrypt(u.totp_secret_enc), code, u.totp_last_step);
  if (step !== null && (await db.query('update users set totp_last_step = $2 where id = $1 and totp_last_step < $2 returning id', [userId, step])).rows.length) return;
  await db.tx((q) => audit(q, { id: u.id, name: u.name, role: u.role, ip }, 'approval.code_failed', 'user', u.id));
  throw denied('That code is wrong or was already used. Wait for the next one.', 'CODE');
}

export async function inviteUser(db: Db, actor: Actor, i: { email: string; name: string; role: Role }) {
  return db.tx(async (q) => {
    const email = i.email.toLowerCase().trim();
    if (await q.first('select 1 from users where email = $1', [email])) throw conflict('A user with this e-mail already exists');
    // The provider can create accounts, but only the University can admit someone who authorises its payments.
    const hasApprover = await q.first(`select 1 from users where role = 'univ_approver' and status = 'ACTIVE'`);
    const wait = i.role === 'univ_approver' && !!hasApprover, setup = token();
    const { id } = await q.one<{ id: string }>(`insert into users (email, name, role, status, setup_token_hash, setup_expires_at, created_by, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [email, i.name.trim(), i.role, wait ? 'AWAITING_COUNTERSIGN' : 'INVITED', sha256(setup), new Date(clock.now().getTime() + 72 * 3600_000), actor.name, clock.now()]);
    await audit(q, actor, 'user.invited', 'user', id, { email, role: i.role, countersignNeeded: wait });
    return { id, setupUrl: `${config.publicUrl}/setup#${setup}`, countersignNeeded: wait };
  });
}
export async function countersign(db: Db, actor: Actor, id: string) {
  await db.tx(async (q) => {
    const u = await q.first(`update users set status = 'INVITED' where id = $1 and status = 'AWAITING_COUNTERSIGN' returning email, role`, [id]);
    if (!u) throw conflict('This user is not waiting for a countersignature');
    await audit(q, actor, 'user.countersigned', 'user', id, u);
  });
}
export async function setUserStatus(db: Db, actor: Actor, id: string, active: boolean) {
  if (id === actor.id) throw denied('You cannot change your own access');
  await db.tx(async (q) => {
    const u = await q.first(`update users set status = $2 where id = $1 and status = $3 returning email`, [id, active ? 'ACTIVE' : 'SUSPENDED', active ? 'SUSPENDED' : 'ACTIVE']);
    if (!u) throw conflict('That change does not apply to this user');
    if (!active) await q.query('delete from sessions where user_id = $1', [id]);
    await audit(q, actor, active ? 'user.restored' : 'user.suspended', 'user', id, u);
  });
}

/** Step one of setup returns the authenticator secret, step two proves it works and stores the password. */
export async function beginSetup(q: Q, setupToken: string) {
  const u = await q.first(`select id, email, name, status, totp_secret_enc from users where setup_token_hash = $1 and setup_expires_at > $2 and status = 'INVITED'`, [sha256(setupToken), clock.now()]);
  if (!u) throw missing('This setup link has expired, was already used, or awaits a University countersignature. The link was');
  let secret = u.totp_secret_enc && decrypt(u.totp_secret_enc);
  if (!secret) { secret = newTotpSecret(); await q.query('update users set totp_secret_enc = $2 where id = $1', [u.id, encrypt(secret)]); }
  return { id: u.id as string, email: u.email as string, name: u.name as string, secret: secret as string, uri: `otpauth://totp/PayStue:${encodeURIComponent(u.email)}?secret=${secret}&issuer=PayStue` };
}
export async function finishSetup(db: Db, i: { token: string; password: string; code: string }, ip: string) {
  if (i.password.length < 12) throw bad('Use at least 12 characters');
  if (/^(.)\1+$/.test(i.password) || /password|univen|paystue|123456/i.test(i.password)) throw bad('That password is too easy to guess');
  const u = await beginSetup(db, i.token), step = verifyTotp(u.secret, i.code, 0);
  if (step === null) throw bad('That code does not match. Check the time on your phone and try the next one.');
  await db.tx(async (q) => {
    await q.query(`update users set password_hash = $2, status = 'ACTIVE', setup_token_hash = null, setup_expires_at = null, totp_last_step = $3 where id = $1`, [u.id, await hashPassword(i.password), step]);
    await audit(q, { id: u.id, name: u.name, role: 'user', ip }, 'user.setup_complete', 'user', u.id);
  });
}

/* ---------- students and providers: one-time code to the cell number on record ---------- */
export async function requestOtp(db: Db, number: string, purpose: 'LOGIN' | 'BANK_CHANGE', beneficiaryId?: string): Promise<string> {
  const b = beneficiaryId ? await db.first('select id, cell from beneficiaries where id = $1', [beneficiaryId]) : await db.first(`select id, cell from beneficiaries where external_no = $1 and active and kind <> 'INSTITUTION'`, [number.trim()]);
  const fake = crypto.randomUUID();
  if (!b?.cell) return fake; // same answer for unknown numbers, so the form cannot be used to find students
  return db.tx(async (q) => {
    const recent = await q.one('select count(*) as n from otp_challenges where beneficiary_id = $1 and created_at > $2', [b.id, new Date(clock.now().getTime() - 15 * 60_000)]);
    if (recent.n >= 5) return fake;
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0'), now = clock.now();
    const { id } = await q.one<{ id: string }>(`insert into otp_challenges (beneficiary_id, purpose, code_hash, expires_at, created_at) values ($1,$2,'',$3,$4) returning id`, [b.id, purpose, new Date(now.getTime() + 5 * 60_000), now]);
    await q.query('update otp_challenges set code_hash = $2 where id = $1', [id, sha256(`${id}:${code}`)]);
    await notify(q, { beneficiaryId: b.id, to: b.cell, template: 'OTP', secret: code, body: `PayStue: {{secret}} is your code to ${purpose === 'LOGIN' ? 'sign in' : 'change your bank details'}. It lasts 5 minutes. We will never ask you for it.` });
    return id;
  });
}
export async function verifyOtp(db: Db, id: string, code: string, purpose: 'LOGIN' | 'BANK_CHANGE'): Promise<string> {
  const row = await db.first(`update otp_challenges set attempts = attempts + 1 where id = $1 and purpose = $2 and used_at is null and expires_at > $3 and attempts < 5 returning beneficiary_id, code_hash`, [id, purpose, clock.now()]);
  if (!row || !safeEqual(row.code_hash, sha256(`${id}:${code}`))) throw new AppError(401, 'OTP', 'That code is wrong or has expired');
  const used = await db.query('update otp_challenges set used_at = $2 where id = $1 and used_at is null returning id', [id, clock.now()]);
  if (!used.rows.length) throw new AppError(401, 'OTP', 'That code was already used');
  return row.beneficiary_id;
}
