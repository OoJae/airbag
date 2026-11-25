/**
 * `airbag prove` — anyone can prove a touch. No role key: the transaction is
 * signed by whoever runs this (a throwaway key is fine), and the program pays
 * the claim owner, never the prover (I7); the prover only earns the bounty g
 * when its own USDC account exists.
 *
 *   airbag prove [--rpc URL] [--keypair FILE] [--hermes URL] [--since 120] [--dry-run]
 *   airbag prove --watch [--timeout 300] [--exit-after-proof]
 *
 * It is the archivist-prover's proving step (keepers/archivist-prover
 * src/archivist/{prover,touch}.ts: the same rule-(a)/(b) planning as the
 * program, post Full through rec2HHDD + `prove_touch` in one v0 transaction when
 * it fits), run once from a stranger's key:
 *  1. read every open claim and its rung from chain state;
 *  2. gather signed prints: Hermes `at(t)` for each second of the last `--since`
 *     seconds (a key, or the localnet oracle) — else the free mainnet ledger scrape;
 *  3. plan the earliest valid touch per rung and send it; report the payouts with
 *     the latency from the print's publish time to the confirmed payout.
 * `--watch` streams prints instead and proves the moment a print reaches a barrier.
 *
 * Mainnet needs AIRBAG_CLUSTER=mainnet and --i-understand-real-funds (exit 3).
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Address } from '@solana/kit';
import { type AssetSymbol, ASSET, decodeEvents } from '@airbag/sdk';
import { Archivist, ARCHIVIST_MIGRATIONS, DEFAULT_ARCHIVIST, type CliArgs, type ProofResult, loadConfig, makeRuntime, sleep } from '@airbag/archivist-prover';

import { stringify } from '../util/json.js';
import { type CliEnv, cliEnv, fmtUsd, signerFrom } from './common.js';

export interface PayoutReport {
  rung: Address;
  rule: 'a' | 'b';
  printPublishTime: bigint;
  paid: { claim: Address; owner: Address; cover: bigint; destination: Address }[];
  txs: { label: string; status: string; signature?: string; size: number; cu?: number; slot?: bigint }[];
  /** Wall clock at confirmation minus the print's publish time (s). */
  latencyS: number;
  /** Block time of the payout transaction minus the print's publish time (s, 1 s resolution). */
  blockLatencyS?: number;
}

function proverEnv(env: CliEnv, args: CliArgs): Record<string, string | undefined> {
  const f = args.flags;
  const hermes = (f.hermes as string | undefined) ?? process.env.HERMES_URL ?? env.deployment?.oracleUrl;
  const key = process.env.HERMES_API_KEY ?? (env.deployment && hermes === env.deployment.oracleUrl ? 'localnet' : undefined);
  return {
    ...process.env,
    AIRBAG_CLUSTER: env.cluster,
    AIRBAG_RPC_URL: env.rpcUrl,
    AIRBAG_PROGRAM_IDS: JSON.stringify(env.ids),
    AIRBAG_USDC_MINT: env.usdcMint,
    HERMES_URL: hermes,
    HERMES_API_KEY: hermes ? key : undefined,
    // with a print service the mainnet scrape would only add prints from another signer set
    AIRBAG_SCRAPE: hermes && key ? 'false' : (process.env.AIRBAG_SCRAPE ?? 'true'),
    AIRBAG_PUSH_READS: env.cluster === 'mainnet' ? 'true' : 'false',
    AIRBAG_LOG_LEVEL: (f.verbose ? 'debug' : process.env.AIRBAG_LOG_LEVEL) ?? 'warn',
  };
}

