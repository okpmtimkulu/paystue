import type { Db, Q } from '../db/index.ts';
import type { AvsProvider } from '../adapters/avs.ts';
import { accountIndex, decrypt, encrypt, idIndex } from '../lib/crypto.ts';
import { BANKS, bad, checkAccountFormat, clock, conflict, missing, normaliseMsisdn, validSaId } from '../lib/util.ts';
import { audit, type Actor } from './audit.ts';
import { notify } from './notify.ts';

export interface BeneficiaryInput {
  kind: 'STUDENT' | 'PROVIDER' | 'INSTITUTION'; no: string; name: string; idNumber?: string | null; regNo?: string | null;
  cell?: string | null; email?: string | null; active?: boolean; registered?: boolean; accredited?: boolean; accreditedTo?: string | null; capacity?: number | null;
  payout?: 'EFT' | 'CASH_VOUCHER';
}
export interface AccountInput { branch: string; account: string; type?: 'TRANSACTION' | 'SAVINGS'; holder: string }

/** Returns a problem description, or null when the record can be stored. */
export function checkBeneficiary(b: BeneficiaryInput): string | null {
  if (!/^[A-Za-z0-9/-]{3,20}$/.test(b.no)) return 'Beneficiary number must be 3 to 20 letters, digits, "/" or "-"';
  if (!b.name.trim()) return 'Name is required';
  if (b.kind === 'STUDENT') {
    if (!b.idNumber) return 'ID or passport number is required';
    if (/^\d{13}$/.test(b.idNumber) ? !validSaId(b.idNumber) : !/^[A-Z0-9]{6,12}$/.test(b.idNumber)) return 'ID number failed its check digit';
  }
  if (b.cell && !normaliseMsisdn(b.cell)) return 'Cell number is not a South African mobile number';
  return null;
}

export async function saveBeneficiary(q: Q, b: BeneficiaryInput): Promise<string> {
  const problem = checkBeneficiary(b);
  if (problem) throw bad(problem);
  const cell = b.cell ? normaliseMsisdn(b.cell) : null;
  const { id } = await q.one<{ id: string }>(
    `insert into beneficiaries (kind, external_no, name, id_number_enc, id_number_hash, reg_no, cell, email, active, registered, accredited, accredited_to, capacity, payout_method, created_at, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15)
     on conflict (kind, external_no) do update set name = excluded.name,
       id_number_enc = coalesce(excluded.id_number_enc, beneficiaries.id_number_enc), id_number_hash = coalesce(excluded.id_number_hash, beneficiaries.id_number_hash),
       reg_no = coalesce(excluded.reg_no, beneficiaries.reg_no), cell = coalesce(excluded.cell, beneficiaries.cell), email = coalesce(excluded.email, beneficiaries.email),
       active = excluded.active, registered = excluded.registered, accredited = excluded.accredited, accredited_to = excluded.accredited_to, capacity = excluded.capacity,
       payout_method = excluded.payout_method, updated_at = excluded.updated_at
     returning id`,
    [b.kind, b.no, b.name.trim(), b.idNumber ? encrypt(b.idNumber) : null, b.idNumber ? idIndex(b.idNumber) : null, b.regNo ?? null, cell, b.email?.toLowerCase() || null,
      b.active ?? true, b.kind === 'STUDENT' ? b.registered ?? true : null, b.kind === 'PROVIDER' ? b.accredited ?? false : null,
      b.accreditedTo || null, b.capacity ?? null, b.payout ?? 'EFT', clock.now()]);
  return id;
}

/** Store a new account as UNVERIFIED. It cannot receive money until verification makes it current. Null = same as the current one. */
export async function captureAccount(q: Q, actor: Actor, beneficiaryId: string, a: AccountInput, source: 'ITS' | 'CONSOLE' | 'SELF_SERVICE'): Promise<string | null> {
  const account = a.account.replace(/[\s-]/g, '');
  const problem = checkAccountFormat(a.branch, account);
  if (problem) throw bad(problem);
  const hash = accountIndex(a.branch, account);
  const same = await q.first(`select 1 from bank_accounts where beneficiary_id = $1 and account_hash = $2 and (is_current or status = 'UNVERIFIED')`, [beneficiaryId, hash]);
  if (same) return null;
  const { id } = await q.one<{ id: string }>(
    `insert into bank_accounts (beneficiary_id, branch_code, bank_name, account_enc, account_hash, last4, account_type, holder_name, source, captured_by, captured_at, replaced_existing)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, exists(select 1 from bank_accounts where beneficiary_id = $1 and is_current)) returning id`,
    [beneficiaryId, a.branch, BANKS[a.branch].name, encrypt(account), hash, account.slice(-4), a.type ?? 'TRANSACTION', a.holder.trim(), source, actor.name, clock.now()]);
  return id;
}

