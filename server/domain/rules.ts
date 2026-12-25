import type { Q } from '../db/index.ts';
import { clock } from '../lib/util.ts';
import { getSettings } from './settings.ts';

/** The control catalogue. BLOCK must be fixed at source; REVIEW may be released with a reason by someone who does not approve the batch. */
export const RULES = {
  DUPLICATE_PAYMENT: { severity: 'REVIEW', title: 'Possible duplicate payment', why: 'The student already has a live payment for the same category and period.' },
  DUPLICATE_PERSON: { severity: 'REVIEW', title: 'Same person, different student number', why: 'Another student record with the same ID number is paid for the same category and period.' },
  SHARED_ACCOUNT: { severity: 'REVIEW', title: 'Bank account shared', why: 'Two or more beneficiaries use the same bank account.' },
  RECENT_BANK_CHANGE: { severity: 'REVIEW', title: 'Bank details changed recently', why: 'The account was replaced inside the hold period, a common sign of account takeover.' },
  OVER_LIMIT: { severity: 'REVIEW', title: 'Above category limit', why: 'The amount is higher than the review limit for this category.' },
  OVER_CAPACITY: { severity: 'REVIEW', title: 'Provider over capacity', why: 'More students are being paid for at this provider than its accredited beds.' },
  PERIOD_MISMATCH: { severity: 'REVIEW', title: 'Unusual period', why: 'The period is more than three months from the payment date.' },
  NO_VERIFIED_ACCOUNT: { severity: 'BLOCK', title: 'No verified bank account', why: 'Money only goes to accounts that passed bank verification.' },
  ACCOUNT_MISMATCH: { severity: 'BLOCK', title: 'Account differs from verified account', why: 'The instruction names a different account from the verified one.' },
  NOT_REGISTERED: { severity: 'BLOCK', title: 'Student not registered or inactive', why: 'Allowances are for registered students.' },
  NOT_ACCREDITED: { severity: 'BLOCK', title: 'Provider not accredited', why: 'Accommodation is only paid to providers with current accreditation.' },
  WRONG_RECIPIENT: { severity: 'BLOCK', title: 'Wrong recipient', why: "The payee does not match the funder's rule for this category." },
  WATCHLIST: { severity: 'BLOCK', title: 'Sanctions watchlist match', why: 'The ID number is on a screening list (FICA targeted financial sanctions).' },
  ACCOUNT_CHANGED: { severity: 'REVIEW', title: 'Account changed after approval', why: 'The verified account is not the one the approvers saw.' },
} as const;
export type Rule = keyof typeof RULES;

