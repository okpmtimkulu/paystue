import type { Q } from '../db/index.ts';
import { sha256 } from '../lib/crypto.ts';
import { clock } from '../lib/util.ts';

export interface Actor { id: string | null; name: string; role: string; ip?: string }
export const SYSTEM: Actor = { id: null, name: 'PayStue engine', role: 'system' };

const GENESIS = '0'.repeat(64);
const digest = (r: { id: number; at: string; actor: string; role: string; ip: string | null; action: string; entity: string | null; entity_id: string | null; detail: string; prev: string }) =>
  sha256([r.id, r.at, r.actor, r.role, r.ip ?? '', r.action, r.entity ?? '', r.entity_id ?? '', r.detail, r.prev].join('\u001f'));

/** Append to the hash chain. Call inside a transaction, last, because it serialises writers until commit. */
export async function audit(q: Q, actor: Actor, action: string, entity: string | null, entityId: string | number | null, detail: object = {}) {
  await q.query('select pg_advisory_xact_lock(7001)');
  const last = await q.first<{ id: number; hash: string }>('select id, hash from audit_log order by id desc limit 1');
  const row = {
    id: (last?.id ?? 0) + 1, at: clock.now().toISOString(), actor: actor.name, role: actor.role, ip: actor.ip ?? null,
    action, entity, entity_id: entityId === null ? null : String(entityId), detail: JSON.stringify(detail), prev: last?.hash ?? GENESIS,
  };
  await q.query(
    'insert into audit_log (id, at, actor, role, ip, action, entity, entity_id, detail, prev_hash, hash) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    [row.id, row.at, row.actor, row.role, row.ip, row.action, row.entity, row.entity_id, row.detail, row.prev, digest(row)]);
}

/** Recompute the whole chain. Any edited, removed or reordered row breaks it. */
export async function verifyAudit(q: Q): Promise<{ ok: boolean; records: number; brokenAt: number | null; head: string }> {
  let prev = GENESIS, expect = 1, after = 0;
  for (;;) {
    const rows = await q.all('select * from audit_log where id > $1 order by id limit 5000', [after]);
    if (!rows.length) return { ok: true, records: expect - 1, brokenAt: null, head: prev };
    for (const r of rows) {
      const h = digest({ ...r, at: r.at.toISOString(), prev } as any);
      if (r.id !== expect || r.prev_hash !== prev || r.hash !== h) return { ok: false, records: expect - 1, brokenAt: r.id, head: prev };
      prev = r.hash; expect++; after = r.id;
    }
  }
}
