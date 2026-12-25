import { assertProductionSafe, config } from './config.ts';
import { simulatedAvs } from './adapters/avs.ts';
import { iso20022Rail } from './adapters/iso20022.ts';
import { simulatedRail } from './adapters/rail.ts';
import { buildApp } from './app.ts';
import { openDb } from './db/index.ts';
import { simulatedGateway } from './domain/notify.ts';
import { generateKeys } from './h2h/pgp.ts';
import { startJobs, type Services } from './jobs.ts';

assertProductionSafe();
const db = await openDb();
if (config.appEnv !== 'production') await generateKeys(true);
const services: Services = {
  db, rail: config.rail === 'iso20022' ? iso20022Rail() : simulatedRail(),
  // The contracted verification and messaging suppliers plug in here.
  avs: simulatedAvs, gateway: simulatedGateway,
};
if (config.appEnv === 'production' && (services.avs.name === 'simulator' || services.gateway.name === 'simulator')) {
  throw new Error('Refusing to start in production: connect a bank verification provider and a message gateway in server/index.ts');
}
const app = await buildApp(services);
const stopJobs = config.jobs ? startJobs(services) : () => {};
await app.listen({ port: config.port, host: config.host });
console.log(`PayStue (${config.appEnv}, ${db.engine}, bank: ${services.rail.name}) on ${config.publicUrl}`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, async () => { stopJobs(); await app.close(); await db.close(); process.exit(0); });
