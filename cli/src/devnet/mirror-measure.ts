/**
 * `airbag devnet mirror-measure [--minutes 10] [--assets BTC,SOL] [--rpc-port 18899] [--out FILE] [--keep]`
 *
 * Measures the Hermes-free mirror end to end (docs/DEVNET.md §8): mainnet publish_time →
 * postable, and the age of each print when it is posted and when the post lands, posting
 * Full through rec2HHDD into a throwaway local validator that verifies REAL mainnet
 * payloads (the mainnet rec2HHDD / HDw2E bytecode and the oracle accounts dumped from
 * mainnet, guardian set 1 = the Pyth Pro routers: localnet/genesis.ts; devnet holds the
 * same set, docs/DEVNET.md §4).
 *
 * Mainnet is only read (the mirror). Nothing is sent anywhere but 127.0.0.1. The validator
 * binds its own ports (RPC 18899, faucet 19900, gossip 18000, dynamic 18001–18100 by
 * default) so it can run next to the localnet or the rehearsal, keeps its ledger under
 * scripts/devnet/.mirror (git-ignored) and is stopped at the end unless `--keep`.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Address, generateKeyPairSigner } from '@solana/kit';
import { type AssetSymbol, BPF_LOADER_UPGRADEABLE, SYSTEM_PROGRAM, decodePriceUpdateV2 } from '@airbag/sdk';
import { type CliArgs, GENESIS_HASH, PrintMirror, RpcChain, summarize } from '@airbag/archivist-prover/kit';

import { PINS, programAccountBytes, programDataBytes, rentExempt } from '../localnet/genesis.js';
import { startValidator, stopValidator } from '../localnet/validator.js';
import { repo } from '../util/paths.js';
import { type DevnetOptions, print, rpcLabel } from './env.js';
import { type MirrorPushRecord, mirrorEnv, runMirrorPusher } from './pusher.js';

export const MIRROR_MEASURE_DIR = repo('scripts', 'devnet', '.mirror');

function accountFile(pubkey: string, owner: string, data: Uint8Array, o: { lamports?: bigint; executable?: boolean } = {}) {
  return {
    pubkey,
    account: { lamports: Number(o.lamports ?? rentExempt(data.length)), data: [Buffer.from(data).toString('base64'), 'base64'], owner, executable: Boolean(o.executable), rentEpoch: 0, space: data.length },
  };
}

/** Genesis with only what a Pyth post needs: the four Pyth/Wormhole receivers (pinned) and their dumped accounts. */
export function writeOracleGenesis(dir: string, fund: { address: Address; lamports: bigint }[]): number {
  if (existsSync(dir)) rmSync(dir, { recursive: true });
  mkdirSync(dir, { recursive: true });
  let n = 0;
  const put = (f: ReturnType<typeof accountFile>) => {
    writeFileSync(join(dir, `${f.pubkey}.json`), JSON.stringify(f));
    n++;
  };
  for (const pin of [PINS.recPro, PINS.whPro, PINS.recCore, PINS.whCore]) {
    const elf = new Uint8Array(readFileSync(repo(`spikes/oracles/replay/state/programs/${pin.program}.so`)));
    put(accountFile(pin.program, BPF_LOADER_UPGRADEABLE, programAccountBytes(pin.programData), { executable: true }));
    put(accountFile(pin.programData, BPF_LOADER_UPGRADEABLE, programDataBytes(pin.slot, pin.authority, elf)));
  }
  const accDir = repo('spikes/oracles/replay/state/accounts');
  for (const f of readdirSync(accDir).filter((x) => x.endsWith('.json'))) {
    const v = JSON.parse(readFileSync(join(accDir, f), 'utf8')) as { pubkey: string; owner: string; lamports: number; data_base64: string };
    put(accountFile(v.pubkey, v.owner, new Uint8Array(Buffer.from(v.data_base64, 'base64')), { lamports: BigInt(v.lamports) }));
  }
  for (const f of fund) put(accountFile(f.address, SYSTEM_PROGRAM, new Uint8Array(0), { lamports: f.lamports }));
  return n;
}

/**
 * Share of the time the account held a print older than `limitS`: the account holds post i
 * from its landing until post i+1 lands, so a buy at a random moment meets an age in
 * [ageAtLand_i, land_{i+1} − publish_i].
 */
export function timeOver(recs: MirrorPushRecord[], limitS: number): { over: number; totalMs: number } {
  const landed = recs.filter((r) => r.ok && r.ageAtLandMs !== undefined).map((r) => ({ pub: Number(r.publishTime) * 1000, land: Number(r.publishTime) * 1000 + r.ageAtLandMs! }));
  landed.sort((a, b) => a.land - b.land);
  let over = 0;
  let total = 0;
  for (let i = 0; i + 1 < landed.length; i++) {
    const from = landed[i].land;
    const to = landed[i + 1].land;
    total += to - from;
    over += Math.max(0, to - Math.max(from, landed[i].pub + limitS * 1000));
  }
  return { over: total ? Math.round((over / total) * 10_000) / 10_000 : 0, totalMs: total };
}

/** Consecutive landed posts more than one 5 s push interval apart. */
export function gapCount(recs: MirrorPushRecord[]): number {
  const t = recs.map((r) => Number(r.publishTime)).sort((a, b) => a - b);
  let n = 0;
  for (let i = 1; i < t.length; i++) if (t[i] - t[i - 1] > 6) n++;
  return n;
}

