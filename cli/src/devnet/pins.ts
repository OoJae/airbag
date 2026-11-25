/**
 * `airbag devnet pins`: read the ProgramData header of every pinned dependency on
 * devnet and check the bytecode behind each pin before `initialize_config` writes
 * the slots into Config.
 *
 * The dependencies run on devnet at their mainnet addresses (same Program and
 * ProgramData accounts) but were deployed at other slots, so a devnet Config carries
 * devnet slots. What is checked (read-only RPC):
 * - pm-AMM: the ELF in ProgramData is the mainnet ELF (spikes/pm-amm/pm_amm.so,
 *   sha256 cd12a8a7…a457) followed only by zero padding;
 * - Pyth receivers rec5EKMG / rec2HHDD and Wormhole receivers HDwcJ / HDw2E: the same
 *   check against the mainnet dumps (spikes/oracles/replay/state/programs);
 * - guardian set 1 and the bridge config under both Wormhole receivers are
 *   byte-identical to the mainnet dumps (so mainnet Hermes prints verify Full), and the
 *   receiver configs agree on Wormhole program, data sources, fee and quorum (only the
 *   governance key differs on devnet);
 * - Chainlink verifier: pinned at its devnet slot; its ELF differs from mainnet's, which
 *   is reported but accepted (rule (c) is compiled out of the deploy build);
 * - Hawkeye: absent on devnet; its pin keeps the mainnet value (checked only by attached
 *   buys, compiled out of the deploy build) so Config validates.
 * Any other mismatch refuses (exit 1) and nothing is written.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Address, getAddressDecoder } from '@solana/kit';
import {
  BPF_LOADER_UPGRADEABLE,
  CHAINLINK_VERIFIER,
  CHAINLINK_VERIFIER_PROGRAM_DATA,
  type ManifestPins,
  PIN_NAMES,
  PM_AMM_PROGRAM,
  PM_AMM_PROGRAM_DATA,
  PYTH_RECEIVER_CORE,
  PYTH_RECEIVER_CORE_PROGRAM_DATA,
  PYTH_RECEIVER_PRO,
  PYTH_RECEIVER_PRO_PROGRAM_DATA,
  PYTH_WORMHOLE_CORE,
  PYTH_WORMHOLE_CORE_PROGRAM_DATA,
  PYTH_WORMHOLE_PRO,
  PYTH_WORMHOLE_PRO_PROGRAM_DATA,
  checkManifestPins,
} from '@airbag/sdk';
import type { Chain } from '@airbag/archivist-prover/kit';

import { HAWKEYE_PIN } from '../localnet/params.js';
import { repo } from '../util/paths.js';

/** sha256 of the mainnet pm-AMM ELF (spikes/pm-amm, deploy slot 457,158,853; INTERFACE.md §1.1). */
export const PM_AMM_ELF_SHA256 = 'cd12a8a7ec8a5b4e4654a17464b730086a31c864d5901ae5be43d63bb0b3a457';
/** Its length: the devnet ProgramData holds these 1,513,032 bytes followed by zero padding. */
export const PM_AMM_ELF_LEN = 1_513_032;

/** Seen on devnet 2026-11-25 (read-only): informational, the command re-reads them. */
export const DEVNET_SLOTS_SEEN = {
  pmAmm: 511_269_300n,
  recCore: 491_006_444n,
  recPro: 460_336_311n,
  whCore: 487_852_630n,
  whPro: 460_336_290n,
  chainlink: 521_546_378n,
} as const;

/** `UpgradeableLoaderState::ProgramData` header: tag 3, slot u64, Option<Pubkey> authority (45 B). */
export interface ProgramDataHeader {
  slot: bigint;
  authority: Address | null;
}

export function parseProgramDataHeader(d: Uint8Array): ProgramDataHeader {
  if (d.length < 45) throw new Error(`ProgramData too short (${d.length} B)`);
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  if (v.getUint32(0, true) !== 3) throw new Error(`not a ProgramData account (tag ${v.getUint32(0, true)})`);
  return { slot: v.getBigUint64(4, true), authority: d[12] ? getAddressDecoder().decode(d.subarray(13, 45)) : null };
}

export const sha256hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

