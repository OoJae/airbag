/**
 * `airbag mainnet pins`: read every pinned dependency's ProgramData on mainnet and check
 * it against the pins `initialize_config` will write (read-only RPC).
 *
 * On mainnet the pins are the slots the localnet genesis reproduces
 * (`cli/src/localnet/genesis.ts` PINS, `HAWKEYE_PIN`; the defaults of `ConfigParams`
 * in `cli/src/localnet/params.ts`), and the ELFs are the mainnet dumps every suite runs
 * (spikes/pm-amm/pm_amm.so, spikes/oracles/replay/state/programs). For each pin:
 * - the ProgramData account exists and is owned by the upgradeable loader;
 * - its last-deploy slot EQUALS the pin. A different slot means the dependency was
 *   redeployed since the pins were chosen: refused, because `initialize_config` would
 *   pin the reviewed build while mainnet runs another (every pm-AMM CPI, Pyth proof
 *   or checkpoint would then fail its pin check). Review the new bytecode first;
 * - its ELF equals the local dump byte for byte (+ zero padding): refused otherwise
 *   (Hawkeye has no dump: slot and authority only);
 * - the upgrade authority is reported next to the one recorded in THREAT_MODEL.md §5.
 * The oracle accounts the localnet genesis copies (guardian set 1 and the bridge
 * config under both Wormhole receivers, both receiver configs) are compared with the
 * dumps: a receiver config whose Wormhole program, data sources, fee or quorum changed
 * is refused (it changes what a print must carry to verify); any other byte change is
 * a warning (mainnet is authoritative; the localnet and the rehearsal copies are stale).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Address } from '@solana/kit';
import { BPF_LOADER_UPGRADEABLE, type ManifestPins, PIN_NAMES, checkManifestPins } from '@airbag/sdk';
import type { AccountInfo, Chain } from '@airbag/archivist-prover/kit';

import { PINS } from '../localnet/genesis.js';
import { HAWKEYE_PIN } from '../localnet/params.js';
import { type ElfCheck, PIN_TARGETS, type PinTarget, PM_AMM_ELF_LEN, PM_AMM_ELF_SHA256, decodeReceiverConfig, parseProgramDataHeader, sameVerification, verifyElf } from '../devnet/pins.js';
import { repo } from '../util/paths.js';

/** The mainnet pins: deploy slot and the upgrade authority on record (THREAT_MODEL.md §5, read 2026-11-19). */
export const MAINNET_PINS: Record<PinTarget['key'], { slot: bigint; authority: string | null }> = {
  pmAmm: { slot: PINS.pmAmm.slot, authority: '2TBg1fasPKnBczbtJpvD6LmEUxNnCoigTDQHB3VnUpv7' },
  recCore: { slot: PINS.recCore.slot, authority: '6oXTdojyfDS8m5VtTaYB9xRCxpKGSvKJFndLUPV3V3wT' },
  recPro: { slot: PINS.recPro.slot, authority: '6oXTdojyfDS8m5VtTaYB9xRCxpKGSvKJFndLUPV3V3wT' },
  whCore: { slot: PINS.whCore.slot, authority: '6oXTdojyfDS8m5VtTaYB9xRCxpKGSvKJFndLUPV3V3wT' },
  whPro: { slot: PINS.whPro.slot, authority: '6oXTdojyfDS8m5VtTaYB9xRCxpKGSvKJFndLUPV3V3wT' },
  chainlink: { slot: PINS.chainlink.slot, authority: 'AAL4q1SZddd2SzdSa5ZBGDPHxRcoZE5RB7kNytK2edAD' },
  hawkeye: { slot: HAWKEYE_PIN.slot, authority: 'GhcyhaiSvr6Sd9FDp5Bpe4LT4ny4WqZfwZEvnFxAgMgE' },
};

const ORACLE_KINDS: Record<string, 'bytes' | 'receiver-config'> = {
  '59LY6jV5LcoEdXrhNhX7AJQmW1gHUHQWSLy3299CgGBY': 'bytes', // HDw2E guardian set 1 (Pyth Pro routers)
  '8d9szTd157GKCLcxBqiLUgB7mek3v65rbsy2ErRyjwQ5': 'bytes', // HDwcJ guardian set 1
  GPhDjebMkciFeemuNGaUn5RsmxauQL7UZArqRDjCSZSW: 'bytes', // HDw2E bridge config
  '7iUNa1go9BPLC4Y8KM1RJErtbv2qcVQ62UruXA3yokPF': 'bytes', // HDwcJ bridge config
  H3R4M45f2gyqp6geVUruapzZdyxpgGZ96UnWkDM3ndye: 'receiver-config', // rec2HHDD config
  DaWUKXCyXsnzcvLUyeJRWou8KTn7XtadgTsdhJ6RHS7b: 'receiver-config', // rec5EKMG config
};