const FINDINGS = `
with p as (
  select p.*, b.payment_date, b.status as batch_status, s.active as s_active, s.registered as s_registered, s.id_number_hash,
         y.kind as payee_kind, y.active as y_active, y.accredited, y.accredited_to, y.capacity, y.name as payee_name,
         a.id as current_account, a.account_hash, a.last4, a.verified_at, a.replaced_existing, f.accommodation_recipient
  from payments p join batches b on b.id = p.batch_id join beneficiaries s on s.id = p.student_id join beneficiaries y on y.id = p.payee_id
  join funders f on f.code = p.funder left join bank_accounts a on a.beneficiary_id = p.payee_id and a.is_current
  where p.batch_id = $1 and p.status in ('HELD','PENDING')
), live as not materialized ( -- looked up by index: a peak file must not compare every payment with every other
  select id, instruction_ref, student_id, payee_id, category, period, status, duplicate_cleared from payments where status in ('HELD','PENDING','SUBMITTED','PAID')
)
select distinct on (p.id) p.id, 'DUPLICATE_PAYMENT' as rule, 'Matches ' || o.instruction_ref || ' (' || lower(o.status) || ')' as detail, o.id as related
  from p join live o on o.student_id = p.student_id and o.category = p.category and o.period = p.period and o.id <> p.id and not o.duplicate_cleared
    and (o.id < p.id or o.status in ('PENDING','SUBMITTED','PAID'))
union all
select distinct on (p.id) p.id, 'DUPLICATE_PERSON', 'ID number also belongs to student ' || t.external_no || ', instruction ' || o.instruction_ref, o.id
  from p join beneficiaries t on t.id_number_hash = p.id_number_hash and t.id <> p.student_id and t.kind = 'STUDENT'
    join live o on o.student_id = t.id and o.category = p.category and o.period = p.period and not o.duplicate_cleared and (o.id < p.id or o.status in ('PENDING','SUBMITTED','PAID'))
union all
select p.id, 'SHARED_ACCOUNT', 'Account ending ' || p.last4 || ' is also used by ' || string_agg(x.external_no, ', ' order by x.external_no), null
  from p join bank_accounts o on o.account_hash = p.account_hash and o.is_current and o.beneficiary_id <> p.payee_id join beneficiaries x on x.id = o.beneficiary_id
  where p.method = 'EFT' group by p.id, p.last4
union all
select p.id, 'RECENT_BANK_CHANGE', 'Account ending ' || p.last4 || ' replaced the previous one on ' || to_char(p.verified_at, 'YYYY-MM-DD'), null
  from p where p.method = 'EFT' and p.replaced_existing and p.verified_at > $2::timestamptz - make_interval(days => $3::int)
union all
select p.id, 'OVER_LIMIT', 'Limit for ' || lower(p.category) || ' is R ' || to_char((($4::jsonb ->> p.category)::bigint) / 100.0, 'FM999999999990.00'), null
  from p where p.amount > ($4::jsonb ->> p.category)::bigint
union all
select c.id, 'OVER_CAPACITY', 'Student ' || c.n || ' of ' || c.capacity || ' accredited beds at ' || c.payee_name, null from (
  select p.id, p.capacity, p.payee_name, (select count(distinct o.student_id) from live o where o.payee_id = p.payee_id and o.period = p.period and o.category = 'ACCOMMODATION' and o.id <= p.id) as n
  from p where p.category = 'ACCOMMODATION' and p.payee_kind = 'PROVIDER' and p.capacity is not null) c where c.n > c.capacity
union all
select p.id, 'PERIOD_MISMATCH', 'Period ' || p.period || ', payment date ' || p.payment_date, null
  from p where abs((extract(year from p.payment_date) * 12 + extract(month from p.payment_date)) - (left(p.period, 4)::int * 12 + right(p.period, 2)::int)) > 3
union all
select p.id, 'NO_VERIFIED_ACCOUNT', p.payee_name || ' has no verified bank account', null from p where p.method = 'EFT' and p.current_account is null
union all
select p.id, 'ACCOUNT_MISMATCH', 'Verified account ends ' || p.last4, null from p where p.method = 'EFT' and p.supplied_account_hash is not null and p.supplied_account_hash <> p.account_hash
union all
select p.id, 'NOT_REGISTERED', case when p.s_active then 'Student is not registered' else 'Student record is inactive' end, null from p where not p.s_active or p.s_registered is false
union all
select p.id, 'NOT_ACCREDITED', p.payee_name || case when p.accredited and p.y_active then ': accreditation ended ' || p.accredited_to else ' is not accredited' end, null
  from p where p.payee_kind = 'PROVIDER' and (not p.accredited or not p.y_active or p.accredited_to < p.payment_date)
union all
select p.id, 'WRONG_RECIPIENT', 'Payee type ' || lower(p.payee_kind) || ' is not allowed for ' || lower(p.category) || ' under ' || p.funder, null from p
  where not case p.category when 'ACCOMMODATION' then p.payee_kind = p.accommodation_recipient and (p.payee_kind = 'PROVIDER' or p.payee_id = p.student_id)
                            when 'TUITION' then p.payee_kind = 'INSTITUTION' else p.payee_id = p.student_id end
union all
select p.id, 'WATCHLIST', 'Listed as ' || w.name || ' (' || w.source || ')', null from p join watchlist w on w.id_number_hash = p.id_number_hash
union all
select p.id, 'ACCOUNT_CHANGED', 'Now ends ' || p.last4, null from p where p.batch_status = 'APPROVED' and p.method = 'EFT' and p.current_account is not null and p.bank_account_id is distinct from p.current_account
`;

