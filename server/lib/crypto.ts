import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { config } from '../config.ts';

const encKey = Buffer.from(hkdfSync('sha256', config.fieldKey, '', 'paystue/field-encryption', 32));
const idxKey = Buffer.from(hkdfSync('sha256', config.fieldKey, '', 'paystue/blind-index', 32));

/** AES-256-GCM. Output: v1.<iv>.<tag>.<ciphertext>, base64url. */
export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', encKey, iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
}

export function decrypt(token: string): string {
  const [v, iv, tag, body] = token.split('.');
  if (v !== 'v1') throw new Error('Unknown ciphertext version');
  const d = createDecipheriv('aes-256-gcm', encKey, Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
}

/** Keyed hash so ID and account numbers can be matched without being stored in the clear. */
export const blindIndex = (value: string) => createHmac('sha256', idxKey).update(value).digest('hex');
export const accountIndex = (branch: string, account: string) => blindIndex(`acct:${branch}:${account.replace(/^0+/, '')}`);
export const idIndex = (idNumber: string) => blindIndex(`id:${idNumber}`);

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
export const token = (bytes = 32) => randomBytes(bytes).toString('base64url');

export function safeEqual(a: string, b: string) {
  const x = Buffer.from(sha256(a)), y = Buffer.from(sha256(b));
  return timingSafeEqual(x, y);
}

const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const scryptAsync = (pw: string, salt: Buffer) => new Promise<Buffer>((ok, fail) =>
  scrypt(pw.normalize('NFKC'), salt, 32, SCRYPT, (e, key) => (e ? fail(e) : ok(key))));

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `scrypt.${salt.toString('base64url')}.${(await scryptAsync(password, salt)).toString('base64url')}`;
}
export async function verifyPassword(password: string, stored: string) {
  const [, salt, key] = stored.split('.');
  return timingSafeEqual(await scryptAsync(password, Buffer.from(salt, 'base64url')), Buffer.from(key, 'base64url'));
}

/* RFC 6238 time-based one-time codes, SHA-1, 6 digits, 30 s: what authenticator apps expect. */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function newTotpSecret() {
  return [...randomBytes(32)].map((b) => B32[b & 31]).join('');
}
function base32(s: string) {
  let bits = 0, acc = 0; const out: number[] = [];
  for (const ch of s) {
    acc = (acc << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); acc &= (1 << bits) - 1; }
  }
  return Buffer.from(out);
}
export function totpAt(secret: string, step: number) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', base32(secret)).update(msg).digest();
  const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
export const totpStep = (at = Date.now()) => Math.floor(at / 30_000);
/** Returns the matched step, or null. Steps at or before `lastStep` are refused so a code works once. */
export function verifyTotp(secret: string, code: string, lastStep: number): number | null {
  const nowStep = totpStep();
  for (const step of [nowStep, nowStep - 1, nowStep + 1]) {
    if (step > lastStep && safeEqual(totpAt(secret, step), code)) return step;
  }
  return null;
}
