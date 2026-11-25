/**
 * Genesis for a solana-test-validator that runs Airbag next to the REAL mainnet
 * bytecode of every dependency, at the mainnet addresses, with the ProgramData
 * headers our guards pin (the same images the LiteSVM suite loads:
 * tests/litesvm/src/env.rs).
 *
 * Every account is written as a `solana account --output json` file and loaded
 * with `--account-dir`. Upgradeable programs are written as two accounts
 * (Program → ProgramData) so the ProgramData header can carry the pinned
 * last-deploy slot (`airbag_guard::program_data::check_pinned`); the validator is
 * then warped past those slots (validator.ts), because a program is only
 * executable after its deploy slot.
 *
 * What is mainnet and what is local:
 * - mainnet ELFs: pm-AMM GV1FMG… (spikes/pm-amm/pm_amm.so, sha256 cd12a8a7…),
 *   SPL Token, ATA, Metaplex (spikes/pm-amm/deps), Pyth receivers rec5EKMG /
 *   rec2HHDD, Pyth Wormhole receivers HDwcJ / HDw2E, the Chainlink verifier
 *   (spikes/oracles/replay/state/programs), and their config, guardian-set and
 *   verifier accounts as dumped from mainnet (…/state/accounts);
 * - local (test-controlled, like the VM suite):
 *   - USDC at the mainnet mint address with a throwaway mint authority;
 *   - the pm-AMM DAO fee account at its real ATA address (HdLPMNJ9…);
 *   - ONE extra guardian set (index LOCAL_GUARDIAN_SET_INDEX) under the
 *     Pro-compatible Wormhole receiver HDw2E, holding throwaway secp256k1 keys.
 *     The real guardian set 1 (the 5 Pyth Pro routers) is left untouched, so real
 *     signed mainnet prints still verify Full here; prints signed by the local
 *     keys verify Full too, through the same rec2HHDD bytecode. They are
 *     labelled "localnet oracle" everywhere and never leave this machine.
 *   - our three programs at their real program ids: vault and claims from the deploy
 *     build (target/deploy, docs/SBF_BUILD.md §3), rungs built with the `devnet`
 *     feature (only change: the 72 h / 24 h timelock floors become 0, so the
 *     bootstrap can activate its tables without waiting three days).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Address, getAddressEncoder } from '@solana/kit';
import {
  BPF_LOADER_UPGRADEABLE,
  CHAINLINK_VERIFIER,
  CHAINLINK_VERIFIER_PROGRAM_DATA,
  PLACEHOLDER_IDS,
  PM_AMM_DAO_USDC_ATA,
  PM_AMM_PROGRAM,
  PM_AMM_PROGRAM_DATA,
  PM_AMM_PROTOCOL_DAO,
  PYTH_RECEIVER_CORE,
  PYTH_RECEIVER_CORE_PROGRAM_DATA,
  PYTH_RECEIVER_PRO,
  PYTH_RECEIVER_PRO_PROGRAM_DATA,
  PYTH_WORMHOLE_CORE,
  PYTH_WORMHOLE_CORE_PROGRAM_DATA,
  PYTH_WORMHOLE_PRO,
  PYTH_WORMHOLE_PRO_PROGRAM_DATA,
  SYSTEM_PROGRAM,
  TOKEN_METADATA_PROGRAM,
  TOKEN_PROGRAM,
  USDC_MINT,
  ata,
  pda,
} from '@airbag/sdk';

import { ethAddress, publicKey } from '../oracle/secp256k1.js';
import { repo } from '../util/paths.js';

/** Last-deploy slots our guards pin (crates/airbag_guard/src/ids.rs, read from mainnet by the spikes). */
export const PINS = {
  pmAmm: { program: PM_AMM_PROGRAM, programData: PM_AMM_PROGRAM_DATA, slot: 457_158_853n, authority: '2TBg1fasPKnBczbtJpvD6LmEUxNnCoigTDQHB3VnUpv7' },
  recCore: { program: PYTH_RECEIVER_CORE, programData: PYTH_RECEIVER_CORE_PROGRAM_DATA, slot: 327_047_637n, authority: PYTH_AUTHORITY() },
  recPro: { program: PYTH_RECEIVER_PRO, programData: PYTH_RECEIVER_PRO_PROGRAM_DATA, slot: 417_825_260n, authority: PYTH_AUTHORITY() },
  whCore: { program: PYTH_WORMHOLE_CORE, programData: PYTH_WORMHOLE_CORE_PROGRAM_DATA, slot: 441_901_675n, authority: PYTH_AUTHORITY() },
  whPro: { program: PYTH_WORMHOLE_PRO, programData: PYTH_WORMHOLE_PRO_PROGRAM_DATA, slot: 417_825_233n, authority: PYTH_AUTHORITY() },
  chainlink: { program: CHAINLINK_VERIFIER, programData: CHAINLINK_VERIFIER_PROGRAM_DATA, slot: 306_675_177n, authority: null },
} as const;

