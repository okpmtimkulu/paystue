/** Creates the host-to-host key pair. Give the University paystue.public.asc and place its public key next to it. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../server/config.ts';
import { generateKeys } from '../server/h2h/pgp.ts';

await generateKeys(process.argv.includes('--with-university-test-key'));
console.log(`Keys are in ${config.h2h.keyDir}
  paystue.private.asc    stays here, readable by the service account only
  paystue.public.asc     send to the University`);
if (!existsSync(join(config.h2h.keyDir, 'university.public.asc'))) console.log('Still needed: save the University public key as university.public.asc in the same folder, after confirming its fingerprint by phone.');
