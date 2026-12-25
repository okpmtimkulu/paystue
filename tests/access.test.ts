import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { clock, PASSWORD, world, zaDate } from './kit.ts';
import { config } from '../server/config.ts';
import { generateKeys, open, seal } from '../server/h2h/pgp.ts';
import { iso20022Rail, pain001, pain002 } from '../server/adapters/iso20022.ts';
import { applyResults } from '../server/domain/settlement.ts';
import { COOKIE } from '../server/app.ts';
import { totpAt, totpStep } from '../server/lib/crypto.ts';
import { csvCell, parseAmount, parseCsv, rand, validSaId } from '../server/lib/util.ts';

let w: Awaited<ReturnType<typeof world>>;
before(async () => { w = await world(); await generateKeys(true); await w.fund('NSFAS', 1_000_000); });
after(async () => { clock.set(null); await w.close(); });

const signInAs = async (number: string) => {
  const { id } = await w.ok(null, 'POST', '/api/auth/otp/request', { number });
  const msgs = await w.ok(null, 'GET', `/api/demo/messages?number=${number}`), code = /(\d{6}) is your code to sign in/.exec(msgs[0].body)![1];
  const r = await w.send(null, 'POST', '/api/auth/otp/verify', { id, code });
  return { id, code, cookie: r.cookies.find((c) => c.name === COOKIE)!.value };
};
const as = (cookie: string, method: 'GET' | 'POST', url: string, payload?: object) => w.app.inject({ method, url, payload, headers: { 'x-paystue': '1' }, cookies: { [COOKIE]: cookie } });

test('small helpers', () => {
  assert.equal(validSaId('8001015009087'), true); assert.equal(validSaId('8001015009088'), false); assert.equal(validSaId('8013015009087'), false);
  assert.deepEqual(['100000000.01', '0.1', '1.005', '1e3', '-5', ''].map(parseAmount), [10_000_000_001, 10, null, null, null, null]);
  assert.equal(rand(10_000_000_001), 'R 100 000 000.01'); assert.equal(rand(-5), '-R 0.05');
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"'); assert.equal(csvCell('-12.50'), '-12.50');
  assert.deepEqual(parseCsv('a,"b ""x"", c"\r\n1,2\n'), [['a', 'b "x", c'], ['1', '2']]);
});

test('nothing is reachable without signing in, and reads respect the role', async () => {
  for (const u of ['/api/overview?period=2026-01', '/api/batches', '/api/payments', '/api/beneficiaries', '/api/funding', '/api/users', '/api/export', '/api/my', '/api/files', '/api/settings', '/api/reports/audit?from=2026-01-01&to=2026-01-02'])
    assert.equal((await w.send(null, 'GET', u)).statusCode, 401, u);
  assert.equal((await w.send('maker', 'GET', '/api/users')).statusCode, 403);
  assert.equal((await w.send('ops', 'GET', '/api/export')).statusCode, 403);
  assert.equal((await w.send('maker', 'GET', '/api/reports/audit?from=2026-01-01&to=2026-01-02')).statusCode, 403);
  assert.equal((await w.app.inject({ method: 'POST', url: '/api/auth/logout' })).json().code, 'CSRF');
});

test('sign-in: wrong password, wrong code and unknown user look the same; five failures lock the account', async () => {
  const go = (email: string, password: string, code: string) => w.send(null, 'POST', '/api/auth/login', { email, password, code });
  const a = await go('nobody@test.example', PASSWORD, '123456'), b = await go('auditor@test.example', 'wrong password', await w.code('auditor')), c = await go('auditor@test.example', PASSWORD, '000000');
  assert.deepEqual([a.body, b.body], [c.body, c.body]);
  for (let i = 0; i < 3; i++) await go('auditor@test.example', 'x', '000000');
  assert.equal((await go('auditor@test.example', PASSWORD, await w.code('auditor'))).statusCode, 423);
  await w.db.query('update users set locked_until = null');
});

