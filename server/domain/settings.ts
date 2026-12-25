import type { Q } from '../db/index.ts';

export const DEFAULTS = {
  /** University funds must be in the trust account this many days before the payment date (S201). */
  fundingLeadDays: 3,
  /** Batches at or above this value (cents) need two approvers. Urgent batches always do. */
  dualApprovalFrom: 100_000_000,
  /** Days a payment is held for review after a beneficiary changes bank account. */
  bankChangeHoldDays: 7,
  /** Per-payment review limits by category, cents. */
  limits: { MEAL: 250_000, ACCOMMODATION: 600_000, TRANSPORT: 150_000, BOOKS: 650_000, TUITION: 10_000_000 } as Record<string, number>,
  voucherDays: 30,
  /** Contingency upload in the console when the ITS link is down. */
  allowPortalUpload: true,
  /** Pool that pays approved provider charges, so funder money for students is never used for fees. */
  chargesFunder: 'UNIVEN',
  sla: { ackMinutes: 60, payHours: 24, availabilityPct: 99.5, breachNotifyHours: 24, ticket: { HIGH: [2, 8], NORMAL: [8, 24], LOW: [24, 72] } as Record<string, [number, number]> },
  contact: { name: 'Service desk', title: 'Dedicated UNIVEN contact', phone: '', email: '', hours: 'Mon to Fri 07:30 to 17:00' },
};
export type Settings = typeof DEFAULTS;

export async function getSettings(q: Q): Promise<Settings> {
  const out: any = structuredClone(DEFAULTS);
  for (const r of await q.all(`select key, value from settings where key not like '\\_%'`)) out[r.key] = r.value;
  return out;
}
export async function putSetting(q: Q, key: keyof Settings, value: unknown, by: string) {
  await q.query(`insert into settings (key, value, updated_by) values ($1, $2::jsonb, $3)
    on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`, [key, JSON.stringify(value), by]);
}