export async function mirrorMeasure(o: DevnetOptions, f: CliArgs['flags']): Promise<number> {
  const minutes = Number(f.minutes ?? 10);
  if (!(minutes > 0)) throw new Error('--minutes must be > 0');
  const assets = String(f.assets ?? 'BTC,SOL').split(',').map((s) => s.trim().toUpperCase()) as AssetSymbol[];
  const rpcPort = Number(f['rpc-port'] ?? 18899);
  const st = (f.state as string | undefined) ?? MIRROR_MEASURE_DIR;
  stopValidator(st);
  mkdirSync(st, { recursive: true });

  const payer = await generateKeyPairSigner();
  const accounts: Partial<Record<AssetSymbol, Awaited<ReturnType<typeof generateKeyPairSigner>>>> = {};
  for (const a of assets) accounts[a] = await generateKeyPairSigner();
  const files = writeOracleGenesis(join(st, 'accounts'), [{ address: payer.address, lamports: 100_000_000_000n }]);
  o.log('mirror-measure: starting a local validator', { files, rpcPort, minutes, assets });
  const v = await startValidator({
    stateDir: st,
    accountsDir: join(st, 'accounts'),
    rpcPort,
    faucetPort: Number(f['faucet-port'] ?? 19900),
    extraArgs: ['--gossip-port', String(f['gossip-port'] ?? 18000), '--dynamic-port-range', String(f['dynamic-ports'] ?? '18001-18100')],
  });
  const chain = new RpcChain(v.rpcUrl, 'confirmed');
  const genesis = await chain.genesisHash();
  if ((Object.values(GENESIS_HASH) as string[]).includes(genesis)) throw new Error(`${v.rpcUrl} is a public cluster (genesis ${genesis}); mirror-measure posts only to its own local validator`);

  const m = mirrorEnv();
  const mirror = new PrintMirror({ assets, ...m }, (level, msg, extra) => level !== 'debug' && o.log(msg, extra));
  const ac = new AbortController();
  const onSig = () => ac.abort();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, onSig);
  const timer = setTimeout(() => ac.abort(), minutes * 60_000);
  const recs: MirrorPushRecord[] = [];
  const full: { atMs: number; asset: AssetSymbol; level: string; publishTime: number }[] = [];
  const check = setInterval(() => {
    void chain
      .getAccounts(assets.map((a) => accounts[a]!.address))
      .then((accs) =>
        accs.forEach((acc, i) => {
          if (!acc.exists) return;
          const u = decodePriceUpdateV2(acc.data);
          full.push({ atMs: Date.now(), asset: assets[i], level: u.verificationLevel.kind, publishTime: Number(u.message.publishTime) });
        }),
      )
      .catch(() => undefined);
  }, 30_000);
  const t0 = Date.now();
  try {
    await runMirrorPusher({ chain, mirror, payer, accounts, dryRun: false, signal: ac.signal, log: o.log, onRecord: (r) => recs.push(r) });
  } finally {
    clearTimeout(timer);
    clearInterval(check);
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.off(sig, onSig);
    if (f.keep !== true) stopValidator(st);
  }
  // the print already on the account at start is no latency sample; nor are posts before the validator's first landing (warm-up)
  const firstOk = recs.findIndex((r) => r.ok);
  const warmup = firstOk < 0 ? recs.length : firstOk;
  const all = recs.slice(warmup).filter((r) => !r.initial);
  const ok = all.filter((r) => r.ok);
  const per = (sel: (r: MirrorPushRecord) => number | undefined, rs = ok) => summarize(rs.map(sel).filter((x): x is number => x !== undefined));
  const st2 = mirror.stats();
  const report = {
    at: new Date(t0).toISOString(),
    minutes: Math.round(((Date.now() - t0) / 60_000) * 10) / 10,
    assets,
    mainnet: { rpc: rpcLabel(m.rpcUrl), websocket: Boolean(m.wsUrl), pollMs: m.pollMs, maxRps: m.maxRps },
    validator: { rpc: v.rpcUrl, kept: f.keep === true },
    posts: { total: all.length, ok: ok.length, failed: all.length - ok.length, warmupExcluded: warmup, errors: [...new Set(all.filter((r) => !r.ok).map((r) => r.err ?? '?'))].slice(0, 5) },
    // mainnet publish_time → the mirror saw the account change
    detectMs: per((r) => r.detectMs, all),
    // mainnet publish_time → signed payload assembled and its Merkle path checked (postable)
    latencyMs: per((r) => r.latencyMs, all),
    // the print's age when its post was sent / confirmed on the local validator
    ageAtSendMs: per((r) => r.ageAtSendMs, all),
    ageAtLandMs: per((r) => r.ageAtLandMs),
    perAsset: Object.fromEntries(assets.map((a) => [a, { posts: ok.filter((r) => r.asset === a).length, ageAtSendMs: per((r) => r.ageAtSendMs, all.filter((r) => r.asset === a)) }])),
    // share of the time the account held a print older than the bound (a buy needs ≤ 8 s at execution; the app waits for the next print beyond 6 s)
    timeOver8s: Object.fromEntries(assets.map((a) => [a, timeOver(all.filter((r) => r.asset === a), 8).over])),
    timeOver6s: Object.fromEntries(assets.map((a) => [a, timeOver(all.filter((r) => r.asset === a), 6).over])),
    // missed mainnet updates (no post for a publish time the push feed had): the gap shows up in timeOver*
    gaps: Object.fromEntries(assets.map((a) => [a, gapCount(all.filter((r) => r.asset === a && r.ok))])),
    verification: { reads: full.length, full: full.filter((x) => x.level === 'Full').length },
    mirror: st2,
  };
  const out = (f.out as string | undefined) ?? join(st, `report-${new Date(t0).toISOString().replace(/[:.]/g, '').slice(0, 15)}Z.json`);
  writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  writeFileSync(join(st, 'records.jsonl'), recs.map((r) => JSON.stringify(r, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))).join('\n') + '\n');
  print(o, { report: out, ...report });
  return ok.length ? 0 : 1;
}
