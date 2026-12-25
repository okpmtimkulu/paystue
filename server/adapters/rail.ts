import type { Db, Q } from '../db/index.ts';
import { decrypt } from '../lib/crypto.ts';
import { clock, zaDate } from '../lib/util.ts';

export interface RailPayment { railRef: string; amount: number; branch: string; account: string; accountType: string; name: string; reference: string }
export interface RailBatch { batchNo: string; paymentDate: string; urgent: boolean; payments: RailPayment[] }
export interface RailResult {
  railRef: string; outcome: 'PAID' | 'REJECTED' | 'RETURNED'; code: string; reason: string;
  cause?: 'UNIVERSITY' | 'BENEFICIARY' | 'BANK'; bankRef: string; at: Date;
}
/** Boundary to the sponsoring bank. `submit` must be idempotent per batch number. */
export interface Rail {
  name: string;
  submit(batch: RailBatch): Promise<void>;
  /** Pass new results to `apply`, and only acknowledge them at the source once it has returned, so a crash cannot lose one. */
  poll(db: Db, apply: (results: RailResult[]) => Promise<unknown>): Promise<void>;
  /** ACCEPTED: done now. REFERRED: the bank must answer; operations records the outcome later. */
  recall(railRef: string): Promise<'ACCEPTED' | 'REFERRED'>;
}

/** Records a line on the simulated trust account statement, so reconciliation has an independent second source. */
export async function simulatedStatementLine(q: Q, l: { date?: string; reference: string; description: string; amount: number }) {
  await q.query(
    `insert into bank_statement_lines (line_date, reference, description, amount, source, imported_at) values ($1,$2,$3,$4,'Simulated bank',$5) on conflict do nothing`,
    [l.date ?? zaDate(), l.reference, l.description, l.amount, clock.now()]);
}

/**
 * Test-environment bank. The account's last four digits choose the outcome:
 * 9991 rejected on submission, 9992 paid and then returned (account closed), anything else is paid.
 */
export function simulatedRail(opts: { settleSeconds?: number; returnSeconds?: number } = {}): Rail {
  const settle = opts.settleSeconds ?? 20, ret = opts.returnSeconds ?? 60;
  return {
    name: 'simulator',
    async submit() {},
    async recall() { return 'ACCEPTED'; },
    async poll(db, apply) {
      const now = clock.now(), out: RailResult[] = [];
      const due = await db.all(
        `select p.rail_ref, p.amount, a.account_enc, b.id as batch_id, b.batch_no from payments p join batches b on b.id = p.batch_id join bank_accounts a on a.id = p.bank_account_id
         where p.status = 'SUBMITTED' and p.method = 'EFT' and p.released_at <= $1 order by p.id`, [new Date(now.getTime() - settle * 1000)]);
      const totals = new Map<string, number>(), run = String(Math.floor(now.getTime() / 1000));
      for (const p of due) {
        const ref = `${p.batch_no}-${run}`;
        if (decrypt(p.account_enc).endsWith('9991')) {
          out.push({ railRef: p.rail_ref, outcome: 'REJECTED', code: 'AC01', reason: 'Incorrect account number', cause: 'BENEFICIARY', bankRef: ref, at: now });
        } else {
          out.push({ railRef: p.rail_ref, outcome: 'PAID', code: 'ACSC', reason: 'Settled', bankRef: ref, at: now });
          totals.set(ref, (totals.get(ref) ?? 0) + p.amount);
        }
      }
      await apply(out.splice(0));
      for (const [reference, total] of totals) await simulatedStatementLine(db, { reference, description: 'EFT credit run', amount: -total });
      const back = await db.all(
        `select p.rail_ref, p.amount, a.account_enc from payments p join bank_accounts a on a.id = p.bank_account_id
         where p.status = 'PAID' and p.method = 'EFT' and p.settled_at <= $1 and p.settled_at > $2`,
        [new Date(now.getTime() - ret * 1000), new Date(now.getTime() - 10 * 86400_000)]);
      for (const p of back) {
        if (!decrypt(p.account_enc).endsWith('9992')) continue;
        const reference = `RET-${p.rail_ref}`;
        await simulatedStatementLine(db, { reference, description: 'Unpaid item returned', amount: p.amount });
        out.push({ railRef: p.rail_ref, outcome: 'RETURNED', code: 'AC04', reason: 'Account closed', cause: 'BENEFICIARY', bankRef: reference, at: now });
      }
      await apply(out);
    },
  };
}