export interface MainnetPinCheck {
  key: PinTarget['key'];
  program: Address;
  programData: Address;
  status: 'ok' | 'slot-moved' | 'elf-mismatch' | 'absent' | 'error';
  expectedSlot: bigint;
  slot?: bigint;
  authority?: Address | null;
  expectedAuthority: string | null;
  authorityChanged?: boolean;
  elf?: ElfCheck;
  detail: string;
}

export interface MainnetPinsResult {
  ok: boolean;
  pins: ManifestPins;
  checks: MainnetPinCheck[];
  oracleAccounts: { address: string; label: string; status: 'identical' | 'same-verification' | 'changed' | 'mismatch' | 'absent'; detail?: string }[];
  refusals: string[];
  warnings: string[];
}

/** The pins `initialize_config` writes on mainnet (= the localnet genesis's), in `PIN_NAMES` order. */
export function expectedMainnetPins(): ManifestPins {
  const order: PinTarget['key'][] = ['recCore', 'recPro', 'whCore', 'whPro', 'chainlink', 'hawkeye'];
  return {
    pmAmmSlot: MAINNET_PINS.pmAmm.slot,
    pmAmmElfSha256: PM_AMM_ELF_SHA256,
    pins: order.map((k, i) => {
      const t = PIN_TARGETS.find((x) => x.key === k)!;
      return { name: PIN_NAMES[i], program: t.program, programData: t.programData, slot: MAINNET_PINS[k].slot };
    }),
  };
}

/** One account per request: ProgramData of the pm-AMM is 1.5 MB, and public RPCs cap response sizes. */
async function readOneByOne(chain: Chain, addrs: Address[]): Promise<AccountInfo[]> {
  const out: AccountInfo[] = [];
  for (const a of addrs) out.push((await chain.getAccounts([a]))[0]);
  return out;
}

/**
 * Reads and checks every pin (read-only). `local`: the rehearsal's validator, where
 * Hawkeye is absent (its pin is checked only by attached buys, compiled out of the deploy
 * build) and the authorities are the genesis's.
 */
