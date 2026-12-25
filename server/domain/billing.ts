import type { Db, Q } from '../db/index.ts';
import { simulatedStatementLine } from '../adapters/rail.ts';
import { config } from '../config.ts';
import { bad, clock, conflict, missing, periodRange, rand, zaDate } from '../lib/util.ts';
import { audit, type Actor } from './audit.ts';
import { post, spendable } from './ledger.ts';
import { getSettings } from './settings.ts';

/** Fee items follow pricing schedule C2.2. Rates are fixed cents per transaction, VAT included. */
export const FEE_ITEMS: Record<string, { label: string; schedule: string }> = {
  MEAL: { label: 'Meal allowance payment', schedule: 'C2.2(a) 1' },
  ACCOMMODATION: { label: 'Accommodation payment', schedule: 'C2.2(a) 2' },
  TRANSPORT: { label: 'Transport allowance payment', schedule: 'C2.2(a) 3' },
  BOOKS: { label: 'Books allowance payment', schedule: 'C2.2(a) 4' },
  TUITION: { label: 'Tuition fee payment', schedule: 'C2.2(a) 5' },
  URGENT: { label: 'Urgent disbursement', schedule: 'C2.2(a) 6' },
  AUDIT_SUPPORT: { label: 'Extended reconciliation or audit support', schedule: 'C2.2(a) 7' },
  NOTIFICATION: { label: 'SMS or e-mail notification', schedule: 'C2.2(a) 8' },
  VERIFICATION: { label: 'Bank account verification', schedule: 'C2.2(b) 1' },
  RETURNED: { label: 'Payment returned by receiving bank', schedule: 'C2.2(c) 1' },
  REVERSED_BEFORE: { label: 'Reversal before settlement', schedule: 'C2.2(c) 2' },
  REVERSED_AFTER: { label: 'Reversal after settlement', schedule: 'C2.2(c) 3' },
  CASH_ALTERNATIVE: { label: 'Cash voucher for students without a bank account', schedule: 'C2.2(e) 1' },
};

/**
 * Every chargeable event in a period with the rate in force that day. The invoice is a plain sum of these rows,
 * so each line can be re-performed. Nothing the University caused is charged as a failure (C2.1 item 8).
 */
export const CHARGE_ROWS = `
with ev as (
  select case when p.urgent then 'URGENT' when p.method = 'CASH_VOUCHER' then 'CASH_ALTERNATIVE' else p.category end as item, e.at, p.instruction_ref as reference,
         p.payee_id, p.category = 'ACCOMMODATION' and not p.urgent as provider_side
    from payment_events e join payments p on p.id = e.payment_id
    where e.to_status = 'PAID' and e.at >= $1::date and e.at < $2::date + 1 and not (p.status in ('FAILED','REFUNDED') and p.fail_cause = 'UNIVERSITY')
  union all
  select 'RETURNED', e.at, p.instruction_ref, p.payee_id, false from payment_events e join payments p on p.id = e.payment_id
    where e.to_status = 'FAILED' and p.method = 'EFT' and p.fail_cause is distinct from 'UNIVERSITY' and e.at >= $1::date and e.at < $2::date + 1
  union all
  select case e.from_status when 'PAID' then 'REVERSED_AFTER' else 'REVERSED_BEFORE' end, e.at, p.instruction_ref, p.payee_id, false
    from payment_events e join payments p on p.id = e.payment_id where e.to_status = 'REVERSED' and e.at >= $1::date and e.at < $2::date + 1
  union all
  select 'VERIFICATION', v.completed_at, b.external_no || ' account ending ' || a.last4, null, false
    from account_verifications v join bank_accounts a on a.id = v.bank_account_id join beneficiaries b on b.id = a.beneficiary_id
    where v.outcome <> 'UNAVAILABLE' and v.completed_at >= $1::date and v.completed_at < $2::date + 1
  union all
  select 'NOTIFICATION', n.sent_at, 'Message ' || n.id, null, false from notifications n where n.chargeable and n.status = 'SENT' and n.sent_at >= $1::date and n.sent_at < $2::date + 1
  union all
  select s.item, s.created_at, s.description, null, false from support_charges s, generate_series(1, s.quantity) where s.period = to_char($1::date, 'YYYY-MM')
)
select ev.item, ev.at, ev.reference, r.rate, r.charged_to, case when r.charged_to = 'PROVIDER' and ev.provider_side then ev.payee_id end as provider_id
from ev join lateral (select rate, charged_to from fee_rates f where f.item = ev.item and f.effective_from <= ev.at::date order by f.effective_from desc limit 1) r on true`;

export const vatPortion = (inclusive: number) => Math.round((inclusive * 15) / 115);

