/** First sign-in on an empty system: node scripts/create-admin.ts "Name" email [role]. Prints a one-time setup link. */
import { openDb } from '../server/db/index.ts';
import { SYSTEM } from '../server/domain/audit.ts';
import { inviteUser, ROLES, type Role } from '../server/domain/access.ts';

const [name, email, role = 'psp_admin'] = process.argv.slice(2);
if (!name || !/^\S+@\S+\.\S+$/.test(email ?? '') || !(role in ROLES)) { console.error(`Usage: npm run admin -- "Full name" email [${Object.keys(ROLES).join(' | ')}]`); process.exit(2); }
const db = await openDb();
const r = await inviteUser(db, SYSTEM, { name, email, role: role as Role });
console.log(`${ROLES[role as Role].label} created. Setup link, valid for 72 hours, use once:\n${r.setupUrl}${r.countersignNeeded ? '\nAn existing University approver must countersign this account first.' : ''}`);
await db.close();
