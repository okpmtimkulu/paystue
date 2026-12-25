import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { addDays, clock, world, zaDate } from './kit.ts';

let w: Awaited<ReturnType<typeof world>>;
before(async () => { w = await world(); });
after(async () => { clock.set(null); await w.close(); });

test('instruction to beneficiary: two approvers, funds check, settlement, full trace', async () => {
  await w.person('STUDENT', 'S1001'); await w.person('STUDENT', 'S1002'); await w.person('PROVIDER', 'ACC01');
  const f = await w.upload(w.payFile('RUN-A', [{ student: 'S1001', amount: 1650 }, { student: 'S1002', amount: 1650.55 }, { cat: 'ACCOMMODATION', student: 'S1001', payee: 'ACC01', amount: 4500 }]));
  assert.equal(f.accepted, true);
  assert.equal(f.records, 3);
  const b = await w.ok('maker', 'GET', `/api/batches/${f.batchId}`);
  assert.equal(b.status, 'AWAITING_APPROVAL');
  assert.equal(b.total, 780055);
  assert.equal(b.approvalsNeeded, 1);

  const first = await w.approve(f.batchId);
  assert.equal(first.status.status, 'APPROVED');
  assert.match(first.status.status_note, /NSFAS: short by R 7 800\.55/);
  assert.equal((await w.payment('RUN-A-1')).status, 'PENDING', 'nothing leaves without money');

  await w.fund('NSFAS', 10_000, addDays(zaDate(), -1));
  await w.run();
  assert.match((await w.db.one('select status_note from batches where id=$1', [f.batchId])).status_note, /less than 3 days/);

  await w.fund('NSFAS', 7800.55, addDays(zaDate(), -3));
  await w.run();
  const p = await w.payment('RUN-A-3');
  assert.equal(p.status, 'PAID');
  const bal = (await w.safe()).NSFAS;
  assert.deepEqual(bal, { trust: 1_000_000, available: 1_000_000, clearing: 0, vouchers: 0 });

  const t = await w.ok('auditor', 'GET', `/api/payments/${p.id}`);
  assert.equal(t.file_ref, 'RUN-A');
  assert.equal(t.payee_no, 'ACC01');
  assert.deepEqual(t.events.map((e: any) => e.to_status), ['HELD', 'PENDING', 'SUBMITTED', 'PAID']);
  assert.equal(t.approvals[0].name, 'User app1');
  assert.ok(t.deposit.bank_reference && t.returnFiles.length === 1 && t.ledger.length === 4);
  assert.equal(t.ledger.reduce((n: number, e: any) => n + e.amount, 0), 0);
});

test('one file can mix a payment above R100 million with small ones, to the cent', async () => {
  await w.db.query(`insert into beneficiaries (kind, external_no, name) values ('INSTITUTION','UNIVEN-FEES','University fee account')`);
  const inst = (await w.db.one(`select id from beneficiaries where external_no='UNIVEN-FEES'`)).id;
  await w.ok('ops', 'POST', `/api/beneficiaries/${inst}/bank`, { branch: '051001', account: '330001234', holder: 'University of Venda' });
  await w.person('STUDENT', 'S2001'); await w.person('STUDENT', 'S2002');
  await w.fund('UNIVEN', 130_000_000);
  const f = await w.upload(w.payFile('BIG-1', [{ cat: 'TUITION', funder: 'UNIVEN', student: 'S2001', payee: 'UNIVEN-FEES', amount: 123_456_789.01 }, { funder: 'UNIVEN', student: 'S2002', amount: 0.99 }]));
  const [e] = await w.ok('app1', 'GET', `/api/exceptions?batch=${f.batchId}`);
  assert.equal(e.rule, 'OVER_LIMIT');
  await w.ok('ops', 'POST', `/api/exceptions/${e.id}/resolve`, { action: 'RELEASE', note: 'Bulk tuition confirmed with the Bursar' });
  const one = await w.approve(f.batchId, ['app1']);
  assert.deepEqual([one.approved, one.need], [false, 2]);
  await w.approve(f.batchId, ['app2']);
  await w.run();
  assert.equal((await w.payment('BIG-1-1')).status, 'PAID');
  assert.equal((await w.payment('BIG-1-2')).status, 'PAID');
  assert.equal((await w.safe()).UNIVEN.available, 13_000_000_000 - 12_345_678_901 - 99);
});

