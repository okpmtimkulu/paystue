import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { addMonths, world, zaDate } from './kit.ts';

let w: Awaited<ReturnType<typeof world>>;
before(async () => { w = await world(); await w.fund('NSFAS', 5_000_000); });
after(() => w.close());
const rulesOn = async (ref: string) => (await w.db.all(`select e.rule from exceptions e join payments p on p.id=e.payment_id where p.instruction_ref=$1 and e.status='OPEN' order by 1`, [ref])).map((r) => r.rule);

test('duplicate files are refused by content and by reference, and both attempts are kept', async () => {
  await w.person('STUDENT', 'D001');
  const text = w.payFile('DUP-1', [{ student: 'D001', amount: 100 }]);
  assert.equal((await w.upload(text)).accepted, true);
  const same = await w.upload(text);
  assert.match(same.reason, /DUPLICATE_FILE: this content/);
  const ref = await w.upload(w.payFile('DUP-1', [{ student: 'D001', amount: 101 }]));
  assert.match(ref.reason, /DUPLICATE_FILE: this reference/);
  assert.equal((await w.db.one(`select count(*) as n from files where file_ref='DUP-1'`)).n, 3);
  assert.equal((await w.db.one(`select count(*) as n from files where direction='OUT' and type='ACK' and file_ref like 'ACK-DUP-1-%'`)).n, 3, 'every attempt is acknowledged');
});

test('reused instruction references are refused line by line', async () => {
  const f = await w.upload(w.payFile('DUP-2', [{ ref: 'DUP-1-1', student: 'D001', amount: 100 }, { ref: 'DUP-2-9', cat: 'TRANSPORT', student: 'D001', amount: 50 }]));
  assert.deepEqual([f.accepted, f.records, f.rejectedLines], [true, 2, 1]);
});

test('repeat payments are held, in the same file and across files', async () => {
  await w.person('STUDENT', 'D010');
  await w.upload(w.payFile('REP-1', [{ student: 'D010', amount: 100 }, { student: 'D010', amount: 100 }]));
  assert.equal((await w.payment('REP-1-1')).status, 'PENDING');
  assert.deepEqual(await rulesOn('REP-1-2'), ['DUPLICATE_PAYMENT']);
  await w.upload(w.payFile('REP-2', [{ student: 'D010', amount: 999 }]));
  assert.deepEqual(await rulesOn('REP-2-1'), ['DUPLICATE_PAYMENT']);
});

test('the database itself refuses a second live payment', async () => {
  const p = await w.payment('REP-1-2');
  await assert.rejects(w.db.query(`update payments set status='PENDING' where id=$1`, [p.id]), /one_live_payment/);
});

test('same person under two student numbers', async () => {
  const id = w.idNo();
  await w.person('STUDENT', 'D020', { idNumber: id }); await w.person('STUDENT', 'D021', { idNumber: id });
  await w.upload(w.payFile('PER-1', [{ student: 'D020', amount: 100 }, { student: 'D021', amount: 100 }]));
  assert.deepEqual(await rulesOn('PER-1-2'), ['DUPLICATE_PERSON']);
});

test('shared account, over limit, wrong period', async () => {
  await w.person('STUDENT', 'D030', { account: '1200099001' }); await w.person('STUDENT', 'D031', { account: '1200099001' }); await w.person('STUDENT', 'D032');
  await w.upload(w.payFile('RVW-1', [{ student: 'D030', amount: 100 }, { student: 'D032', amount: 2500.01 }, { student: 'D032', cat: 'TRANSPORT', amount: 10, period: addMonths(zaDate().slice(0, 7), -5) }]));
  assert.deepEqual(await rulesOn('RVW-1-1'), ['SHARED_ACCOUNT']);
  assert.deepEqual(await rulesOn('RVW-1-2'), ['OVER_LIMIT']);
  assert.deepEqual(await rulesOn('RVW-1-3'), ['PERIOD_MISMATCH']);
});

test('money never goes to an unverified, mismatched or ineligible recipient', async () => {
  await w.person('STUDENT', 'D040', { tail: '9993' }); await w.person('STUDENT', 'D041', { account: '1200055001' }); await w.person('STUDENT', 'D042', { registered: false }); await w.person('STUDENT', 'D043');
  await w.person('PROVIDER', 'P040', { accredited: false }); await w.person('PROVIDER', 'P041', { accreditedTo: '2020-01-01' }); await w.person('PROVIDER', 'P042');
  await w.upload(w.payFile('BLK-1', [
    { student: 'D040', amount: 1 }, { student: 'D041', amount: 1, branch: '470010', account: '1200055002' }, { student: 'D042', amount: 1 },
    { cat: 'ACCOMMODATION', student: 'D043', payee: 'P040', amount: 1 }, { cat: 'ACCOMMODATION', student: 'D041', payee: 'P041', amount: 1 }, { cat: 'ACCOMMODATION', student: 'D040', amount: 1 },
    { cat: 'ACCOMMODATION', funder: 'DIRECT', student: 'D042', payee: 'P042', amount: 1 }]));
  const want = [['NO_VERIFIED_ACCOUNT'], ['ACCOUNT_MISMATCH'], ['NOT_REGISTERED'], ['NOT_ACCREDITED'], ['NOT_ACCREDITED'], ['NO_VERIFIED_ACCOUNT', 'WRONG_RECIPIENT'], ['NOT_REGISTERED', 'WRONG_RECIPIENT']];
  for (const [i, rules] of want.entries()) assert.deepEqual(await rulesOn(`BLK-1-${i + 1}`), rules, `line ${i + 1}`);
  const e = await w.db.one(`select e.id from exceptions e join payments p on p.id=e.payment_id where p.instruction_ref='BLK-1-1'`);
  const r = await w.send('ops', 'POST', `/api/exceptions/${e.id}/resolve`, { action: 'RELEASE', note: 'Please just pay this one' });
  assert.equal(r.statusCode, 403);
  assert.match(r.json().message, /cannot be overridden/);
  await assert.rejects(w.db.query(`update bank_accounts set is_current=true where status='FAILED'`), /check constraint/);
});