export interface ElfCheck {
  /** The on-chain ELF prefix equals the local ELF byte for byte. */
  match: boolean;
  localSha256: string;
  /** sha256 of the first `localLen` bytes after the header. */
  onchainPrefixSha256: string;
  localLen: number;
  /** Bytes after the ELF (ProgramData is often allocated larger); must all be zero. */
  paddingLen: number;
  paddingZero: boolean;
}

/** Compares the ELF in a ProgramData account (header + ELF + padding) with a local ELF. */
export function verifyElf(programData: Uint8Array, localElf: Uint8Array): ElfCheck {
  const body = programData.subarray(45);
  const prefix = body.subarray(0, localElf.length);
  const padding = body.subarray(localElf.length);
  const same = prefix.length === localElf.length && Buffer.compare(Buffer.from(prefix), Buffer.from(localElf)) === 0;
  const paddingZero = padding.every((b) => b === 0);
  return { match: same && paddingZero, localSha256: sha256hex(localElf), onchainPrefixSha256: sha256hex(prefix), localLen: localElf.length, paddingLen: padding.length, paddingZero };
}

/** Pyth receiver `Config` (governance, target governance, wormhole, data sources, fee, quorum). */
export interface ReceiverConfig {
  governance: Address;
  wormhole: Address;
  dataSources: { chain: number; emitter: Address }[];
  singleUpdateFeeLamports: bigint;
  minimumSignatures: number;
}

export function decodeReceiverConfig(d: Uint8Array): ReceiverConfig {
  const dec = getAddressDecoder();
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  let o = 8;
  const governance = dec.decode(d.subarray(o, o + 32));
  o += 32;
  if (d[o++]) o += 32; // target_governance_authority: Option<Pubkey>
  const wormhole = dec.decode(d.subarray(o, o + 32));
  o += 32;
  const n = v.getUint32(o, true);
  o += 4;
  const dataSources = [];
  for (let i = 0; i < n; i++) {
    dataSources.push({ chain: v.getUint16(o, true), emitter: dec.decode(d.subarray(o + 2, o + 34)) });
    o += 34;
  }
  const singleUpdateFeeLamports = v.getBigUint64(o, true);
  return { governance, wormhole, dataSources, singleUpdateFeeLamports, minimumSignatures: d[o + 8] };
}

/** Everything a print's verification depends on (the governance key is allowed to differ). */
export function sameVerification(a: ReceiverConfig, b: ReceiverConfig): boolean {
  return (
    a.wormhole === b.wormhole &&
    a.singleUpdateFeeLamports === b.singleUpdateFeeLamports &&
    a.minimumSignatures === b.minimumSignatures &&
    JSON.stringify(a.dataSources) === JSON.stringify(b.dataSources)
  );
}

export interface PinTarget {
  key: 'pmAmm' | 'recCore' | 'recPro' | 'whCore' | 'whPro' | 'chainlink' | 'hawkeye';
  program: Address;
  programData: Address;
  /** Local mainnet ELF to compare with (repo path). */
  elf?: string;
  /** Mismatch refuses (true) or is only reported (false). */
  strict: boolean;
  /** Absent on devnet is acceptable (keeps `fallbackSlot`). */
  mayBeAbsent?: boolean;
  fallbackSlot?: bigint;
}

export const PIN_TARGETS: PinTarget[] = [
  { key: 'pmAmm', program: PM_AMM_PROGRAM, programData: PM_AMM_PROGRAM_DATA, elf: 'spikes/pm-amm/pm_amm.so', strict: true },
  { key: 'recCore', program: PYTH_RECEIVER_CORE, programData: PYTH_RECEIVER_CORE_PROGRAM_DATA, elf: `spikes/oracles/replay/state/programs/${PYTH_RECEIVER_CORE}.so`, strict: true },
  { key: 'recPro', program: PYTH_RECEIVER_PRO, programData: PYTH_RECEIVER_PRO_PROGRAM_DATA, elf: `spikes/oracles/replay/state/programs/${PYTH_RECEIVER_PRO}.so`, strict: true },
  { key: 'whCore', program: PYTH_WORMHOLE_CORE, programData: PYTH_WORMHOLE_CORE_PROGRAM_DATA, elf: `spikes/oracles/replay/state/programs/${PYTH_WORMHOLE_CORE}.so`, strict: true },
  { key: 'whPro', program: PYTH_WORMHOLE_PRO, programData: PYTH_WORMHOLE_PRO_PROGRAM_DATA, elf: `spikes/oracles/replay/state/programs/${PYTH_WORMHOLE_PRO}.so`, strict: true },
  { key: 'chainlink', program: CHAINLINK_VERIFIER, programData: CHAINLINK_VERIFIER_PROGRAM_DATA, elf: `spikes/oracles/replay/state/programs/${CHAINLINK_VERIFIER}.so`, strict: false },
  { key: 'hawkeye', program: HAWKEYE_PIN.program, programData: HAWKEYE_PIN.programData, strict: false, mayBeAbsent: true, fallbackSlot: HAWKEYE_PIN.slot },
];