export async function issueInvoices(db: Db, actor: Actor, period: string) {
  if (zaDate() <= periodRange(period).to) throw conflict('The month has not ended yet');
  return db.tx(async (q) => {
    const { from, to } = periodRange(period);
    const rows = await q.all(`select item, rate, provider_id, count(*) as quantity, sum(rate)::bigint as amount from (${CHARGE_ROWS}) c group by 1, 2, 3 order by 1`, [from, to]);
    const parties = [...new Set(rows.map((r) => r.provider_id as string | null))];
    let issued = 0;
    for (const provider of parties) {
      const lines = rows.filter((r) => r.provider_id === provider), total = lines.reduce((n, l) => n + l.amount, 0);
      const exists = await q.first(`select 1 from invoices where period = $1 and party = $2 and provider_id is not distinct from $3::uuid`, [period, provider ? 'PROVIDER' : 'UNIVERSITY', provider]);
      if (exists || !total) continue;
      const { n } = await q.one(`select nextval('invoice_seq') as n`);
      const { id } = await q.one(`insert into invoices (invoice_no, period, party, provider_id, total, vat, status, issued_at, issued_by) values ($1,$2,$3,$4,$5,$6,'ISSUED',$7,$8) returning id`,
        [`INV-${period.replace('-', '')}-${String(n).padStart(4, '0')}`, period, provider ? 'PROVIDER' : 'UNIVERSITY', provider, total, vatPortion(total), clock.now(), actor.name]);
      for (const l of lines) await q.query('insert into invoice_lines (invoice_id, item, description, quantity, rate, amount) values ($1,$2,$3,$4,$5,$6)', [id, l.item, FEE_ITEMS[l.item].label, l.quantity, l.rate, l.amount]);
      issued++;
    }
    await audit(q, actor, 'invoice.issued', 'period', period, { invoices: issued });
    return issued;
  });
}

/** University approval. With `fromPool` the approved charge is taken from the University's own pool and shows on the reconciliation. */
export async function decideInvoice(db: Db, actor: Actor, id: string, action: 'APPROVE' | 'DISPUTE' | 'MARK_PAID', opts: { fromPool?: boolean; note?: string } = {}) {
  await db.tx(async (q) => {
    const inv = await q.first('select * from invoices where id = $1 for update', [id]);
    if (!inv) throw missing('Invoice');
    if (action === 'DISPUTE') {
      if (inv.status !== 'ISSUED') throw conflict('Only an issued invoice can be disputed');
      if ((opts.note ?? '').trim().length < 10) throw bad('Say what is wrong in at least 10 characters');
      await q.query(`update invoices set status = 'DISPUTED', note = $2 where id = $1`, [id, opts.note]);
    } else if (action === 'MARK_PAID') {
      if (!['APPROVED', 'ISSUED'].includes(inv.status) || (inv.party === 'UNIVERSITY' && inv.status !== 'APPROVED')) throw conflict('This invoice cannot be marked paid yet');
      await q.query(`update invoices set status = 'SETTLED' where id = $1`, [id]);
    } else {
      if (inv.party !== 'UNIVERSITY') throw conflict('Provider invoices are not approved by the University');
      if (!['ISSUED', 'DISPUTED'].includes(inv.status)) throw conflict('This invoice was already approved');
      await q.query(`update invoices set status = $2, approved_by = $3, approved_at = $4 where id = $1`, [id, opts.fromPool ? 'SETTLED' : 'APPROVED', actor.name, clock.now()]);
      if (opts.fromPool) await takeCharge(q, actor, inv);
    }
    await audit(q, actor, `invoice.${action.toLowerCase()}`, 'invoice', id, { invoiceNo: inv.invoice_no, total: inv.total, ...opts });
  });
}

async function takeCharge(q: Q, actor: Actor, inv: any) {
  const { chargesFunder } = await getSettings(q);
  const { available } = await spendable(q, chargesFunder, zaDate(), 0);
  if (available < inv.total) throw conflict(`The ${chargesFunder} pool holds ${rand(available)}, less than this invoice. Approve it for separate payment instead.`);
  await post(q, { kind: 'CHARGES', description: `Approved charges ${inv.invoice_no}`, bankRef: inv.invoice_no, refType: 'invoice', refId: inv.id, by: actor.name },
    [{ account: 'UNIVERSITY_FUNDS', funder: chargesFunder, amount: inv.total }, { account: 'TRUST_BANK', funder: chargesFunder, amount: -inv.total }]);
  if (config.rail === 'simulator') await simulatedStatementLine(q, { reference: inv.invoice_no, description: 'Approved service charges', amount: -inv.total });
}