/** All seven Pyth programs share this upgrade authority (spikes/oracles/NOTES.md §1.1). */
function PYTH_AUTHORITY(): string {
  return '6oXTdojyfDS8m5VtTaYB9xRCxpKGSvKJFndLUPV3V3wT';
}

/**
 * The validator starts at an epoch boundary above every pinned deploy slot
 * (Hawkeye 466,314,629 is the highest pin; the VM suite uses 471,600,000). At a
 * boundary the bank clock's drift bound is anchored at the genesis time, so the
 * Clock sysvar follows wall time (checked by `airbag localnet status`).
 */
export const SLOTS_PER_EPOCH = 432_000n;
export const WARP_SLOT = 1_092n * SLOTS_PER_EPOCH; // 471,744,000

/** Index of the localnet guardian set (any index other than the routers' 1). */
export const LOCAL_GUARDIAN_SET_INDEX = 0x4c4f; // "LO"
export const LOCAL_GUARDIANS = 3; // = minimum_signatures of the receiver configs (NOTES §1.1)

const GUARDIAN_SET_DISCRIMINATOR = Uint8Array.from([0x78, 0x4d, 0x4a, 0x62, 0x22, 0x53, 0x60, 0x7d]); // from the dumped account 59LY6jV5…

export interface GuardianSet {
  index: number;
  keys: Uint8Array[];
  creationTime: number;
  expirationTime: number;
}

/** Layout of the dumped mainnet account (124 B for 5 keys): disc[8], index u32, keys Vec<[u8;20]>, creation u32, expiration u32 (LE). */
export function decodeGuardianSet(d: Uint8Array): GuardianSet {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const index = v.getUint32(8, true);
  const n = v.getUint32(12, true);
  const keys: Uint8Array[] = [];
  for (let i = 0; i < n; i++) keys.push(d.slice(16 + 20 * i, 36 + 20 * i));
  const o = 16 + 20 * n;
  return { index, keys, creationTime: v.getUint32(o, true), expirationTime: v.getUint32(o + 4, true) };
}

export function encodeGuardianSet(g: GuardianSet): Uint8Array {
  const out = new Uint8Array(16 + 20 * g.keys.length + 8);
  const v = new DataView(out.buffer);
  out.set(GUARDIAN_SET_DISCRIMINATOR, 0);
  v.setUint32(8, g.index, true);
  v.setUint32(12, g.keys.length, true);
  g.keys.forEach((k, i) => out.set(k, 16 + 20 * i));
  v.setUint32(16 + 20 * g.keys.length, g.creationTime, true);
  v.setUint32(20 + 20 * g.keys.length, g.expirationTime, true);
  return out;
}

/** Deterministic throwaway secp256k1 keys from a per-localnet random seed. */
export function guardianKeysFromSeed(seed: string, n: number): { secret: Uint8Array; eth: Uint8Array }[] {
  const out = [];
  for (let i = 0; out.length < n; i++) {
    const secret = new Uint8Array(createHash('sha256').update(`airbag-localnet-guardian/${seed}/${i}`).digest());
    try {
      out.push({ secret, eth: ethAddress(publicKey(secret)) });
    } catch {
      /* out of range: next */
    }
  }
  return out;
}

export async function guardianSetAddress(wormhole: Address, index: number): Promise<Address> {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, index, false);
  return pda(wormhole, ['GuardianSet', b]);
}

export const rentExempt = (len: number): bigint => BigInt(len + 128) * 6_960n;

interface AccountFile {
  pubkey: string;
  account: { lamports: number; data: [string, 'base64']; owner: string; executable: boolean; rentEpoch: number; space: number };
}

function accountJson(pubkey: Address | string, owner: Address | string, data: Uint8Array, opts: { lamports?: bigint; executable?: boolean } = {}): AccountFile {
  const lamports = opts.lamports ?? rentExempt(data.length);
  return {
    pubkey: String(pubkey),
    account: { lamports: Number(lamports), data: [Buffer.from(data).toString('base64'), 'base64'], owner: String(owner), executable: Boolean(opts.executable), rentEpoch: 0, space: data.length },
  };
}