test('students see only their own record, and change bank details with a second code', async () => {
  const s1 = await w.person('STUDENT', 'A100'); await w.person('STUDENT', 'A200');
  await w.pay('OWN-1', [{ student: 'A100', amount: 100 }, { student: 'A200', amount: 200 }]);
  const { cookie, id, code } = await signInAs('A100');
  const me = (await as(cookie, 'GET', '/api/my')).json();
  assert.deepEqual([me.external_no, me.recent.length, me.recent[0].amount, me.year.total], ['A100', 1, 10_000, 10_000]);
  assert.equal((await as(cookie, 'GET', '/api/payments')).statusCode, 403);
  const other = await w.payment('OWN-1-2');
  assert.equal((await as(cookie, 'POST', '/api/my/tickets', { topic: 'PAYMENT_NOT_RECEIVED', body: 'Where is it?', paymentId: other.id })).statusCode, 404);
  assert.equal((await w.send(null, 'POST', '/api/auth/otp/verify', { id, code })).statusCode, 401, 'a code works once');

  const bank = { branch: '250655', account: '62000111222', holder: 'Student A100' };
  assert.equal((await as(cookie, 'POST', '/api/my/bank', { ...bank, otpId: id, code })).statusCode, 401, 'sign-in code is not enough');
  const otp = (await as(cookie, 'POST', '/api/my/bank/code')).json();
  const c2 = /(\d{6}) is your code to change/.exec((await w.ok(null, 'GET', '/api/demo/messages?number=A100'))[0].body)![1];
  const done = (await as(cookie, 'POST', '/api/my/bank', { ...bank, otpId: otp.id, code: c2 })).json();
  assert.equal(done.outcome, 'VERIFIED');
  await w.upload(w.payFile('OWN-2', [{ student: 'A100', cat: 'TRANSPORT', amount: 100 }]));
  assert.match((await w.payment('OWN-2-1')).status_reason, /RECENT_BANK_CHANGE/);
  await w.ok('ops', 'GET', `/api/beneficiaries/${s1}`); await w.ok('ops', 'GET', `/api/beneficiaries/${s1}`);
  const mine = JSON.parse((await as(cookie, 'GET', '/api/my/data')).body);
  assert.deepEqual(mine.accessedBy.filter((x: any) => x.action === 'beneficiary.viewed').map((x: any) => x.actor), ['User ops'], 'the student sees who opened the record, once');
  assert.equal(mine.bankAccounts.length, 2);
  assert.ok(!JSON.stringify(mine).includes('A200'));
  await w.db.query('update beneficiaries set active=false where id=$1', [s1]);
  assert.equal((await as(cookie, 'GET', '/api/my')).statusCode, 401, 'deactivation ends the session');
});

test('sign-in form does not reveal which student numbers exist, and codes stop after five tries', async () => {
  const real = await w.send(null, 'POST', '/api/auth/otp/request', { number: 'A200' }), fake = await w.send(null, 'POST', '/api/auth/otp/request', { number: 'ZZZ999' });
  assert.deepEqual([real.statusCode, Object.keys(real.json())], [fake.statusCode, Object.keys(fake.json())]);
  const id = real.json().id, code = /(\d{6}) is/.exec((await w.ok(null, 'GET', '/api/demo/messages?number=A200'))[0].body)![1], wrong = code === '111111' ? '222222' : '111111';
  for (let i = 0; i < 5; i++) await w.send(null, 'POST', '/api/auth/otp/verify', { id, code: wrong });
  assert.equal((await w.send(null, 'POST', '/api/auth/otp/verify', { id, code })).statusCode, 401);
});

test('provider staff cannot create a payment approver on their own', async () => {
  const u = await w.ok('admin', 'POST', '/api/users', { email: 'new.approver@test.example', name: 'New Approver', role: 'univ_approver' });
  assert.equal(u.countersignNeeded, true);
  const token = u.setupUrl.split('#')[1];
  assert.equal((await w.send(null, 'POST', '/api/auth/setup/begin', { token })).statusCode, 404);
  assert.equal((await w.send('admin', 'POST', `/api/users/${u.id}/countersign`)).statusCode, 403);
  await w.ok('app1', 'POST', `/api/users/${u.id}/countersign`);
  const s = await w.ok(null, 'POST', '/api/auth/setup/begin', { token });
  assert.equal((await w.send(null, 'POST', '/api/auth/setup/finish', { token, password: 'short', code: '000000' })).statusCode, 400);
  await w.ok(null, 'POST', '/api/auth/setup/finish', { token, password: 'a long enough phrase', code: totpAt(s.secret, totpStep()) });
  assert.equal((await w.send(null, 'POST', '/api/auth/setup/begin', { token })).statusCode, 404, 'the link works once');
  await w.ok('admin', 'POST', `/api/users/${u.id}/status`, { active: false });
});

