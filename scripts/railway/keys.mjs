#!/usr/bin/env node
/**
 * Materialises the throwaway devnet keys of one Railway service (docs/DEPLOY_RAILWAY.md §Keys).
 *
 *   node scripts/railway/keys.mjs <dir> <role> [<role> …]
 *
 * For each role it reads the variable AIRBAG_KEY_<ROLE> (upper case, "-" → "_": prover →
 * AIRBAG_KEY_PROVER, print-BTC → AIRBAG_KEY_PRINT_BTC). The value is the content of
 * keys/devnet/<role>.json (the Solana CLI JSON array of 64 numbers) or the same 64 bytes in
 * base58. It checks that the public half matches the secret half and, when the deployment
 * manifest (AIRBAG_DEPLOYMENT) names the role, that the key is the manifest's (roles.<role>,
 * printAccounts.<ASSET>), then writes <dir>/<role>.json (mode 0600) in the Solana CLI format
 * the keepers and the CLI load. A role whose variable is unset is skipped (the service then
 * refuses or runs keyless, as it would locally).
 *
 * It never prints, logs or echoes a key's content, not even in an error: only role names,
 * public keys and file paths.
 */
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROLES = ['prover', 'factory', 'keeper', 'admin', 'pusher', 'print-BTC', 'print-SOL', 'print-ETH'];
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

const say = (msg) => process.stdout.write(`[keys] ${msg}\n`);
const fail = (msg) => {
  process.stderr.write(`[keys] ${msg}\n`);
  process.exit(5);
};

function b58encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = '1' + s;
  }
  return s;
}

/** Decodes base58 or returns null (no detail: the input is secret). */
function b58decode(s) {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  const out = [];
  while (n > 0n) {
    out.unshift(Number(n % 256n));
    n /= 256n;
  }
  for (const c of s) {
    if (c !== '1') break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

/** The 64 keypair bytes from a variable's value, or null. Errors never carry the input. */
function parseKey(raw) {
  const t = raw.trim();
  let bytes = null;
  if (t.startsWith('[')) {
    let arr;
    try {
      arr = JSON.parse(t);
    } catch {
      return null; // JSON.parse messages quote the input: never surface them
    }
    if (!Array.isArray(arr) || !arr.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)) return null;
    bytes = Uint8Array.from(arr);
  } else {
    bytes = b58decode(t);
  }
  return bytes && bytes.length === 64 ? bytes : null;
}

function publicKeyOf(seed) {
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(seed)]), format: 'der', type: 'pkcs8' });
  const spki = createPublicKey(priv).export({ format: 'der', type: 'spki' });
  return Uint8Array.from(spki.subarray(spki.length - 32));
}

function expectedFromManifest(role) {
  const path = process.env.AIRBAG_DEPLOYMENT;
  if (!path || !existsSync(path)) return undefined;
  let m;
  try {
    m = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    fail(`AIRBAG_DEPLOYMENT ${path} is not valid JSON`);
  }
  if (role.startsWith('print-')) return m.printAccounts?.[role.slice(6)];
  return m.roles?.[role];
}

const [dir, ...roles] = process.argv.slice(2);
if (!dir || roles.length === 0) fail('usage: keys.mjs <dir> <role> [<role> …]');
mkdirSync(dir, { recursive: true, mode: 0o700 });
try {
  chmodSync(dir, 0o700);
} catch {
  /* best effort */
}

for (const role of roles) {
  if (!ROLES.includes(role)) fail(`unknown role ${role} (expected one of ${ROLES.join(', ')})`);
  const name = `AIRBAG_KEY_${role.toUpperCase().replace(/-/g, '_')}`;
  const raw = process.env[name];
  if (!raw || !raw.trim()) {
    say(`${role}: ${name} not set, skipped`);
    continue;
  }
  const bytes = parseKey(raw);
  if (!bytes) fail(`${name}: not a 64-byte Solana keypair (expected the JSON array of keys/devnet/${role}.json, or its base58 form)`);
  const derived = publicKeyOf(bytes.subarray(0, 32));
  if (!derived.every((b, i) => b === bytes[32 + i])) fail(`${name}: its public half does not match its secret half (not a Solana CLI keypair)`);
  const pub = b58encode(derived);
  const want = expectedFromManifest(role);
  if (want && want !== pub) fail(`${name} is ${pub}, but the manifest (${process.env.AIRBAG_DEPLOYMENT}) expects ${role} = ${want}: wrong key for this role`);
  const file = join(dir, `${role}.json`);
  writeFileSync(file, JSON.stringify(Array.from(bytes)), { mode: 0o600 });
  chmodSync(file, 0o600);
  bytes.fill(0);
  say(`${role}: ${pub}${want ? ' (= manifest)' : ''} -> ${file}`);
}
