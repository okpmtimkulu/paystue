import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { machineClient, parse } from '../app.ts';
import { redeemVoucher } from '../domain/settlement.ts';
import { deliver, fileText, receiveFile } from '../h2h/gateway.ts';
import { seal } from '../h2h/pgp.ts';
import type { Services } from '../jobs.ts';
import { AppError, clock, missing } from '../lib/util.ts';

/** Machine-to-machine links. Files are PGP encrypted and signed on top of TLS, an API key and an address allow-list. */
export default function (app: FastifyInstance, s: Services) {
  const { db } = s;
  app.post('/h2h/v1/files', async (r, reply) => {
    const c = await machineClient(s, r, 'ITS');
    if (!Buffer.isBuffer(r.body)) throw new AppError(415, 'TYPE', 'Send the encrypted file as application/pgp-encrypted');
    const name = String(r.headers['x-file-name'] ?? 'its-file.pgp').replace(/[^\w.-]/g, '_').slice(0, 120);
    const out = await receiveFile(db, s.avs, r.body, { channel: 'API', fileName: name, actor: { id: null, name: `ITS (${c.id})`, role: 'machine', ip: r.ip } });
    await deliver(db);
    return reply.code(out.accepted ? 202 : 422).send(out);
  });
  app.get('/h2h/v1/files', async (r) => {
    await machineClient(s, r, 'ITS');
    const f = parse(z.object({ type: z.enum(['ACK', 'STATUS', 'RECON', 'AVSRES']).optional(), all: z.enum(['1']).optional() }), r.query);
    return db.all(`select id, type, file_ref, file_name, sha256, record_count, received_at as created_at, status from files where direction = 'OUT' and ($1::text is null or type = $1) and ($2::text is not null or status = 'AVAILABLE') order by received_at limit 500`, [f.type ?? null, f.all ?? null]);
  });
  app.get('/h2h/v1/files/:id', async (r, reply) => {
    await machineClient(s, r, 'ITS');
    const { id } = parse(z.object({ id: z.uuid() }), r.params);
    const isOut = await db.first(`select 1 from files where id = $1 and direction = 'OUT'`, [id]), f = isOut && (await fileText(db, id));
    if (!f) throw missing('File');
    const body = await seal(f.text);
    await db.query(`update files set status = 'COLLECTED', collected_at = $2 where id = $1`, [id, clock.now()]);
    return reply.type('application/pgp-encrypted').header('content-disposition', `attachment; filename="${f.name}"`).send(body);
  });
  app.post('/partner/v1/vouchers/redeem', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (r) => {
    await machineClient(s, r, 'CASH_PARTNER');
    return redeemVoucher(db, parse(z.object({ voucherNo: z.string().max(30), pin: z.string().max(10), outlet: z.string().min(2).max(80) }), r.body));
  });
}