export async function prove(args: CliArgs): Promise<number> {
  const f = args.flags;
  const dryRun = f['dry-run'] === true;
  const env = await cliEnv(args, { acts: !dryRun });
  const payer = await signerFrom(args, env, 'carol');
  const stateDir = join(env.stateDir, 'cli', payer.address);
  mkdirSync(stateDir, { recursive: true });
  const { cfg } = loadConfig({
    section: 'archivist',
    argv: ['once', ...(dryRun ? ['--dry-run'] : []), ...(f['i-understand-real-funds'] ? ['--i-understand-real-funds'] : [])],
    env: { ...proverEnv(env, args), AIRBAG_STATE_DIR: stateDir },
    defaultStateDir: stateDir,
  });
  const rt = makeRuntime(cfg, { svc: 'airbag-prove', migrations: ARCHIVIST_MIGRATIONS, payer, printPlans: dryRun });
  const out = (o: unknown) => process.stdout.write((f.json ? JSON.stringify(o, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) : stringify(o)) + '\n');
  try {
    const a = new Archivist(rt, { ...DEFAULT_ARCHIVIST, prewarmTables: false });
    const reports: PayoutReport[] = [];
    if (f.watch) {
      const timeoutMs = Number(f.timeout ?? 300) * 1000;
      const ac = new AbortController();
      const stopAt = Date.now() + timeoutMs;
      const intake = rt.intake.run(ac.signal, 500).catch(() => undefined);
      process.stderr.write(`[prove] watching ${cfg.assets.join(', ')} prints from ${cfg.prices.hermesUrl ?? 'the mainnet ledger scrape'} as ${payer.address} (timeout ${timeoutMs / 1000} s)\n`);
      let s = await a.snapshot();
      await a.discoverTables(s, true);
      let lastSnap = Date.now();
      while (Date.now() < stopAt) {
        if (Date.now() - lastSnap > 3_000) {
          s = await a.snapshot();
          lastSnap = Date.now();
        }
        const planned = a.prover.plan(s);
        if (planned.length) {
          s = await a.snapshot();
          const res = await a.prover.proveAll(s);
          for (const r of res) reports.push(await report(env, r));
          if (reports.some((r) => r.paid.length) && f['exit-after-proof']) break;
          s = await a.snapshot();
        }
        await sleep(250);
      }
      ac.abort();
      await intake;
    } else {
      const s = await a.snapshot();
      if (!s.openClaims.length) {
        out({ openClaims: 0, note: 'no open claims: nothing to prove' });
        return 0;
      }
      await gatherPrints(a, s.now, Number(f.since ?? 120), s.openClaims.map((c) => s.rungs.get(c.claim.rung)?.rung.asset).filter((x): x is number => x !== undefined));
      await a.discoverTables(s, true);
      const plans = a.prover.plan(s);
      if (!plans.length) {
        out({ openClaims: s.openClaims.length, printsHeld: Object.fromEntries(cfg.assets.map((x) => [x, rt.intake.book.size(x)])), note: 'no print in the window reaches an open claim’s barrier' });
        return 0;
      }
      for (const r of await a.prover.proveAll(s)) reports.push(await report(env, r));
    }
    out({ prover: payer.address, rpc: env.rpcUrl, cluster: env.cluster, dryRun, payouts: reports, planned: dryRun ? rt.sender.planned : undefined });
    return reports.some((r) => r.paid.length) || dryRun ? 0 : 1;
  } finally {
    rt.close();
  }
}

/** Fills the print book with every second of the last `sinceS` seconds (Hermes `at(t)`), or one scrape round. */
async function gatherPrints(a: Archivist, now: bigint, sinceS: number, assetIds: number[]): Promise<void> {
  const intake = a.rt.intake;
  const assets = [...new Set(assetIds)].map((id) => (Object.keys(ASSET) as AssetSymbol[]).find((k) => ASSET[k] === id)!).filter(Boolean);
  if (!intake.hermesActive) {
    await intake.poll(true);
    return;
  }
  for (const asset of assets) {
    const ts: bigint[] = [];
    for (let t = now - BigInt(sinceS); t <= now; t++) ts.push(t);
    for (let i = 0; i < ts.length; i += 16) await Promise.all(ts.slice(i, i + 16).map((t) => intake.atOrAfter(asset, t, 0n)));
  }
}

async function report(env: CliEnv, r: ProofResult): Promise<PayoutReport> {
  const confirmedAt = Date.now() / 1000;
  const paid: PayoutReport['paid'] = [];
  let blockTime: number | undefined;
  for (const o of r.outcomes) {
    if (o.status !== 'confirmed' || !o.result?.logs) continue;
    for (const e of decodeEvents(o.result.logs, env.ids)) {
      if (e.name !== 'ClaimPaid') continue;
      const d = e.data as { claim: Address; owner: Address; cover: bigint; destination: Address };
      paid.push({ claim: d.claim, owner: d.owner, cover: d.cover, destination: d.destination });
      if (o.signature && blockTime === undefined) {
        try {
          const t = await env.chain.rpc.getTransaction(o.signature as never, { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }).send();
          blockTime = t?.blockTime === undefined || t?.blockTime === null ? undefined : Number(t.blockTime);
        } catch {
          /* telemetry */
        }
      }
    }
  }
  const rep: PayoutReport = {
    rung: r.rung,
    rule: r.rule === 0 ? 'a' : 'b',
    printPublishTime: r.publishTime,
    paid,
    txs: r.outcomes.map((o) => ({ label: o.label, status: o.status, signature: o.signature, size: o.size, cu: o.result?.cu, slot: o.result?.slot })),
    latencyS: Math.round((confirmedAt - Number(r.publishTime)) * 10) / 10,
    blockLatencyS: blockTime === undefined ? undefined : blockTime - Number(r.publishTime),
  };
  process.stderr.write(`[prove] ${paid.length ? `PAID ${paid.length} claim(s), ${fmtUsd(paid.reduce((s, p) => s + p.cover, 0n))}` : 'no payout'} on rung ${r.rung} (rule ${rep.rule}, print @${r.publishTime}, ${rep.latencyS} s after publish)\n`);
  return rep;
}