/** Dumped mainnet oracle accounts that must read the same on devnet (label → strictness). */
const ORACLE_ACCOUNT_KINDS: Record<string, 'bytes' | 'receiver-config'> = {
  '59LY6jV5LcoEdXrhNhX7AJQmW1gHUHQWSLy3299CgGBY': 'bytes', // HDw2E guardian set 1 (Pyth Pro routers)
  '8d9szTd157GKCLcxBqiLUgB7mek3v65rbsy2ErRyjwQ5': 'bytes', // HDwcJ guardian set 1
  GPhDjebMkciFeemuNGaUn5RsmxauQL7UZArqRDjCSZSW: 'bytes', // HDw2E bridge config
  '7iUNa1go9BPLC4Y8KM1RJErtbv2qcVQ62UruXA3yokPF': 'bytes', // HDwcJ bridge config
  H3R4M45f2gyqp6geVUruapzZdyxpgGZ96UnWkDM3ndye: 'receiver-config', // rec2HHDD config
  DaWUKXCyXsnzcvLUyeJRWou8KTn7XtadgTsdhJ6RHS7b: 'receiver-config', // rec5EKMG config
};

export interface PinCheck {
  key: PinTarget['key'];
  program: Address;
  programData: Address;
  status: 'ok' | 'absent' | 'mismatch' | 'differs' | 'error';
  slot?: bigint;
  authority?: Address | null;
  elf?: ElfCheck;
  detail: string;
}

export interface PinsResult {
  ok: boolean;
  pins: ManifestPins;
  checks: PinCheck[];
  oracleAccounts: { address: string; label: string; status: 'identical' | 'same-verification' | 'mismatch' | 'absent'; detail?: string }[];
  refusals: string[];
}

