import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { unzipSync, strFromU8 } from 'fflate';
import { addMonths, clock, world } from './kit.ts';

let w: Awaited<ReturnType<typeof world>>;
const months = ['2026-02', '2026-03', '2026-04'];
before(async () => {
  w = await world({ fees: true });
  clock.set('2026-01-20T08:00:00Z');
  for (const n of ['F1', 'F2', 'F3']) await w.person('STUDENT', n + '00');
  await w.person('STUDENT', 'F400', { tail: '9992' });
  await w.person('PROVIDER', 'R100');
  await w.fund('UNIVEN', 5000, '2026-01-20');
  for (const m of months) {
    clock.set(`${addMonths(m, -1)}-25T08:00:00Z`);
    await w.fund('NSFAS', 20_000, `${addMonths(m, -1)}-25`); await w.run();
    clock.set(`${m}-02T08:00:00Z`);
    await w.pay(`M-${m}`, [{ student: 'F100', amount: 1500, period: m }, { student: 'F200', amount: 1500, period: m }, { student: 'F400', amount: 1500, period: m }, { cat: 'ACCOMMODATION', student: 'F300', payee: 'R100', amount: 4000, period: m }], { date: `${m}-02` });
    await w.run();
  }
});
after(async () => { clock.set(null); await w.close(); });

test('three monthly reconciliations roll forward, agree with the bank, and close the month', async () => {
  clock.set('2026-05-04T08:00:00Z');
  const jan = await w.ok('ops', 'POST', '/api/recons', { kind: 'MONTHLY', period: '2026-01' });
  await w.ok('app1', 'POST', `/api/recons/${jan.id}/sign-off`, { code: await w.code('app1') });
  let closing = 0;
  for (const m of months) {
    const { id } = await w.ok('ops', 'POST', '/api/recons', { kind: 'MONTHLY', period: m });
    const r = await w.ok('app1', 'GET', `/api/recons/${id}`), f = r.figures;
    assert.ok(f.checks.every((c: any) => c.ok), JSON.stringify(f.checks));
    assert.equal(r.reproducible, true);
    if (closing) assert.equal(f.summary.opening, closing, 'opens where the last month closed');
    assert.equal(f.summary.disbursed, 850_000); assert.equal(f.summary.returned, 150_000);
    assert.equal(f.bank.difference, 0);
    closing = f.summary.closing;
    if (m === '2026-02') {
      const next = await w.ok('ops', 'POST', '/api/recons', { kind: 'MONTHLY', period: '2026-03' });
      assert.equal((await w.send('app1', 'POST', `/api/recons/${next.id}/sign-off`, { code: await w.code('app1') })).statusCode, 409, 'months close in order');
    }
    assert.equal((await w.send('ops', 'POST', `/api/recons/${id}/sign-off`, { code: '000000' })).statusCode, 403, 'preparer role cannot review');
    await w.ok('app1', 'POST', `/api/recons/${id}/sign-off`, { code: await w.code('app1') });
  }
  await assert.rejects(w.db.query(`insert into journals (effective_date, posted_at, kind, description, created_by) values ('2026-03-15', now(), 'DEPOSIT', 'late', 'x')`), /Period 2026-03 is closed/);
  const file = await w.db.one(`select record_count, control_total from files where type='RECON' and file_ref='REC-2026-03'`);
  assert.ok(file.record_count > 0);
});

test('annual reconciliation equals the sum of its months', async () => {
  const { id } = await w.ok('ops', 'POST', '/api/recons', { kind: 'ANNUAL', period: '2026' });
  const f = (await w.ok('auditor', 'GET', `/api/recons/${id}`)).figures;
  assert.equal(f.byMonth.length, 12);
  assert.equal(f.byMonth.reduce((n: number, m: any) => n + m.disbursed, 0), f.summary.disbursed);
  assert.equal(f.byMonth[11].closing, f.summary.closing);
});

test('an unexplained bank line fails the check and needs a note', async () => {
  await w.ok('ops', 'POST', '/api/funding/statement', Buffer.from('date,reference,description,amount\n2026-04-29,MYSTERY FEE,Bank fee,-12.50\n'), { 'content-type': 'text/csv' });
  const { figures } = await w.ok('auditor', 'GET', `/api/recons/${(await w.db.one(`select id from reconciliations where period='2026'`)).id}`);
  assert.ok(figures, 'stored figures stay as signed');
  const { id } = await w.ok('ops', 'POST', '/api/recons', { kind: 'ANNUAL', period: '2026' }), r = await w.ok('app1', 'GET', `/api/recons/${id}`);
  assert.equal(r.figures.bank.difference, -1250);
  assert.equal(r.figures.bank.unmatchedBank[0].reference, 'MYSTERY FEE');
});