test('segregation of duties on a batch', async () => {
  await w.person('STUDENT', 'S3001'); await w.fund('NSFAS', 5_000_000);
  const f = await w.upload(w.payFile('SEG-1', [{ student: 'S3001', amount: 2600 }]));
  const b = await w.ok('app1', 'GET', `/api/batches/${f.batchId}`);
  assert.equal((await w.send('maker', 'POST', `/api/batches/${f.batchId}/decide`, { decision: 'APPROVE', contentHash: 'x', code: '000000' })).statusCode, 403);
  for (const k of ['ops', 'admin', 'auditor']) assert.equal((await w.send(k, 'POST', `/api/batches/${f.batchId}/decide`, { decision: 'APPROVE', contentHash: 'x', code: '000000' })).statusCode, 403, `${k} cannot approve`);
  assert.equal(b.status, 'IN_REVIEW');
  const [e] = await w.ok('app1', 'GET', `/api/exceptions?batch=${f.batchId}`);
  await w.ok('app1', 'POST', `/api/exceptions/${e.id}/resolve`, { action: 'RELEASE', note: 'Arrears for January included' });
  const again = await w.ok('app1', 'GET', `/api/batches/${f.batchId}`);
  const self = await w.send('app1', 'POST', `/api/batches/${f.batchId}/decide`, { decision: 'APPROVE', contentHash: again.contentHash, code: await w.code('app1') });
  assert.equal(self.statusCode, 403);
  assert.match(self.json().message, /released an exception/);
  const wrong = await w.send('app2', 'POST', `/api/batches/${f.batchId}/decide`, { decision: 'APPROVE', contentHash: again.contentHash, code: '000000' });
  assert.equal(wrong.json().code, 'CODE');
  const stale = await w.send('app2', 'POST', `/api/batches/${f.batchId}/decide`, { decision: 'APPROVE', contentHash: 'something else', code: await w.code('app2') });
  assert.equal(stale.json().code, 'CONTENT_CHANGED');
  const code = await w.code('app2');
  await w.ok('app2', 'POST', `/api/batches/${f.batchId}/decide`, { decision: 'APPROVE', contentHash: again.contentHash, code });
  await w.run();
  assert.equal((await w.payment('SEG-1-1')).status, 'PAID');
});

test('an authenticator code works once', async () => {
  await w.person('STUDENT', 'S3101'); await w.person('STUDENT', 'S3102');
  const a = await w.upload(w.payFile('ONCE-1', [{ student: 'S3101', amount: 10 }])), b = await w.upload(w.payFile('ONCE-2', [{ student: 'S3102', amount: 10 }]));
  const code = await w.code('app1');
  const hash = async (id: string) => (await w.ok('app1', 'GET', `/api/batches/${id}`)).contentHash;
  await w.ok('app1', 'POST', `/api/batches/${a.batchId}/decide`, { decision: 'APPROVE', contentHash: await hash(a.batchId), code });
  assert.equal((await w.send('app1', 'POST', `/api/batches/${b.batchId}/decide`, { decision: 'APPROVE', contentHash: await hash(b.batchId), code })).json().code, 'CODE');
});

test('urgent payment always needs two approvers and skips the lead time', async () => {
  await w.person('STUDENT', 'S4001'); await w.fund('DIRECT', 900, zaDate());
  const u = await w.ok('maker', 'POST', '/api/batches/urgent', { studentNo: 'S4001', category: 'MEAL', funder: 'DIRECT', period: zaDate().slice(0, 7), amount: '900', reason: 'Student stranded after flooding' });
  assert.equal((await w.approve(u.id, ['app1'])).approved, false);
  await w.approve(u.id, ['app2']);
  await w.run();
  assert.equal((await w.db.one('select status from payments where batch_id=$1', [u.id])).status, 'PAID');
});

test('bank details that change after approval stop that payment only', async () => {
  const id = await w.person('STUDENT', 'S5001'); await w.person('STUDENT', 'S5002');
  const f = await w.upload(w.payFile('CHG-1', [{ student: 'S5001', amount: 100 }, { student: 'S5002', amount: 200 }], { date: addDays(zaDate(), 2) }));
  await w.approve(f.batchId);
  await w.ok('ops', 'POST', `/api/beneficiaries/${id}/bank`, { branch: '250655', account: '62345678901', holder: 'Student S5001' });
  clock.set(new Date(Date.now() + 2 * 86400_000));
  await w.run();
  clock.set(null);
  assert.equal((await w.payment('CHG-1-2')).status, 'PAID');
  const held = await w.payment('CHG-1-1');
  assert.equal(held.status, 'HELD');
  assert.match(held.status_reason, /RECENT_BANK_CHANGE/);
  assert.notEqual(held.batch_id, f.batchId, 'moved to its own batch for fresh approval');
  await w.safe();
});