/**
 * Evaluate every rule for the unreleased payments of a batch, open or close exceptions to match,
 * and set each payment to HELD or PENDING. Safe to run any number of times.
 */
export async function validateBatch(q: Q, batchId: string): Promise<{ checked: number; held: number }> {
  await q.query('select pg_advisory_xact_lock(7002)'); // one validation at a time, so two batches cannot miss each other's duplicates
  const s = await getSettings(q), now = clock.now();
  const severity = JSON.stringify(Object.fromEntries(Object.entries(RULES).map(([k, v]) => [k, v.severity])));
  // The rows of a big file were added in this same transaction, so the planner has no statistics for them yet.
  if ((await q.one('select count(*) as n from payments where batch_id = $1', [batchId])).n > 500) await q.query('analyze payments');
  await q.query('create temp table if not exists findings (payment_id bigint, rule text, detail text, related bigint) on commit drop');
  await q.query('delete from findings');
  await q.query(`insert into findings ${FINDINGS}`, [batchId, now, s.bankChangeHoldDays, JSON.stringify(s.limits)]);
  // A finding someone already released with a reason stays released.
  await q.query(`delete from findings f using exceptions e where e.payment_id = f.payment_id and e.rule = f.rule and e.status = 'RELEASED'`);
  await q.query(
    `update exceptions e set status = 'FIXED', resolved_by = 'PayStue engine', resolved_at = $2, note = 'Condition no longer applies'
     from payments p where p.id = e.payment_id and p.batch_id = $1 and p.status in ('HELD','PENDING') and e.status = 'OPEN'
       and not exists (select 1 from findings f where f.payment_id = e.payment_id and f.rule = e.rule)`, [batchId, now]);
  await q.query(
    `insert into exceptions (payment_id, rule, severity, detail, related_payment_id, raised_at)
     select payment_id, rule, $1::jsonb ->> rule, detail, related, $2 from findings on conflict (payment_id, rule) where status = 'OPEN' do nothing`, [severity, now]);
  await q.query(
    `update payments p set status = 'HELD', status_reason = f.rules, status_by = 'PayStue engine', status_at = $2
     from (select payment_id, string_agg(rule, ', ' order by rule) as rules from findings group by 1) f where p.id = f.payment_id and p.batch_id = $1 and p.status = 'PENDING'`, [batchId, now]);
  // Keep the reason on held payments current without creating a status event.
  await q.query(
    `update payments p set status_reason = f.rules from (select payment_id, string_agg(rule, ', ' order by rule) as rules from findings group by 1) f
     where p.id = f.payment_id and p.status = 'HELD' and p.status_reason is distinct from f.rules`);
  await q.query(
    `update payments p set status = 'PENDING', status_reason = 'Passed all checks', status_by = 'PayStue engine', status_at = $2,
       bank_account_id = case when p.method = 'EFT' then (select id from bank_accounts a where a.beneficiary_id = p.payee_id and a.is_current) end
     where p.batch_id = $1 and p.status = 'HELD' and not exists (select 1 from findings f where f.payment_id = p.id)`, [batchId, now]);
  // Payments that stayed PENDING while the batch is still open follow the current verified account.
  await q.query(
    `update payments p set bank_account_id = a.id from bank_accounts a, batches b
     where b.id = p.batch_id and b.status = 'IN_REVIEW' and p.batch_id = $1 and p.status = 'PENDING' and p.method = 'EFT' and a.beneficiary_id = p.payee_id and a.is_current and p.bank_account_id is distinct from a.id`, [batchId]);
  const r = await q.one(`select count(*) as checked, count(*) filter (where status = 'HELD') as held from payments where batch_id = $1 and status in ('HELD','PENDING')`, [batchId]);
  return r as { checked: number; held: number };
}