export async function readMainnetPins(chain: Chain, o: { local?: boolean; rpcLabel?: string; readElf?: (p: string) => Uint8Array; oracleDir?: string } = {}): Promise<MainnetPinsResult> {
  const readElf = o.readElf ?? ((p: string) => new Uint8Array(readFileSync(repo(p))));
  const accs = await readOneByOne(chain, PIN_TARGETS.map((t) => t.programData));
  const checks: MainnetPinCheck[] = [];
  const refusals: string[] = [];
  const warnings: string[] = [];
  PIN_TARGETS.forEach((t, i) => {
    const want = MAINNET_PINS[t.key];
    const a = accs[i];
    const c: MainnetPinCheck = { key: t.key, program: t.program, programData: t.programData, status: 'ok', expectedSlot: want.slot, expectedAuthority: want.authority, detail: '' };
    checks.push(c);
    if (!a.exists) {
      if (t.key === 'hawkeye' && o.local) {
        c.status = 'absent';
        c.detail = 'absent on the local validator (checked only by attached buys, compiled out of the deploy build)';
        return;
      }
      c.status = 'error';
      c.detail = 'ProgramData does not exist';
      refusals.push(`${t.key}: ${c.detail}`);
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
    } catch (e) {
      c.status = 'error';
      c.detail = (e as Error).message;
      refusals.push(`${t.key}: ${c.detail}`);
      return;
    }
    c.authorityChanged = !o.local && (c.authority ?? null) !== want.authority;
    if (c.authorityChanged) warnings.push(`${t.key}: upgrade authority is ${c.authority ?? 'none (immutable)'}, THREAT_MODEL.md §5 records ${want.authority ?? 'none'}`);
    const parts: string[] = [];
    if (c.slot !== want.slot) {
      c.status = 'slot-moved';
      parts.push(`deploy slot ${c.slot} ≠ pin ${want.slot}: redeployed since the pin was chosen; review the new bytecode, then update the pin (cli/src/localnet/genesis.ts PINS, airbag_guard ids) before initialize_config`);
    }
    if (t.elf) {
      const e = verifyElf(a.data, readElf(t.elf));
      c.elf = e;
      if (t.key === 'pmAmm' && (e.localSha256 !== PM_AMM_ELF_SHA256 || e.localLen !== PM_AMM_ELF_LEN)) {
        c.status = 'elf-mismatch';
        parts.push(`the local ${t.elf} is not the pinned pm-AMM ELF (sha256 ${e.localSha256.slice(0, 8)}…)`);
      } else if (!e.match) {
        if (c.status === 'ok') c.status = 'elf-mismatch';
        parts.push(`ELF differs from the dump ${t.elf}: on-chain prefix sha256 ${e.onchainPrefixSha256.slice(0, 12)}… vs ${e.localSha256.slice(0, 12)}…${e.paddingZero ? '' : ', non-zero bytes after the ELF'}`);
      } else parts.push(`ELF = ${t.elf} (sha256 ${e.localSha256.slice(0, 8)}…${e.localSha256.slice(-4)}, ${e.localLen} B${e.paddingLen ? ` + ${e.paddingLen} B zero padding` : ''})`);
    } else parts.push('no local dump: slot and authority only');
    c.detail = `slot ${c.slot}${c.slot === want.slot ? ' = pin' : ''}; ${parts.join('; ')}`;
    if (c.status !== 'ok') refusals.push(`${t.key}: ${c.detail}`);
  });

  const oracleDir = o.oracleDir ?? repo('spikes/oracles/replay/state/accounts');
  const dumps = readdirSync(oracleDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(oracleDir, f), 'utf8')) as { pubkey: string; label?: string; data_base64: string })
    .filter((v) => v.pubkey in ORACLE_KINDS);
  const live = await chain.getAccounts(dumps.map((v) => v.pubkey as Address));
  const oracleAccounts: MainnetPinsResult['oracleAccounts'] = dumps.map((v, i) => {
    const want = new Uint8Array(Buffer.from(v.data_base64, 'base64'));
    const got = live[i];
    const label = v.label ?? v.pubkey;
    if (!got.exists) return { address: v.pubkey, label, status: 'absent' };
    if (Buffer.compare(Buffer.from(got.data), Buffer.from(want)) === 0) return { address: v.pubkey, label, status: 'identical' };
    if (ORACLE_KINDS[v.pubkey] === 'receiver-config') {
      try {
        const a = decodeReceiverConfig(got.data);
        const b = decodeReceiverConfig(want);
        if (sameVerification(a, b)) return { address: v.pubkey, label, status: 'same-verification', detail: `governance ${a.governance} (dump ${b.governance}); wormhole, data sources, fee, quorum identical` };
      } catch {
        /* fall through */
      }
      return { address: v.pubkey, label, status: 'mismatch', detail: 'Wormhole program, data sources, fee or quorum changed: prints must now verify differently (THREAT_MODEL.md §8 item 2)' };
    }
    return { address: v.pubkey, label, status: 'changed', detail: 'bytes differ from the dump the localnet genesis copies (e.g. a guardian-set expiry): mainnet is authoritative; refresh the dump' };
  });
  for (const a of oracleAccounts) {
    if (a.status === 'absent' || a.status === 'mismatch') refusals.push(`${a.label} (${a.address}): ${a.status}${a.detail ? `: ${a.detail}` : ''}`);
    if (a.status === 'changed' || a.status === 'same-verification') warnings.push(`${a.label} (${a.address}): ${a.detail}`);
  }

  const pins: ManifestPins = { ...expectedMainnetPins(), checkedAt: new Date().toISOString(), checkedRpc: o.rpcLabel };
  pins.pins = pins.pins.map((p) => {
    const c = checks.find((x) => x.programData === p.programData)!;
    return c.status === 'absent' ? { ...p, note: c.detail } : p;
  });
  await checkManifestPins(pins);
  return { ok: refusals.length === 0, pins, checks, oracleAccounts, refusals, warnings };
}

/** Pins recorded in the manifest that differ from the expected mainnet pins (empty: identical). */
export function pinDrift(recorded: ManifestPins | undefined): string[] {
  if (!recorded) return ['no pins recorded: run `airbag mainnet pins --write`'];
  const want = expectedMainnetPins();
  const out: string[] = [];
  if (recorded.pmAmmSlot !== want.pmAmmSlot) out.push(`pmAmm ${recorded.pmAmmSlot} ≠ ${want.pmAmmSlot}`);
  recorded.pins.forEach((p, i) => {
    const w = want.pins[i];
    if (p.name !== w.name || p.program !== w.program || p.programData !== w.programData || p.slot !== w.slot) out.push(`${p.name} ${p.slot} ≠ ${w.slot}`);
  });
  return out;
}
