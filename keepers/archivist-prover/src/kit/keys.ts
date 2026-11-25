/**
 * Keypairs. Operator keys are Solana-CLI JSON files (64 numbers: secret seed ‖
 * public key). Keys the keeper makes for itself (the re-used PriceUpdateV2
 * accounts, NOTES.md §1.3 "a prover keeps one keypair account and re-uses it")
 * are throwaway keys written under `<stateDir>/keys/` (git-ignored by
 * keepers/*\/.gitignore and the root `keys/` rule). Nothing here ever prints a
 * secret.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type KeyPairSigner, createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, getAddressEncoder } from '@solana/kit';

export async function loadKeypair(path: string): Promise<KeyPairSigner> {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as number[];
  if (!Array.isArray(raw) || raw.length !== 64) throw new Error(`${path}: expected a 64-byte Solana keypair JSON array`);
  return createKeyPairSignerFromBytes(Uint8Array.from(raw));
}

/** A fresh keypair as Solana-CLI bytes (seed ‖ public key) plus its signer. */
export async function newKeypairBytes(): Promise<{ bytes: Uint8Array; signer: KeyPairSigner }> {
  const seed = new Uint8Array(32);
  globalThis.crypto.getRandomValues(seed);
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  const pub = getAddressEncoder().encode(signer.address) as Uint8Array;
  const bytes = new Uint8Array(64);
  bytes.set(seed, 0);
  bytes.set(pub, 32);
  return { bytes, signer: await createKeyPairSignerFromBytes(bytes) };
}

/** Loads `<dir>/<name>.json`, creating a throwaway keypair there on first use. */
export async function persistentKeypair(dir: string, name: string): Promise<KeyPairSigner> {
  if (!/^[a-z0-9._-]+$/i.test(name)) throw new Error(`bad key name ${name}`);
  const path = join(dir, `${name}.json`);
  if (existsSync(path)) return loadKeypair(path);
  mkdirSync(dir, { recursive: true });
  const { bytes, signer } = await newKeypairBytes();
  writeFileSync(path, JSON.stringify(Array.from(bytes)), { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best effort */
  }
  return signer;
}

/** An operator key from `path`, or (dry runs / tests only) an in-memory throwaway key. */
export async function operatorKey(path: string | undefined, role: string, allowEphemeral: boolean): Promise<KeyPairSigner> {
  if (path) return loadKeypair(path);
  if (!allowEphemeral) throw new Error(`no ${role} keypair configured (see keepers/README.md "Environment")`);
  return (await newKeypairBytes()).signer;
}
