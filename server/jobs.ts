import type { Db } from './db/index.ts';
import type { AvsProvider } from './adapters/avs.ts';
import type { Rail } from './adapters/rail.ts';
import { recheckBeneficiaries, releaseDue, submitToRail } from './domain/batches.ts';
import { verifyAccounts } from './domain/beneficiaries.ts';
import { sendQueued, type MessageGateway } from './domain/notify.ts';
import { applyResults, completeVoucherOnlyBatches, expireVouchers, matchDeposits } from './domain/settlement.ts';
import { deliver, emitStatusFiles, pollInbox } from './h2h/gateway.ts';
import { keysExist } from './h2h/pgp.ts';
import { clock } from './lib/util.ts';

export interface Services { db: Db; avs: AvsProvider; rail: Rail; gateway: MessageGateway }

/** One pass of the payment engine. Every step is idempotent, so a failed or repeated pass is safe. */
export async function tick(s: Services, only?: Set<string>): Promise<{ step: string; error: unknown }[]> {
  const { db } = s, failures: { step: string; error: unknown }[] = [];
  const step = async (name: string, fn: () => Promise<unknown>) => {
    if (only && !only.has(name)) return;
    try { await fn(); } catch (error) { failures.push({ step: name, error }); }
  };
  await step('heartbeat', () => db.query(`insert into uptime_minutes values (date_trunc('minute', $1::timestamptz)) on conflict do nothing`, [clock.now()]));
  if (keysExist()) await step('inbox', () => pollInbox(db, s.avs));
  await step('verify', async () => recheckBeneficiaries(db, await verifyAccounts(db, s.avs)));
  await step('deposits', () => matchDeposits(db));
  await step('release', () => releaseDue(db));
  await step('submit', () => submitToRail(db, s.rail));
  await step('results', () => s.rail.poll(db, (r) => applyResults(db, r)));
  await step('vouchers', async () => { await completeVoucherOnlyBatches(db); await expireVouchers(db); });
  await step('status-files', () => emitStatusFiles(db));
  await step('deliver', () => deliver(db));
  await step('notify', () => sendQueued(db, s.gateway));
  await step('cleanup', async () => {
    await db.query('delete from sessions where expires_at < $1', [clock.now()]);
    await db.query(`delete from otp_challenges where expires_at < $1::timestamptz - interval '1 day'`, [clock.now()]);
  });
  return failures;
}

/** Run passes on a timer. With several app servers, a database lock lets only one run at a time. */
export function startJobs(s: Services, everyMs = 5000) {
  let busy = false, stopped = false;
  const timer = setInterval(async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const { ok } = await s.db.one(`with l as (insert into settings (key, value) values ('_engineLease', jsonb_build_object('until', extract(epoch from now()) + 120, 'by', $1::text))
        on conflict (key) do update set value = excluded.value where (settings.value ->> 'by') = $1 or (settings.value ->> 'until')::float8 < extract(epoch from now()) returning 1) select count(*) > 0 as ok from l`, [String(process.pid)]);
      if (ok) for (const f of await tick(s)) console.error(`Engine step "${f.step}" failed:`, f.error);
    } catch (e) { console.error('Engine pass failed:', e); } finally { busy = false; }
  }, everyMs);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