test('ITS link over HTTPS: key, address, encryption, signature, acknowledgement, status file', async () => {
  await w.person('STUDENT', 'H100');
  const { key } = await w.ok('admin', 'POST', '/api/api-clients', { id: 'univen-its', name: 'UNIVEN ITS', scope: 'ITS', allowedIps: ['10.20.0.0/16'] });
  const post = (body: string | Buffer, ip: string, k = key) => w.app.inject({ method: 'POST', url: '/h2h/v1/files', remoteAddress: ip, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/pgp-encrypted' }, payload: body });
  const get = (url: string) => w.app.inject({ method: 'GET', url, remoteAddress: '10.20.3.4', headers: { authorization: `Bearer ${key}` } });
  const text = w.payFile('H2H-1', [{ student: 'H100', amount: 10 }]), sealed = await seal(text, 'university', 'paystue');
  assert.equal((await post(sealed, '10.20.3.4', 'univen-its.wrong')).statusCode, 401);
  assert.equal((await post(sealed, '41.1.1.1')).json().code, 'ADDRESS');
  assert.match((await post(text, '10.20.3.4')).json().reason, /could not be decrypted/);
  assert.match((await post(await seal(text, 'paystue', 'paystue'), '10.20.3.4')).json().reason, /not signed with the University key/);
  const r = await post(sealed, '10.20.3.4');
  assert.equal(r.statusCode, 202);
  const acks = (await get('/h2h/v1/files?type=ACK')).json(), ack = acks.find((a: any) => a.file_ref === r.json().ackRef);
  const plain = await open((await get(`/h2h/v1/files/${ack.id}`)).rawPayload, 'university', 'paystue');
  assert.match(plain, /\r\nR\|1\|H2H-1\|ACCEPTED\|\|1\|1\|0\|10\.00\|PB/);
  await w.approve(r.json().batchId); await w.run();
  const st = (await get('/h2h/v1/files?type=STATUS')).json().at(-1);
  assert.match(await open((await get(`/h2h/v1/files/${st.id}`)).rawPayload, 'university', 'paystue'), /S\|1\|H2H-1-1\|PAID\|/);
});

test('ITS link over SFTP folders: pick up, archive, reply, survive a repeat', async () => {
  mkdirSync(config.h2h.inDir, { recursive: true });
  await w.person('STUDENT', 'H200');
  const master = ['H|PAYSTUE|1.0|BENMAST|UNIVEN|MAST-1|2026-01-01T00:00:00Z||Registrations', `S|1|H300|${w.idNo()}|Rudzani Test|0821112222||Y|EFT|470010|1300001234|SAVINGS|R Test`, 'S|2|H301|1234567890123|Bad Id|0821112223||Y|EFT||||', 'T|2|0.00'].join('\n') + '\n';
  writeFileSync(join(config.h2h.inDir, 'master.pgp'), await seal(master, 'university', 'paystue'));
  writeFileSync(join(config.h2h.inDir, 'half.pgp.tmp'), 'still uploading');
  await w.run(); await w.run();
  assert.deepEqual(readdirSync(config.h2h.inDir).sort(), ['archive', 'half.pgp.tmp']);
  const out = readdirSync(config.h2h.outDir), avs = out.find((f) => f.startsWith('AVSRES_'))!, ack = out.find((f) => f.includes('ACK-MAST-1'))!;
  assert.match(await open(readFileSync(join(config.h2h.outDir, avs)), 'university', 'paystue'), /V\|1\|H300\|1234\|VERIFIED/);
  assert.match(await open(readFileSync(join(config.h2h.outDir, ack)), 'university', 'paystue'), /PARTIAL[\s\S]*E\|2\|2\|H301\|INVALID_RECORD\|ID number failed/);
});

test('ISO 20022 bank link: valid instruction, results applied once, crash safe', async () => {
  await w.person('STUDENT', 'I100'); await w.person('STUDENT', 'I200'); await w.person('STUDENT', 'I300');
  const real = w.services.rail, rail = iso20022Rail();
  w.services.rail = rail;
  await w.pay('ISO-1', [{ student: 'I100', amount: 11 }, { student: 'I200', amount: 22.5 }, { student: 'I300', amount: 33 }]);
  const [f] = readdirSync(config.railOutDir), xml = readFileSync(join(config.railOutDir, f), 'utf8');
  assert.match(xml, /<NbOfTxs>3<\/NbOfTxs><CtrlSum>66\.50<\/CtrlSum>/);
  const refs = [...xml.matchAll(/<EndToEndId>(\w+)<\/EndToEndId>/g)].map((m) => m[1]);
  const rpt = (tx: string) => `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.002.001.10"><CstmrPmtStsRpt><GrpHdr><MsgId>BANK77</MsgId></GrpHdr><OrgnlPmtInfAndSts>${tx}</OrgnlPmtInfAndSts></CstmrPmtStsRpt></Document>`;
  const tx = (ref: string, s: string, why = '') => `<TxInfAndSts><OrgnlEndToEndId>${ref}</OrgnlEndToEndId><TxSts>${s}</TxSts>${why}</TxInfAndSts>`;
  writeFileSync(join(config.railInDir, '1.xml'), rpt(tx(refs[0], 'ACSC') + tx(refs[1], 'RJCT', '<StsRsnInf><Rsn><Cd>AC04</Cd></Rsn><AddtlInf>Closed account</AddtlInf></StsRsnInf>') + tx(refs[2], 'ACSP')));
  writeFileSync(join(config.railInDir, '0-broken.xml'), '<nope');
  const quiet = console.error; console.error = () => {};
  await w.run(); console.error = quiet;
  assert.deepEqual([(await w.payment('ISO-1-1')).status, (await w.payment('ISO-1-2')).status, (await w.payment('ISO-1-3')).status], ['PAID', 'REJECTED', 'SUBMITTED']);
  assert.equal((await w.payment('ISO-1-2')).fail_cause, 'BENEFICIARY');
  assert.ok(existsSync(join(config.railInDir, 'failed')));
  assert.equal(await applyResults(w.db, pain002(rpt(tx(refs[0], 'ACSC')))), 0, 'replay changes nothing');
  await w.safe();
  assert.match(pain001({ batchNo: 'B', paymentDate: zaDate(), urgent: true, payments: [{ railRef: 'X', amount: 1, branch: '1', account: '2', accountType: 'SAVINGS', name: 'A & <B>', reference: 'r' }] }), /A &amp; &lt;B&gt;/);
  w.services.rail = real;
});

test('University single sign-on: signed token, known account, no provider roles', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256'), jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  let claims: Record<string, unknown> = {}, audience = 'client-1';
  const idp = createServer(async (req, res) => {
    const base = `http://127.0.0.1:${(idp.address() as any).port}`; res.setHeader('content-type', 'application/json');
    if (req.url!.includes('openid-configuration')) res.end(JSON.stringify({ issuer: base, authorization_endpoint: `${base}/auth`, token_endpoint: `${base}/token`, jwks_uri: `${base}/keys` }));
    else if (req.url === '/keys') res.end(JSON.stringify({ keys: [jwk] }));
    else res.end(JSON.stringify({ id_token: await new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(base).setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey) }));
  });
  await new Promise<void>((ok) => idp.listen(0, '127.0.0.1', ok));
  (config as any).oidc = { issuer: `http://127.0.0.1:${(idp.address() as any).port}`, clientId: 'client-1', clientSecret: 's' };
  const attempt = async (c: object, o: { badState?: boolean; badNonce?: boolean } = {}) => {
    const a = await w.app.inject({ method: 'GET', url: '/api/auth/sso/start' }), u = new URL(a.headers.location as string), ck = a.cookies.find((x) => x.name === 'paystue_sso')!.value;
    claims = { nonce: o.badNonce ? 'zzz' : u.searchParams.get('nonce'), ...c };
    return w.app.inject({ method: 'GET', url: `/api/auth/sso/callback?code=abc&state=${o.badState ? 'nope' : u.searchParams.get('state')}`, cookies: { paystue_sso: ck } });
  };
  const good = await attempt({ sub: 'entra-1', email: 'Maker@test.example' });
  assert.equal(good.headers.location, '/');
  assert.equal((await as(good.cookies.find((c) => c.name === COOKIE)!.value, 'GET', '/api/me')).json().session.role, 'univ_maker');
  for (const [c, o] of [[{ sub: 'x', email: 'stranger@test.example' }, {}], [{ sub: 'y', email: 'maker@test.example' }, {}], [{ sub: 'z', email: 'admin@test.example' }, {}], [{ sub: 'entra-1' }, { badState: true }], [{ sub: 'entra-1' }, { badNonce: true }]] as const)
    assert.match((await attempt(c, o)).headers.location as string, /sign-in\?problem=/, JSON.stringify([c, o]));
  audience = 'someone-else';
  assert.match((await attempt({ sub: 'entra-1' })).headers.location as string, /problem=/);
  idp.close(); (config as any).oidc = null;
});