const enc = getAddressEncoder();
const keyBytes = (a: Address | string): Uint8Array => Uint8Array.from(enc.encode(a as Address));

/** `UpgradeableLoaderState::ProgramData` header (45 B) + ELF. */
export function programDataBytes(slot: bigint, authority: string | null, elf: Uint8Array): Uint8Array {
  const out = new Uint8Array(45 + elf.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, 3, true);
  v.setBigUint64(4, slot, true);
  if (authority) {
    out[12] = 1;
    out.set(keyBytes(authority), 13);
  }
  out.set(elf, 45);
  return out;
}

export function programAccountBytes(programData: Address): Uint8Array {
  const out = new Uint8Array(36);
  new DataView(out.buffer).setUint32(0, 2, true);
  out.set(keyBytes(programData), 4);
  return out;
}

/** SPL Token Mint (82 B). */
export function packMint(authority: Address | null, supply: bigint, decimals: number): Uint8Array {
  const d = new Uint8Array(82);
  const v = new DataView(d.buffer);
  if (authority) {
    v.setUint32(0, 1, true);
    d.set(keyBytes(authority), 4);
  }
  v.setBigUint64(36, supply, true);
  d[44] = decimals;
  d[45] = 1;
  return d;
}

/** SPL Token Account (165 B), initialized. */
export function packTokenAccount(mint: Address, owner: Address, amount: bigint): Uint8Array {
  const d = new Uint8Array(165);
  d.set(keyBytes(mint), 0);
  d.set(keyBytes(owner), 32);
  new DataView(d.buffer).setBigUint64(64, amount, true);
  d[108] = 1;
  return d;
}

export interface GenesisInput {
  /** Directory for the account JSON files (wiped first). */
  dir: string;
  /** Path of airbag_rungs.so (the devnet-feature build). */
  rungsSo: string;
  vaultSo: string;
  claimsSo: string;
  /** Upgrade authority of our three programs (initialize_config / initialize_vault require it). */
  deployer: Address;
  usdcMintAuthority: Address;
  /** SOL balances to create (lamports). */
  fund: { address: Address; lamports: bigint }[];
  /** USDC balances (base units) as ATAs of these owners. */
  usdc: { owner: Address; amount: bigint }[];
  /** 20-byte guardian keys of the localnet guardian set. */
  localGuardians: Uint8Array[];
  /**
   * The collateral mint to create (default: USDC at its mainnet address, the localnet's).
   * `null` creates no mint, no DAO fee account and no balances: the devnet rehearsal
   * creates its test mint with `airbag devnet mint`, as on devnet.
   */
  usdcMint?: Address | null;
  /** Deploy slots to write in the pinned ProgramData headers instead of the mainnet ones (the devnet rehearsal writes devnet's). */
  pinSlots?: Partial<Record<keyof typeof PINS, bigint>>;
}

export interface GenesisResult {
  accountsDir: string;
  /** Extra validator flags (`--bpf-program`). */
  args: string[];
  files: number;
  localGuardianSet: Address;
  usdcSupply: bigint;
}

function sha256(b: Uint8Array): string {
  return createHash('sha256').update(b).digest('hex');
}