/** Verify waiting accounts. The network call happens outside any transaction. Returns the beneficiaries whose current account changed. */
export async function verifyAccounts(db: Db, avs: AvsProvider, only?: string[], limit = 5000): Promise<string[]> {
  const rows = await db.all(
    `select a.*, b.id_number_enc, b.reg_no, b.name, b.cell, b.kind from bank_accounts a join beneficiaries b on b.id = a.beneficiary_id
     where a.status = 'UNVERIFIED' and ($1::uuid[] is null or a.id = any($1::uuid[])) order by a.captured_at limit $2`, [only ?? null, limit]);
  const changed: string[] = [];
  for (const a of rows) {
    const requested = clock.now();
    const r = await avs.verify({
      branch: a.branch_code, account: decrypt(a.account_enc), accountType: a.account_type, holderName: a.holder_name,
      idNumber: a.id_number_enc ? decrypt(a.id_number_enc) : null, regNo: a.reg_no,
    }).catch(() => ({ available: false, ref: '' }) as Awaited<ReturnType<AvsProvider['verify']>>);
    const reason = !r.available ? 'Verification service unavailable, will retry'
      : !r.found ? 'Account not found at the bank' : !r.idMatch ? `Account does not belong to this ${a.kind === 'STUDENT' ? 'ID number' : 'registration number'}`
      : !r.open ? 'Account is closed' : !r.acceptsCredits ? 'Account does not accept credits' : !r.nameMatch ? 'Account holder name differs' : null;
    // A name difference alone is recorded but does not fail: initials and maiden names differ legitimately when the ID matches.
    const ok = r.available && r.found && r.idMatch && r.open && r.acceptsCredits;
    await db.tx(async (q) => {
      // Two workers may race for the same row; the second finds it already decided.
      const still = await q.first(`select 1 from bank_accounts where id = $1 and status = 'UNVERIFIED' for update`, [a.id]);
      if (!still) return;
      const outcome = !r.available ? 'UNAVAILABLE' : ok ? 'VERIFIED' : 'FAILED';
      await q.query(
        `insert into account_verifications (bank_account_id, requested_at, completed_at, account_found, id_match, name_match, account_open, accepts_credits, outcome, reason, provider_ref)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [a.id, requested, clock.now(), r.found ?? null, r.idMatch ?? null, r.nameMatch ?? null, r.open ?? null, r.acceptsCredits ?? null, outcome, reason, r.ref]);
      if (outcome === 'VERIFIED') {
        const old = await q.query(`update bank_accounts set is_current = false, status = 'SUPERSEDED' where beneficiary_id = $1 and is_current returning id`, [a.beneficiary_id]);
        await q.query(`update bank_accounts set status = 'VERIFIED', is_current = true, verified_at = $2, replaced_existing = $3 where id = $1`, [a.id, clock.now(), old.rows.length > 0]);
        changed.push(a.beneficiary_id);
        if (old.rows.length) await notify(q, {
          beneficiaryId: a.beneficiary_id, to: a.cell, template: 'BANK_CHANGED',
          body: `PayStue: your payments will now go to ${a.bank_name} account ending ${a.last4}. If you did not ask for this, contact the service desk immediately.`,
        });
      } else if (outcome === 'FAILED') {
        await q.query(`update bank_accounts set status = 'FAILED' where id = $1`, [a.id]);
        await notify(q, {
          beneficiaryId: a.beneficiary_id, to: a.cell, template: 'BANK_FAILED',
          body: `PayStue: we could not verify the account ending ${a.last4}. ${reason}. Please sign in and correct your bank details.`,
        });
      }
    });
  }
  return [...new Set(changed)];
}

export async function changeBankDetails(db: Db, avs: AvsProvider, actor: Actor, beneficiaryId: string, a: AccountInput, source: 'CONSOLE' | 'SELF_SERVICE') {
  const id = await db.tx(async (q) => {
    const b = await q.first('select id, external_no from beneficiaries where id = $1 for update', [beneficiaryId]);
    if (!b) throw missing('Beneficiary');
    const accountId = await captureAccount(q, actor, beneficiaryId, a, source);
    if (!accountId) throw conflict('These bank details are already on record');
    await audit(q, actor, 'bank_account.captured', 'beneficiary', beneficiaryId, { beneficiary: b.external_no, bank: BANKS[a.branch].name, last4: a.account.slice(-4), source });
    return accountId;
  });
  const changed = await verifyAccounts(db, avs, [id]);
  const result = await db.one('select status, last4, bank_name from bank_accounts where id = $1', [id]);
  const v = await db.first('select outcome, reason from account_verifications where bank_account_id = $1 order by id desc limit 1', [id]);
  await db.tx((q) => audit(q, actor, 'bank_account.verified', 'beneficiary', beneficiaryId, { last4: result.last4, outcome: v?.outcome, reason: v?.reason }));
  return { ...result, outcome: v?.outcome, reason: v?.reason, changed: changed.length > 0 };
}