test('service desk, incidents, parallel run', async () => {
  await w.person('PROVIDER', 'L100');
  const { cookie } = await signInAs('L100');
  const t = (await as(cookie, 'POST', '/api/my/tickets', { topic: 'PAYMENT_NOT_RECEIVED', body: 'March rent is missing for two students' })).json();
  await w.ok('ops', 'POST', `/api/tickets/${t.id}/reply`, { body: 'Paid this morning', resolve: true });
  assert.equal((await as(cookie, 'GET', '/api/my/tickets')).json()[0].messages.length, 2);
  const i = await w.ok('ops', 'POST', '/api/incidents', { type: 'FRAUD', severity: 'HIGH', title: 'Account takeover attempt', description: 'Two bank changes from one device', paymentsAffected: 0 });
  assert.equal((await w.send('ops', 'POST', `/api/incidents/${i.id}/step`, { step: 'closed', rootCause: 'x' })).statusCode, 409);
  for (const step of ['contained', 'university_notified', 'closed']) await w.ok('ops', 'POST', `/api/incidents/${i.id}/step`, { step, rootCause: 'SIM swap' });
  const cmp = await w.ok('ops', 'POST', '/api/parallel?name=Week+1&period=2026-01', Buffer.from('ref,amount,status\nOWN-1-1,100.00,Paid\nOWN-1-2,201.00,Paid\nGHOST,5.00,Paid\n'), { 'content-type': 'text/csv' });
  assert.deepEqual([cmp.compared, cmp.matched, cmp.differences.map((d: any) => d.issue)], [3, 1, ['Amount differs', 'Not in PayStue']]);
});