test('fixing the cause clears the exception without anyone overriding it', async () => {
  const id = await w.person('STUDENT', 'D050', { tail: '9995' });
  const f = await w.upload(w.payFile('FIX-1', [{ student: 'D050', amount: 70 }]));
  assert.deepEqual(await rulesOn('FIX-1-1'), ['NO_VERIFIED_ACCOUNT']);
  await w.ok('ops', 'POST', `/api/beneficiaries/${id}/bank`, { branch: '470010', account: '1200077001', holder: 'Student D050' });
  assert.deepEqual(await rulesOn('FIX-1-1'), []);
  assert.equal((await w.db.one('select status from batches where id=$1', [f.batchId])).status, 'AWAITING_APPROVAL');
});

test('provider over capacity and sanctions list', async () => {
  const listed = w.idNo();
  await w.person('PROVIDER', 'P060', { capacity: 1 }); await w.person('STUDENT', 'D060'); await w.person('STUDENT', 'D061'); await w.person('STUDENT', 'D062', { idNumber: listed });
  await w.ok('admin', 'POST', '/api/watchlist', Buffer.from(`name,id number,source\nListed Person,${listed},UNSC\n`), { 'content-type': 'text/csv' });
  await w.upload(w.payFile('CAP-1', [{ cat: 'ACCOMMODATION', student: 'D060', payee: 'P060', amount: 1 }, { cat: 'ACCOMMODATION', student: 'D061', payee: 'P060', amount: 1 }, { student: 'D062', amount: 1 }]));
  assert.deepEqual([await rulesOn('CAP-1-1'), await rulesOn('CAP-1-2'), await rulesOn('CAP-1-3')], [[], ['OVER_CAPACITY'], ['WATCHLIST']]);
});

test('clean payments are not delayed by held ones', async () => {
  await w.person('STUDENT', 'D070'); await w.person('STUDENT', 'D071', { tail: '9994' });
  const f = await w.upload(w.payFile('SPL-1', [{ student: 'D070', amount: 5 }, { student: 'D071', amount: 5 }]));
  const { id } = await w.ok('maker', 'POST', `/api/batches/${f.batchId}/split`);
  await w.approve(f.batchId); await w.run();
  assert.equal((await w.payment('SPL-1-1')).status, 'PAID');
  const held = await w.payment('SPL-1-2');
  assert.deepEqual([held.status, held.batch_id], ['HELD', id]);
});

test('damaged files are refused as a whole', async () => {
  const good = w.payFile('BAD-1', [{ student: 'D001', cat: 'BOOKS', amount: 100 }, { student: 'D010', cat: 'BOOKS', amount: 100 }]), L = good.split('\r\n');
  const cases: [string, RegExp][] = [
    [[L[0], L[1], L[3], ''].join('\r\n'), /Trailer says 2 records, file has 1/], [good.replace('T|2|200.00', 'T|2|300.00'), /Trailer total 300.00 does not equal/], [L.slice(0, 3).join('\r\n'), /not a trailer/],
    [good.replace('|100.00|', '|-100.00|'), /not a positive amount/], [good.replace('|100.00|', '|1e5|'), /not a positive amount/], [good.replace('BOOKS', 'BEER'), /category BEER/], [good.replace('P|2|', 'P|3|'), /sequence 3 should be 2/], ['hello', /needs a header/],
  ];
  for (const [text, why] of cases) { const r = await w.upload(text); assert.equal(r.accepted, false); assert.match(r.reason, why); }
  assert.equal((await w.db.one(`select count(*) as n from payments where instruction_ref like 'BAD-%'`)).n, 0);
});

test('money, status and audit rules hold even with direct database access', async () => {
  const p = await w.payment('SPL-1-1'), q = (sql: string) => w.db.query(sql);
  await assert.rejects(q(`update payments set amount=999999 where id=${p.id}`), /immutable/);
  await assert.rejects(q(`update payments set status='PENDING' where id=${p.id}`), /cannot go from PAID to PENDING/);
  await assert.rejects(q(`delete from payments where id=${p.id}`), /append-only/);
  await assert.rejects(q('update ledger_entries set amount=1'), /append-only/);
  await assert.rejects(q('delete from audit_log'), /append-only/);
  await assert.rejects(w.db.tx(async (t) => { const { id } = await t.one(`insert into journals (effective_date, posted_at, kind, description, created_by) values (current_date, now(), 'REFUND', 'x', 'x') returning id`); await t.query(`insert into ledger_entries (journal_id, account, funder, amount) values (${id}, 'TRUST_BANK', 'NSFAS', 5)`); }), /Unbalanced/);
  await assert.rejects(q(`insert into fee_rates (item, rate, charged_to, effective_from, set_by) values ('MEAL', 100, 'STUDENT', '2026-01-01', 'x')`), /check constraint/);
});

test('audit chain detects tampering', async () => {
  assert.equal((await w.ok('auditor', 'GET', '/api/audit/verify')).ok, true);
  await w.db.tx(async (q) => { await q.query('alter table audit_log disable trigger user'); await q.query(`update audit_log set actor='Someone else' where id=5`); await q.query('alter table audit_log enable trigger user'); });
  const v = await w.ok('auditor', 'GET', '/api/audit/verify');
  assert.deepEqual([v.ok, v.brokenAt], [false, 5]);
});