test('returned, recalled, refunded and reissued money always adds up', async () => {
  await w.person('STUDENT', 'S6001', { tail: '9992' }); await w.person('STUDENT', 'S6002', { tail: '9991' }); await w.person('STUDENT', 'S6003');
  const start = (await w.safe()).NSFAS;
  await w.pay('RET-1', [{ student: 'S6001', amount: 1000 }, { student: 'S6002', amount: 500 }, { student: 'S6003', amount: 250 }]);
  await w.run();
  assert.equal((await w.payment('RET-1-1')).status, 'FAILED');
  assert.equal((await w.payment('RET-1-2')).status, 'REJECTED');
  assert.equal((await w.safe()).NSFAS.available, start.available - 25_000);

  const p = await w.payment('RET-1-3');
  await w.ok('app1', 'POST', `/api/payments/${p.id}/recall`, { reason: 'Paid to a deregistered student', code: await w.code('app1') });
  assert.equal((await w.payment('RET-1-3')).status, 'REVERSED');
  assert.equal((await w.safe()).NSFAS.available, start.available);

  const failed = await w.payment('RET-1-1');
  const r = await w.ok('maker', 'POST', '/api/batches/reissue', { paymentIds: [failed.id], paymentDate: zaDate() });
  assert.equal((await w.db.one('select instruction_ref from payments where batch_id=$1', [r.id])).instruction_ref, 'RET-1-1-R1');
  assert.equal((await w.send('maker', 'POST', '/api/batches/reissue', { paymentIds: [failed.id], paymentDate: zaDate() })).statusCode, 409);
  assert.equal((await w.send('ops', 'POST', '/api/funding/refunds', { funder: 'NSFAS', paymentIds: [failed.id], reason: 'Try to refund as well' })).statusCode, 409, 'reissued money cannot also be refunded');

  const q = await w.ok('ops', 'POST', '/api/funding/refunds', { funder: 'NSFAS', paymentIds: [p.id], reason: 'Student left the University' });
  await w.ok('app1', 'POST', `/api/funding/refunds/${q.id}/decide`, { approve: true, code: await w.code('app1') });
  assert.equal((await w.payment('RET-1-3')).status, 'REFUNDED');
  const end = (await w.safe()).NSFAS;
  assert.equal(end.trust, start.trust - 25_000);
  await w.run();
  const last = await w.db.all(`select record_count from files where direction='OUT' and type='STATUS' and batch_id=$1 order by received_at`, [failed.batch_id]);
  assert.ok(last.length >= 2, 'later changes are reported to ITS in a new file');
});

test('students without a bank account collect cash with a voucher', async () => {
  const id = await w.person('STUDENT', 'S7001', { cash: true }); await w.person('STUDENT', 'S7002', { cash: true });
  await w.pay('CASH-1', [{ student: 'S7001', amount: 800 }, { student: 'S7002', amount: 300 }]);
  assert.equal((await w.safe()).NSFAS.vouchers, 110_000);
  const msgs = await w.ok(null, 'GET', '/api/demo/messages?number=S7001');
  const pin = /PIN: (\d{5})/.exec(msgs.map((m: any) => m.body).join())![1], no = /Voucher ([\d ]{19})/.exec(msgs.map((m: any) => m.body).join())![1];
  const { key } = await w.ok('admin', 'POST', '/api/api-clients', { id: 'cash-partner', name: 'Retail partner', scope: 'CASH_PARTNER', allowedIps: ['127.0.0.1'] });
  const redeem = (b: object, k = key) => w.app.inject({ method: 'POST', url: '/partner/v1/vouchers/redeem', headers: { authorization: `Bearer ${k}` }, payload: { voucherNo: no, outlet: 'Thohoyandou Spar', ...b } });
  assert.equal((await redeem({ pin }, 'cash-partner.nope')).statusCode, 401);
  assert.equal((await redeem({ pin: pin === '00000' ? '11111' : '00000' })).statusCode, 403);
  const ok = await redeem({ pin });
  assert.equal(ok.json().amount, 80_000);
  assert.equal((await redeem({ pin })).statusCode, 403, 'cannot be collected twice');
  assert.equal((await w.db.one('select status from payments where payee_id=$1', [id])).status, 'PAID');
  clock.set(new Date(Date.now() + 31 * 86400_000)); await w.run(); clock.set(null);
  assert.equal((await w.payment('CASH-1-2')).status, 'FAILED');
  assert.equal((await w.safe()).NSFAS.vouchers, 0);
});