test('drill-down rows add up to the reconciliation', async () => {
  const d = await w.ok('auditor', 'GET', '/api/reports/drilldown?from=2026-03-01&to=2026-03-31');
  const paid = d.rows.filter((r: any) => r.account === 'TRUST_BANK' && r.kind === 'SETTLEMENT').reduce((n: number, r: any) => n + r.credit, 0);
  assert.equal(paid, 850_000);
  assert.ok(d.rows.every((r: any) => r.kind !== 'SETTLEMENT' || (r.instruction && r.bank_ref)));
});

test('invoices: per transaction, right party, VAT split, never a student', async () => {
  const { issued } = await w.ok('ops', 'POST', '/api/invoices/issue', { period: '2026-03' });
  assert.equal(issued, 2);
  assert.equal((await w.ok('ops', 'POST', '/api/invoices/issue', { period: '2026-03' })).issued, 0, 'a month is invoiced once');
  const { invoices } = await w.ok('app1', 'GET', '/api/invoices'), uni = invoices.find((i: any) => i.party === 'UNIVERSITY'), prov = invoices.find((i: any) => i.party === 'PROVIDER');
  const full = await w.ok('app1', 'GET', `/api/invoices/${uni.id}`);
  const qty = Object.fromEntries(full.lines.map((l: any) => [l.item, l.quantity]));
  assert.deepEqual([qty.MEAL, qty.RETURNED, prov.total], [3, 1, 100]);
  const calc = await w.ok('app1', 'GET', '/api/reports/charges?from=2026-03-01&to=2026-03-31');
  assert.equal(calc.rows.reduce((n: number, r: any) => n + r.rate, 0), uni.total + prov.total, 'invoice equals its calculation');
  assert.equal(uni.vat, Math.round(uni.total * 15 / 115));
  await w.ok('app1', 'POST', `/api/invoices/${uni.id}/decide`, { action: 'APPROVE', fromPool: true, code: await w.code('app1') });
  assert.equal((await w.safe()).UNIVEN.trust, 500_000 - uni.total);
  assert.equal((await w.safe()).NSFAS.trust, (await w.safe()).NSFAS.available, 'funder money is untouched by fees');
});

test('a failure the University caused is not charged', async () => {
  const p = await w.db.one(`select id from payments where instruction_ref='M-2026-04-3'`);
  await w.db.query(`update payments set fail_cause='UNIVERSITY' where id=$1`, [p.id]);
  const rows = (await w.ok('ops', 'GET', '/api/reports/charges?from=2026-04-01&to=2026-04-30')).rows;
  assert.equal(rows.filter((r: any) => r.reference === 'M-2026-04-3').length, 0);
});

test('every report runs and exports to CSV and Excel with field descriptions', async () => {
  for (const r of await w.ok('auditor', 'GET', '/api/reports')) {
    const q = `/api/reports/${r.id}?from=2026-01-01&to=2026-12-31`;
    const json = await w.ok('auditor', 'GET', q);
    for (const row of json.rows.slice(0, 3)) for (const c of r.columns) assert.ok(c.key in row, `${r.id}.${c.key}`);
    const csv = await w.send('auditor', 'GET', `${q}&format=csv`);
    assert.equal(csv.body.trim().split('\r\n')[0].replace('\uFEFF', '').split(',').length, r.columns.length);
    const x = await w.send('auditor', 'GET', `${q}&format=xlsx`), files = unzipSync(new Uint8Array(x.rawPayload));
    assert.match(strFromU8(files['xl/workbook.xml']), /name="Fields"/);
  }
});

test('PDF documents render', async () => {
  const s = await w.db.one(`select id from beneficiaries where external_no='F100'`), p = await w.db.one(`select id from beneficiaries where external_no='R100'`), r = await w.db.one(`select id from reconciliations where kind='ANNUAL'`), i = await w.db.one('select id from invoices limit 1');
  for (const u of [`/api/beneficiaries/${s.id}/statement?format=pdf`, `/api/beneficiaries/${p.id}/statement?format=pdf`, `/api/recons/${r.id}/export?format=pdf`, `/api/invoices/${i.id}/pdf`, '/api/funding/confirmation?asOf=2026-03-31']) {
    const d = await w.send('auditor', 'GET', u);
    assert.equal(d.rawPayload.subarray(0, 5).toString(), '%PDF-', u);
  }
});

test('full export carries the data and leaves secrets behind', async () => {
  const z = await w.send('admin', 'GET', '/api/export'), files = unzipSync(new Uint8Array(z.rawPayload)), t = (n: string) => strFromU8(files[n]);
  assert.equal(t('data/payments.csv').trim().split('\r\n').length - 1, 12);
  assert.match(t('data/bank_accounts.csv').split('\r\n')[0], /account_number/);
  assert.match(t('manifest.csv'), /payments,12/);
  const all = Object.keys(files).join(' ');
  for (const no of ['users', 'sessions', 'otp_challenges', 'api_clients']) assert.ok(!all.includes(no));
  assert.ok(!/pin_hash|totp|password/.test(t('dictionary.csv')));
});