test('a busy campus behind one address is not locked out, but guessing on one account is', async () => {
  // Every request below comes from the same address.
  const ask = async (number: string) => (await w.send(null, 'POST', '/api/auth/otp/request', { number })).statusCode;
  assert.deepEqual([...new Set(await Promise.all(Array.from({ length: 200 }, (_, i) => ask(`2799${String(i).padStart(4, '0')}`))))], [200]);
  const same: number[] = []; for (let i = 0; i < 7; i++) same.push(await ask('27990000'));
  assert.equal(same.at(-1), 429, 'one number is limited');
  const guesses: number[] = []; for (let i = 0; i < 12; i++) guesses.push((await w.send(null, 'POST', '/api/auth/login', { email: 'nobody@univen.example', password: 'wrong', code: '000000' })).statusCode);
  assert.equal(guesses[0], 401); assert.equal(guesses.at(-1), 429, 'one account is limited');
  assert.equal((await w.send(null, 'POST', '/api/auth/login', { email: 'someone.else@univen.example', password: 'wrong', code: '000000' })).statusCode, 401, 'others are not affected');
  // A made-up session cookie does not buy a fresh allowance.
  const r = await w.app.inject({ method: 'GET', url: '/api/me', cookies: { [COOKIE]: 'made-up' } });
  assert.equal(r.headers['x-ratelimit-limit'], '6000');
});
