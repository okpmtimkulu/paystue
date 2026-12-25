import type { Db, Q } from '../db/index.ts';
import { config } from '../config.ts';
import { decrypt, encrypt } from '../lib/crypto.ts';
import { clock } from '../lib/util.ts';

/** `{{secret}}` in the body is replaced only at the moment of sending; secrets are stored encrypted and then wiped. */
export async function notify(q: Q, n: { beneficiaryId?: string | null; to: string | null; channel?: 'SMS' | 'EMAIL'; template: string; body: string; secret?: string; paymentId?: number; chargeable?: boolean }) {
  if (!n.to) return;
  await q.query(
    `insert into notifications (beneficiary_id, channel, recipient, template, body, secret_enc, payment_id, chargeable, created_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [n.beneficiaryId ?? null, n.channel ?? 'SMS', n.to, n.template, n.body, n.secret ? encrypt(n.secret) : null, n.paymentId ?? null, n.chargeable ?? false, clock.now()]);
}

/** Boundary to the SMS/e-mail supplier. Implement `send` for the contracted gateway. */
export interface MessageGateway { name: string; send(channel: string, to: string, body: string): Promise<void> }
export const simulatedGateway: MessageGateway = { name: 'simulator', async send() {} };

export async function sendQueued(db: Db, gateway: MessageGateway, limit = 2000) {
  const rows = await db.all(`select id, channel, recipient, body, secret_enc from notifications where status = 'QUEUED' order by id limit $1`, [limit]);
  const sent: number[] = [], failed: number[] = [];
  for (const r of rows) {
    try {
      await gateway.send(r.channel, r.recipient, r.secret_enc ? r.body.replace('{{secret}}', decrypt(r.secret_enc)) : r.body);
      sent.push(r.id);
    } catch { failed.push(r.id); }
  }
  if (sent.length) await db.query(
    `update notifications set status = 'SENT', sent_at = $2, attempts = attempts + 1, secret_enc = case when $3 then secret_enc end where id = any($1::bigint[])`,
    [sent, clock.now(), config.demo]);
  if (failed.length) await db.query(
    `update notifications set attempts = attempts + 1, status = case when attempts >= 4 then 'FAILED' else 'QUEUED' end where id = any($1::bigint[])`, [failed]);
  return rows.length;
}
