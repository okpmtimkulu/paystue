import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as openpgp from 'openpgp';
import { config } from '../config.ts';

const file = (n: string) => join(config.h2h.keyDir, n);
export const keysExist = () => existsSync(file('paystue.private.asc')) && existsSync(file('university.public.asc'));

/** Creates the PayStue key pair and, outside production, a stand-in University pair for testing the link. */
export async function generateKeys(withUniversityTestKey: boolean) {
  mkdirSync(config.h2h.keyDir, { recursive: true, mode: 0o700 });
  const make = async (who: string, name: string) => {
    if (existsSync(file(`${who}.public.asc`))) return;
    // RSA so that older ITS-side PGP tooling can use the keys.
    const k = await openpgp.generateKey({ type: 'rsa', rsaBits: 3072, userIDs: [{ name }], format: 'armored' });
    writeFileSync(file(`${who}.private.asc`), k.privateKey, { mode: 0o600 });
    writeFileSync(file(`${who}.public.asc`), k.publicKey);
  };
  await make('paystue', 'PayStue host-to-host');
  if (withUniversityTestKey) await make('university', 'University test key');
}

const priv = (who: string) => openpgp.readPrivateKey({ armoredKey: readFileSync(file(`${who}.private.asc`), 'utf8') });
const pub = (who: string) => openpgp.readKey({ armoredKey: readFileSync(file(`${who}.public.asc`), 'utf8') });

/** Binary mode keeps every byte, so the checksum in an acknowledgement matches the sender's own file. */
export async function seal(text: string, from = 'paystue', to = 'university'): Promise<string> {
  return await openpgp.encrypt({ message: await openpgp.createMessage({ binary: new Uint8Array(Buffer.from(text)) }), encryptionKeys: await pub(to), signingKeys: await priv(from) }) as string;
}

/** Decrypt and require a valid signature from the sender. Unsigned or wrongly signed files are refused. */
export async function open(data: Buffer, by = 'paystue', from = 'university'): Promise<string> {
  const message = data.subarray(0, 10).toString() === '-----BEGIN' ? await openpgp.readMessage({ armoredMessage: data.toString('utf8') }) : await openpgp.readMessage({ binaryMessage: data });
  const r = await openpgp.decrypt({ message, decryptionKeys: await priv(by), verificationKeys: await pub(from), expectSigned: true, format: 'binary' });
  await r.signatures[0].verified;
  return Buffer.from(r.data as Uint8Array).toString('utf8');
}