/** Writes every genesis account and returns the validator flags that go with them. */
export async function writeGenesis(i: GenesisInput): Promise<GenesisResult> {
  if (existsSync(i.dir)) rmSync(i.dir, { recursive: true });
  mkdirSync(i.dir, { recursive: true });
  let files = 0;
  const put = (f: AccountFile) => {
    writeFileSync(join(i.dir, `${f.pubkey}.json`), JSON.stringify(f));
    files++;
  };
  const read = (p: string) => new Uint8Array(readFileSync(p));

  // upgradeable mainnet programs with their pinned ProgramData headers
  const pinned: { pin: (typeof PINS)[keyof typeof PINS]; elf: string }[] = [
    { pin: PINS.pmAmm, elf: repo('spikes/pm-amm/pm_amm.so') },
    { pin: PINS.recCore, elf: repo(`spikes/oracles/replay/state/programs/${PYTH_RECEIVER_CORE}.so`) },
    { pin: PINS.recPro, elf: repo(`spikes/oracles/replay/state/programs/${PYTH_RECEIVER_PRO}.so`) },
    { pin: PINS.whCore, elf: repo(`spikes/oracles/replay/state/programs/${PYTH_WORMHOLE_CORE}.so`) },
    { pin: PINS.whPro, elf: repo(`spikes/oracles/replay/state/programs/${PYTH_WORMHOLE_PRO}.so`) },
    { pin: PINS.chainlink, elf: repo(`spikes/oracles/replay/state/programs/${CHAINLINK_VERIFIER}.so`) },
  ];
  for (const { pin, elf } of pinned) {
    const bytes = read(elf);
    const name = (Object.keys(PINS) as (keyof typeof PINS)[]).find((n) => PINS[n] === pin)!;
    put(accountJson(pin.program, BPF_LOADER_UPGRADEABLE, programAccountBytes(pin.programData), { executable: true }));
    put(accountJson(pin.programData, BPF_LOADER_UPGRADEABLE, programDataBytes(i.pinSlots?.[name] ?? pin.slot, pin.authority, bytes)));
  }
  if (sha256(read(repo('spikes/pm-amm/pm_amm.so'))).slice(0, 8) !== 'cd12a8a7') throw new Error('spikes/pm-amm/pm_amm.so is not the pinned pm-AMM ELF (cd12a8a7…)');

  // our programs: deployer is the upgrade authority; their ProgramData slot is 0 (nothing pins it)
  for (const [id, so] of [
    [PLACEHOLDER_IDS.rungs, i.rungsSo],
    [PLACEHOLDER_IDS.vault, i.vaultSo],
    [PLACEHOLDER_IDS.claims, i.claimsSo],
  ] as const) {
    const programData = await pda(BPF_LOADER_UPGRADEABLE, [keyBytes(id)]);
    put(accountJson(id, BPF_LOADER_UPGRADEABLE, programAccountBytes(programData), { executable: true }));
    put(accountJson(programData, BPF_LOADER_UPGRADEABLE, programDataBytes(0n, i.deployer, read(so))));
  }

  // dumped mainnet oracle accounts (receiver configs, guardian set 1, bridge configs, Chainlink verifier + access controller)
  const accDir = repo('spikes/oracles/replay/state/accounts');
  for (const f of readdirSync(accDir).filter((x) => x.endsWith('.json'))) {
    const v = JSON.parse(readFileSync(join(accDir, f), 'utf8')) as { pubkey: string; owner: string; lamports: number; data_base64: string };
    put(accountJson(v.pubkey, v.owner, new Uint8Array(Buffer.from(v.data_base64, 'base64')), { lamports: BigInt(v.lamports) }));
  }

  // the localnet guardian set under HDw2E (rec2HHDD's Wormhole receiver)
  const localGuardianSet = await guardianSetAddress(PYTH_WORMHOLE_PRO, LOCAL_GUARDIAN_SET_INDEX);
  put(accountJson(localGuardianSet, PYTH_WORMHOLE_PRO, encodeGuardianSet({ index: LOCAL_GUARDIAN_SET_INDEX, keys: i.localGuardians, creationTime: 0, expirationTime: 0 })));

  // USDC at the mainnet address (or the given mint), mintable by a local key; the pm-AMM DAO fee ATA; wallets
  let supply = 0n;
  const mint = i.usdcMint === undefined ? USDC_MINT : i.usdcMint;
  if (mint) {
    for (const u of i.usdc) {
      put(accountJson(await ata(u.owner, mint), TOKEN_PROGRAM, packTokenAccount(mint, u.owner, u.amount)));
      supply += u.amount;
    }
    const dao = await ata(PM_AMM_PROTOCOL_DAO, mint);
    if (mint === USDC_MINT && dao !== PM_AMM_DAO_USDC_ATA) throw new Error('DAO ATA mismatch');
    put(accountJson(dao, TOKEN_PROGRAM, packTokenAccount(mint, PM_AMM_PROTOCOL_DAO, 0n)));
    put(accountJson(mint, TOKEN_PROGRAM, packMint(i.usdcMintAuthority, supply, 6)));
  }
  for (const f of i.fund) put(accountJson(f.address, SYSTEM_PROGRAM, new Uint8Array(0), { lamports: f.lamports }));

  // non-upgradeable mainnet dumps (nothing pins them): replace the validator's bundled SPL programs
  const args = [
    '--bpf-program', TOKEN_METADATA_PROGRAM, repo('spikes/pm-amm/deps/mpl_token_metadata.so'),
    '--bpf-program', TOKEN_PROGRAM, repo('spikes/pm-amm/deps/spl_token.so'),
    '--bpf-program', 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', repo('spikes/pm-amm/deps/spl_associated_token_account.so'),
  ];
  return { accountsDir: i.dir, args, files, localGuardianSet, usdcSupply: supply };
}
