import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Db } from './db/index.ts';
import { config } from './config.ts';
import { audit } from './domain/audit.ts';
import { startSession } from './domain/access.ts';
import { AppError, clock } from './lib/util.ts';

/**
 * OpenID Connect sign-in for University staff (Microsoft Entra ID).
 * Authorisation code flow with PKCE. The account must already exist here with a role: Entra proves who
 * the person is, PayStue decides what they may do. When Entra disables a leaver, they can no longer sign in.
 */
interface Meta { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string }
let cached: { meta: Meta; keys: ReturnType<typeof createRemoteJWKSet> } | null = null;

async function discover() {
  if (!config.oidc) throw new AppError(404, 'NO_SSO', 'Single sign-on is not configured');
  if (!cached) {
    const r = await fetch(`${config.oidc.issuer}/.well-known/openid-configuration`);
    if (!r.ok) throw new AppError(502, 'SSO', 'The sign-in service did not answer');
    const meta = (await r.json()) as Meta;
    cached = { meta, keys: createRemoteJWKSet(new URL(meta.jwks_uri)) };
  }
  return { ...cached, oidc: config.oidc };
}
const redirectUri = () => `${config.publicUrl}/api/auth/sso/callback`;
const rnd = () => randomBytes(24).toString('base64url');

export async function ssoStart() {
  const { meta, oidc } = await discover(), state = rnd(), nonce = rnd(), verifier = rnd() + rnd();
  const url = new URL(meta.authorization_endpoint);
  for (const [k, v] of Object.entries({
    client_id: oidc.clientId, response_type: 'code', redirect_uri: redirectUri(), scope: 'openid profile email', state, nonce,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  })) url.searchParams.set(k, v);
  return { url: url.toString(), cookie: `${state}.${nonce}.${verifier}` };
}

export async function ssoFinish(db: Db, query: { code?: string; state?: string }, cookie: string | undefined, ip: string, agent: string): Promise<string> {
  const { meta, keys, oidc } = await discover(), [state, nonce, verifier] = (cookie ?? '').split('.');
  if (!query.code || !state || query.state !== state) throw new AppError(401, 'SSO', 'Sign-in was interrupted. Please try again.');
  const r = await fetch(meta.token_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: query.code, redirect_uri: redirectUri(), client_id: oidc.clientId, client_secret: oidc.clientSecret, code_verifier: verifier }),
  });
  if (!r.ok) throw new AppError(401, 'SSO', 'The sign-in service refused the request');
  const { id_token } = (await r.json()) as { id_token: string };
  const { payload } = await jwtVerify(id_token, keys, { issuer: meta.issuer, audience: oidc.clientId }).catch(() => { throw new AppError(401, 'SSO', 'The sign-in response could not be verified'); });
  if (payload.nonce !== nonce || !payload.sub) throw new AppError(401, 'SSO', 'The sign-in response could not be verified');
  const email = String(payload.email ?? payload.preferred_username ?? '').toLowerCase();
  return db.tx(async (q) => {
    // First sign-in links the directory identity; after that only that identity matches, even if an address is reused.
    const u = await q.first(`select id, name, role, status, sso_subject from users where sso_subject = $1 or (sso_subject is null and email = $2) order by sso_subject nulls last limit 1`, [payload.sub, email]);
    if (!u || !['ACTIVE', 'INVITED'].includes(u.status) || !u.role.startsWith('univ_')) throw new AppError(403, 'SSO_NO_ACCOUNT', 'You are signed in to the University, but you have no PayStue access. Ask the system administrator.');
    await q.query(`update users set sso_subject = $2, status = 'ACTIVE', last_login_at = $3 where id = $1`, [u.id, payload.sub, clock.now()]);
    const t = await startSession(q, { userId: u.id }, ip, agent);
    await audit(q, { id: u.id, name: u.name, role: u.role, ip }, 'login', 'user', u.id, { method: 'University single sign-on' });
    return t;
  });
}
export const resetSsoCache = () => { cached = null; };