/** Reads and checks every pin (read-only). `readElf` is injectable for tests. */
export async function readDevnetPins(chain: Chain, o: { rpcLabel?: string; readElf?: (p: string) => Uint8Array; oracleDir?: string } = {}): Promise<PinsResult> {
  const readElf = o.readElf ?? ((p: string) => new Uint8Array(readFileSync(repo(p))));
  const accs = await chain.getAccounts(PIN_TARGETS.map((t) => t.programData));
  const checks: PinCheck[] = [];
  const refusals: string[] = [];
  const slots: Partial<Record<PinTarget['key'], bigint>> = {};
  let pmAmmSha: string | undefined;
  PIN_TARGETS.forEach((t, i) => {
    const a = accs[i];
    const c: PinCheck = { key: t.key, program: t.program, programData: t.programData, status: 'ok', detail: '' };
    checks.push(c);
    if (!a.exists) {
      if (t.mayBeAbsent) {
        c.status = 'absent';
        slots[t.key] = t.fallbackSlot!;
        c.slot = t.fallbackSlot;
        c.detail = `absent on this cluster; pinned at the mainnet slot ${t.fallbackSlot} (checked only by attached buys, compiled out of the deploy build)`;
      } else {
        c.status = 'error';
        c.detail = 'ProgramData does not exist on this cluster';
        refusals.push(`${t.key}: ${c.detail}`);
      }
      return;
    }
    if (a.owner !== BPF_LOADER_UPGRADEABLE) {
      c.status = 'error';
      c.detail = `ProgramData owned by ${a.owner}, not the upgradeable loader`;
      refusals.push(`${t.key}: ${c.detail}`);
      return;
    }
    try {
      const h = parseProgramDataHeader(a.data);
      c.slot = h.slot;
      c.authority = h.authority;
      slots[t.key] = h.slot;
    } catch (e) {
      c.status = 'error';
      c.detail = (e as Error).message;
      refusals.push(`${t.key}: ${c.detail}`);
      return;
    }
    if (t.elf) {
      const e = verifyElf(a.data, readElf(t.elf));
      c.elf = e;
      if (t.key === 'pmAmm') pmAmmSha = e.onchainPrefixSha256;
      if (t.key === 'pmAmm' && (e.localSha256 !== PM_AMM_ELF_SHA256 || e.localLen !== PM_AMM_ELF_LEN)) {
        c.status = 'mismatch';
        c.detail = `the local ${t.elf} is not the pinned mainnet pm-AMM ELF (sha256 ${e.localSha256.slice(0, 8)}…, ${e.localLen} B; expected ${PM_AMM_ELF_SHA256.slice(0, 8)}…${PM_AMM_ELF_SHA256.slice(-4)}, ${PM_AMM_ELF_LEN} B)`;
        refusals.push(`${t.key}: ${c.detail}`);
      } else if (e.match) {
        c.detail = `ELF = mainnet ELF (sha256 ${e.localSha256.slice(0, 8)}…${e.localSha256.slice(-4)}, ${e.localLen} B${e.paddingLen ? ` + ${e.paddingLen} B zero padding` : ''})`;
      } else if (t.strict) {
        c.status = 'mismatch';
        c.detail = `ELF differs from the mainnet ELF: on-chain prefix sha256 ${e.onchainPrefixSha256.slice(0, 12)}… vs ${e.localSha256.slice(0, 12)}…${e.paddingZero ? '' : ', non-zero bytes after the ELF'}`;
        refusals.push(`${t.key}: ${c.detail}`);
      } else {
        c.status = 'differs';
        c.detail = `ELF differs from the mainnet dump (sha256 ${e.onchainPrefixSha256.slice(0, 12)}…); accepted: rule (c) is compiled out of the deploy build`;
      }
    }
  });

  // oracle accounts the Full verification of mainnet prints depends on
  const oracleDir = o.oracleDir ?? repo('spikes/oracles/replay/state/accounts');
  const dumps = readdirSync(oracleDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(oracleDir, f), 'utf8')) as { pubkey: string; label?: string; data_base64: string })
    .filter((v) => v.pubkey in ORACLE_ACCOUNT_KINDS);
  const live = await chain.getAccounts(dumps.map((v) => v.pubkey as Address));
  const oracleAccounts: PinsResult['oracleAccounts'] = dumps.map((v, i) => {
    const want = new Uint8Array(Buffer.from(v.data_base64, 'base64'));
    const got = live[i];
    const label = v.label ?? v.pubkey;
    if (!got.exists) return { address: v.pubkey, label, status: 'absent' };
    if (Buffer.compare(Buffer.from(got.data), Buffer.from(want)) === 0) return { address: v.pubkey, label, status: 'identical' };
    if (ORACLE_ACCOUNT_KINDS[v.pubkey] === 'receiver-config') {
      try {
        const a = decodeReceiverConfig(got.data);
        const b = decodeReceiverConfig(want);
        if (sameVerification(a, b)) return { address: v.pubkey, label, status: 'same-verification', detail: `governance ${a.governance} (mainnet ${b.governance}); wormhole, data sources, fee ${a.singleUpdateFeeLamports}, quorum ${a.minimumSignatures} identical` };
      } catch {
        /* fall through */
      }
    }
    return { address: v.pubkey, label, status: 'mismatch' };
  });
  for (const a of oracleAccounts) if (a.status === 'absent' || a.status === 'mismatch') refusals.push(`${a.label} (${a.address}): ${a.status} on this cluster`);

  const pinOrder: PinTarget['key'][] = ['recCore', 'recPro', 'whCore', 'whPro', 'chainlink', 'hawkeye'];
  const pins: ManifestPins = {
    pmAmmSlot: slots.pmAmm ?? 0n,
    pmAmmElfSha256: pmAmmSha,
    pins: pinOrder.map((k, i) => {
      const t = PIN_TARGETS.find((x) => x.key === k)!;
      const c = checks.find((x) => x.key === k)!;
      return { name: PIN_NAMES[i], program: t.program, programData: t.programData, slot: slots[k] ?? 0n, note: c.status === 'ok' ? undefined : c.detail };
    }),
    checkedAt: new Date().toISOString(),
    checkedRpc: o.rpcLabel,
  };
  if (!refusals.length) await checkManifestPins(pins);
  return { ok: refusals.length === 0, pins, checks, oracleAccounts, refusals };
}
