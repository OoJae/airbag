#!/usr/bin/env node
// Airbag end-to-end demo on a local solana-test-validator (docs/DEMO.md).
//
//   node scripts/demo/demo.mjs [--fresh] [--window-min 9] [--skip-settle] [--keep]
//
// What happens (every transaction is real, on the local validator, against the mainnet
// pm-AMM / Pyth receiver / Wormhole receiver bytecode at their mainnet addresses):
//   1. (--fresh) `airbag localnet up`: genesis, validator, localnet oracle, bootstrap, the
//      Recoverable-first grid created and seeded by the rung-factory keeper;
//   2. the rung-factory adds a short "demo cover" rung (BTC down, k 1.6, ends in ~9 min);
//   3. alice buys a $10 Hit Board claim (a year-end ladder level), bob buys $25 of cover
//      on the demo rung (wallet mode: attached cover is refused by the deploy build);
//   4. once bob's claim is armed (30 s), carol, a stranger with no role, starts
//      `airbag prove --watch` in her own process;
//   5. the localnet oracle prints a 3-second BTC wick through bob's barrier;
//   6. carol's CLI sees the signed print, posts it Full through rec2HHDD and calls
//      prove_touch: bob is paid $25 in his wallet; we time print publish → payout;
//   7. `airbag verify <payout tx>` re-checks the proof offline;
//   8. the archivist-prover keeper records the 5 checkpoints at T … T + 60 s and settles the
//      rung (no outcome argument anywhere); the factory final-locks and collects;
//   9. the indexer ingests the whole session and the dashboard API shows it.
// A JSON report with every signature, size, CU and timing goes to scripts/demo/.runs/<ts>/.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = join(REPO, 'cli/dist/main.js');
if (!existsSync(CLI)) {
  console.error('build first: pnpm -r build (or scripts/localnet/up.sh, which builds)');
  process.exit(1);
}
const L = await import(join(REPO, 'cli/dist/index.js'));
const { sdk } = L;

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : d;
};
const STATE = L.DEFAULT_STATE;
const RUN = join(REPO, 'scripts/demo/.runs', new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(RUN, { recursive: true });
const t0 = Date.now();
const report = { startedAt: new Date().toISOString(), steps: [], txs: [], timings: {}, checks: {} };
const el = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
const say = (m, extra) => {
  console.log(`${el()}  ${m}${extra ? '  ' + JSON.stringify(extra, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) : ''}`);
  report.steps.push({ t: (Date.now() - t0) / 1000, m, extra });
};
const usd = (b) => `$${(Number(b) / 1e6).toFixed(2)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const save = () => writeFileSync(join(RUN, 'report.json'), JSON.stringify(report, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1));
const cli = (args, o = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: REPO, ...o });

/**
 * A buy at the exact program price, retried while the pool sits outside the oracle
 * anchor's z-band. On a 9-minute window one second of BTC moves z by ~0.04 against a
 * band of 0.10, so the pool leaves the band between the rung-factory's re-anchors
 * (every 2 s); `buy_claim` refuses then (inPoolBand), by design.
 */
async function buyWithRetry(flags, tries = 30) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await L.buyOnce({ command: 'buy', positional: [], flags });
      if (r.ok) return { ...r, attempts: i + 1 };
      last = r.err;
    } catch (e) {
      last = String(e?.message ?? e);
      if (!/inPoolBand|PoolOutOfBand|PremiumAboveMax|StalePrint|not sellable/.test(last)) throw e;
    }
    await sleep(1500);
  }
  throw new Error(`buy failed after ${tries} attempts: ${String(last).slice(0, 400)}`);
}

async function main() {
  // ------------------------------------------------------------------ 1. localnet
  let dep;
  const alive = async () => {
    try {
      dep = L.readDeployment(STATE);
      return await L.rpcAlive(dep.rpcUrl);
    } catch {
      return false;
    }
  };
  if (flag('fresh') || !(await alive())) {
    say('starting a fresh localnet (scripts/localnet/up.sh): validator + oracle + bootstrap + grid');
    const t = Date.now();
    const r = spawnSync(process.execPath, [CLI, 'localnet', 'up'], { stdio: 'inherit', cwd: REPO });
    if (r.status !== 0) throw new Error('localnet up failed');
    report.timings.localnetUpS = (Date.now() - t) / 1000;
    dep = L.readDeployment(STATE);
  }
  const chain = new L.RpcChain(dep.rpcUrl, 'confirmed');
  const k = dep.keys;
  say('localnet', { rpc: dep.rpcUrl, oracle: dep.oracleUrl, genesis: dep.genesisHash, guardianSet: dep.localGuardianSet.index });
  const usdcOf = async (a) => {
    const [acc] = await chain.getAccounts([a]);
    return acc.exists ? new DataView(acc.data.buffer, acc.data.byteOffset).getBigUint64(64, true) : 0n;
  };
  report.balances0 = { alice: await usdcOf(dep.usdc.alice), bob: await usdcOf(dep.usdc.bob), carol: await usdcOf(dep.usdc.carol) };

  // ------------------------------------------------------------------ 2. the demo rung
  const windowMin = Number(opt('window-min', 9));
  const endTs = Math.ceil((Math.floor(Date.now() / 1000) + windowMin * 60) / 60) * 60;
  const grid = JSON.parse(readFileSync(join(REPO, 'scripts/localnet/grid.json'), 'utf8'));
  const sched = {
    ...grid,
    $comment: `demo run ${RUN}: the localnet grid plus one short BTC down cover rung ending ${new Date(endTs * 1000).toISOString()}`,
    // the weekend-cover shape (k 1.6, $1,000 seed, claims <= $25: FINDINGS_v2) on a 9-minute window;
    // $50 barrier rounding, because $250 is 0.4 % of BTC: more than k·σ̂·√τ over 9 minutes
    products: [...grid.products, { id: 'demo-btc-cover', class: 'cover', window: 'fixed', endIso: new Date(endTs * 1000).toISOString(), asset: 'BTC', direction: 'down', k: [1.6], seedUsd: 1000, claimCapUsd: 25 }],
    roundUsd: { ...grid.roundUsd, BTC: 50 },
    minRemainingS: 300,
    // the 9-minute demo rung needs the pool kept on its anchor every tick (one second of BTC moves z
    // by ~0.04 against a band of 0.10): the launch budget (an opportunistic step every 20 s, 30 per
    // rung per hour, keepers/rung-factory/src/budget.ts) left it outside the band for ~45 s and bob's
    // buy failed (2026-11-25). Demo-only caps, sized for 9 minutes at one step per 2 s tick.
    reanchorBudget: { ...grid.reanchorBudget, minIntervalS: 2, maxTxPerRung: 300, maxCuPerRung: 400_000_000, maxFeeLamportsPerRung: 3_000_000, maxFeeLamportsTotal: 10_000_000 },
  };
  const schedFile = join(RUN, 'schedule.json');
  writeFileSync(schedFile, JSON.stringify(sched, null, 1));
  await L.stopProc(STATE, 'archivist-prover'); // the keeper prover would race the stranger; it starts after the payout
  const fac = await L.startProc('rung-factory', { stateDir: STATE, args: ['run', '--schedule', schedFile], log: join(RUN, 'rung-factory.log') });
  say('rung-factory running the demo schedule', { pid: fac.pid, demoEnd: new Date(endTs * 1000).toISOString() });
  let demo;
  const tWait = Date.now();
  for (;;) {
    const s = await L.loadSnapshot(chain, { ids: dep.programIds, usdcMint: dep.usdcMint, assets: [0, 1] });
    const r = [...s.rungs.values()].find((x) => x.rung.asset === 1 && x.rung.direction === 0 && x.rung.endTs === BigInt(endTs) && x.rung.class === 0);
    if (r?.escrow && r.inventory) {
      const tables = await L.tablesOf(chain, [k.factory, k.keeper]);
      if (L.tableContaining(tables, sdk.rungAltAddresses(s.ctx, r.rk))) {
        demo = r;
        break;
      }
    }
    if (Date.now() - tWait > 300_000) throw new Error(`demo rung not created after 300 s; see ${fac.log}`);
    await sleep(2000);
  }
  report.timings.demoRungS = (Date.now() - tWait) / 1000;
  report.demoRung = { address: demo.address, barrierE8: demo.rung.barrierE8, endTs: demo.rung.endTs, seedPriceBps: demo.rung.seedPriceBps, market: demo.rung.market };
  say('demo rung live', { rung: demo.address, barrier: Number(demo.rung.barrierE8) / 1e8, seedOdds: `${demo.rung.seedPriceBps / 100}%`, endsIn: `${endTs - Math.floor(Date.now() / 1000)} s` });

  // ------------------------------------------------------------------ 3. buys
  const s = await L.loadSnapshot(chain, { ids: dep.programIds, usdcMint: dep.usdcMint, assets: [0, 1] });
  const ladders = [...s.rungs.values()].filter((r) => r.rung.class === 1 && r.rung.status === 1 && r.rung.asset === 1).sort((a, b) => a.rung.seedPriceBps - b.rung.seedPriceBps); // cheapest level first
  let aliceBuy;
  for (const r of ladders) {
    try {
      aliceBuy = await buyWithRetry({ rung: r.address, cover: '10', keypair: dep.keyFiles.alice }, 5);
      if (aliceBuy.ok) break;
    } catch (e) {
      say('ladder level not sellable now, trying the next', { rung: r.address, why: String(e).split('\n')[0].slice(0, 160) });
    }
  }
  if (!aliceBuy?.ok) throw new Error(`alice's Hit Board buy failed: ${aliceBuy?.err}`);
  report.txs.push({ what: 'alice buy_claim (Hit Board, $10)', ...aliceBuy });
  say(`alice bought a $10 Hit Board claim for ${usd(aliceBuy.premium)}`, { claim: aliceBuy.claim, rung: aliceBuy.rung, odds: `${Number(aliceBuy.dstarBps) / 100}%`, size: aliceBuy.size, cu: aliceBuy.cu, ms: aliceBuy.ms, attempts: aliceBuy.attempts });

  const bobBuy = await buyWithRetry({ rung: demo.address, cover: '25', keypair: dep.keyFiles.bob });
  if (!bobBuy.ok) throw new Error(`bob's cover buy failed: ${bobBuy.err}`);
  report.txs.push({ what: 'bob buy_claim (cover, $25)', ...bobBuy });
  say(`bob bought $25 of cover on the demo rung for ${usd(bobBuy.premium)}`, { claim: bobBuy.claim, odds: `${Number(bobBuy.dstarBps) / 100}%`, size: bobBuy.size, cu: bobBuy.cu, ms: bobBuy.ms, attempts: bobBuy.attempts, tableRootWaitMs: bobBuy.tableRootWaitMs });
  report.checks.attachedCover = 'not run: the deploy build of airbag_claims refuses attached mode (FeatureDisabled) and the localnet has no Phoenix exchange; see docs/DEMO.md';
  const bobUsdcAfterBuy = await usdcOf(dep.usdc.bob);

  // ------------------------------------------------------------------ 4. arm, then the stranger watches
  const [claimAcc] = await chain.getAccounts([bobBuy.claim]);
  const claim = sdk.claims.getClaimDecoder().decode(claimAcc.data);
  const armedAt = Number(claim.t0 + 30n);
  while ((await chain.now()) < BigInt(armedAt + 1)) await sleep(500);
  say('bob’s claim is armed (t0 + 30 s)', { t0: claim.t0 });
  const watchOut = [];
  const watcher = spawn(process.execPath, [CLI, 'prove', '--watch', '--exit-after-proof', '--timeout', '120', '--keypair', dep.keyFiles.carol, '--json'], { cwd: REPO, env: { ...process.env } });
  watcher.stdout.on('data', (d) => watchOut.push(d.toString()));
  let watchErr = '';
  watcher.stderr.on('data', (d) => {
    watchErr += d.toString();
    process.stdout.write(`        carol> ${d}`);
  });
  await sleep(4000);

  // ------------------------------------------------------------------ 5. the wick
  const st = await (await fetch(`${dep.oracleUrl}/state.json`)).json();
  const spot = st.latest.BTC;
  const barrier = Number(demo.rung.barrierE8) / 1e8;
  let inS = 3;
  while ((Math.floor(Date.now() / 1000) + inS) % 60 >= 57 || (Math.floor(Date.now() / 1000) + inS) % 60 <= 3) inS++; // keep the wick off a 60 s grid point (4σ breaker samples)
  const pct = ((barrier * (1 - 0.0025)) / spot - 1) * 100;
  const wick = await (await fetch(`${dep.oracleUrl}/admin/wick`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ asset: 'BTC', pct, inS, durationS: 3, label: 'demo wick' }) })).json();
  if (wick.error) throw new Error(`wick: ${wick.error}`);
  report.wick = { ...wick, spot, barrier, pct };
  say(`oracle wick scheduled: BTC ${spot.toFixed(2)} → ${(spot * (1 + pct / 100)).toFixed(2)} for 3 s (barrier ${barrier})`, { publishTimes: [wick.start, wick.end] });

  // ------------------------------------------------------------------ 6. the stranger's proof
  const code = await new Promise((r) => watcher.on('close', r));
  const outText = watchOut.join('');
  writeFileSync(join(RUN, 'prove.json'), outText);
  writeFileSync(join(RUN, 'prove.stderr.txt'), watchErr);
  const proof = JSON.parse(outText.trim().split('\n').pop());
  const payout = proof.payouts.find((p) => p.paid.some((c) => c.claim === bobBuy.claim));
  if (code !== 0 || !payout) throw new Error(`carol's prove did not pay bob (exit ${code}); see ${RUN}/prove.*`);
  for (const t of payout.txs) report.txs.push({ what: `carol ${t.label}`, ...t });
  report.timings.printToPayoutS = payout.latencyS;
  report.timings.printToPayoutBlockS = payout.blockLatencyS;
  report.timings.wickStartToPayoutS = payout.latencyS - (Number(payout.printPublishTime) - wick.start);
  const bobAfter = await usdcOf(dep.usdc.bob);
  report.checks.bobPaid = { before: bobUsdcAfterBuy, after: bobAfter, delta: bobAfter - bobUsdcAfterBuy };
  const [paidAcc] = await chain.getAccounts([bobBuy.claim]);
  const paidClaim = sdk.claims.getClaimDecoder().decode(paidAcc.data);
  report.checks.claimStatus = paidClaim.status;
  say(`PAID: bob +${usd(bobAfter - bobUsdcAfterBuy)} in his wallet, proven by carol (rule ${payout.rule}) ${payout.latencyS} s after the print was published`, {
    printPublishTime: payout.printPublishTime,
    blockLatencyS: payout.blockLatencyS,
    txs: payout.txs.map((t) => `${t.label} ${t.size} B ${t.cu} CU`),
  });
  if (bobAfter - bobUsdcAfterBuy !== 25_000_000n) throw new Error('bob was not paid exactly $25');
  save();

  // ------------------------------------------------------------------ 7. verify
  const paySig = payout.txs.find((t) => /prove_touch/.test(t.label) && t.status === 'confirmed')?.signature;
  const v = cli(['verify', paySig, '--json']);
  writeFileSync(join(RUN, 'verify.json'), v.stdout + v.stderr);
  let ver;
  try {
    ver = JSON.parse(v.stdout.trim().split('\n').pop());
  } catch {
    ver = { ok: false, raw: v.stdout + v.stderr };
  }
  report.checks.verify = { ok: ver.ok, summary: ver.summary };
  say(`airbag verify ${paySig.slice(0, 12)}…: ${ver.ok ? 'all checks pass' : 'FAILED'}`, ver.summary);

  if (flag('skip-settle')) return finish();
  // ------------------------------------------------------------------ 8. fixing + settlement by the keepers
  const arch = await L.startProc('archivist-prover', { stateDir: STATE, args: ['run'], log: join(RUN, 'archivist-prover.log') });
  say('archivist-prover keeper started (checkpoints, settlement, expiry)', { pid: arch.pid });
  const tSettle = Date.now();
  let settled;
  for (;;) {
    const [ra] = await chain.getAccounts([demo.address]);
    const r = sdk.rungs.getRungDecoder().decode(ra.data);
    if (r.status === 2) {
      settled = r;
      break;
    }
    const now = Number(await chain.now());
    if (now > endTs + 600) throw new Error(`rung not settled 10 min after T; see ${arch.log}`);
    await sleep(3000);
  }
  report.timings.settledAfterTS = Number(settled.settledAt) - endTs;
  report.checks.settlement = { outcome: settled.outcome, settleMode: settled.settleMode, settledAt: settled.settledAt };
  const [fx] = await chain.getAccounts([demo.rk.fixing]);
  const fixing = sdk.rungs.getFixingDecoder().decode(fx.data);
  report.fixing = fixing;
  say(`rung settled by the 5-checkpoint fixing ${report.timings.settledAfterTS} s after T: ${settled.outcome === 1 ? 'YES (closed at or below the barrier)' : 'NO (closed above the barrier)'}`, {
    settleMode: settled.settleMode,
    checkpoints: fixing.checkpoints.map((c) => ({ status: c.status, publishTime: c.publishTime, price: Number(c.price) * 10 ** c.exponent })),
  });
  // the factory collects the rung's tokens (claim_winnings) after resolution
  for (let i = 0; i < 40 && !report.checks.collected; i++) {
    for (const line of readFileSync(fac.log, 'utf8').split('\n')) {
      if (!line.includes('"tx confirmed"') || !line.includes(`collect ${demo.address} (claim_winnings)`)) continue;
      const j = JSON.parse(line);
      report.checks.collected = { signature: j.signature, cu: j.cu, size: j.size };
      report.txs.push({ what: 'rung-factory collect (claim_winnings)', ...report.checks.collected });
    }
    if (!report.checks.collected) await sleep(3000);
  }
  say('rung-factory collected after resolution', report.checks.collected ?? { note: 'no collect seen within 120 s' });
  return finish();
}

async function finish() {
  // ------------------------------------------------------------------ 9. indexer + dashboard
  const dep = L.readDeployment(STATE);
  const port = 8790;
  const team = [dep.keys.admin, dep.keys.factory, dep.keys.keeper, dep.keys.prover, dep.keys.oracle, dep.keys.deployer].join(',');
  const idx = await L.startProc('indexer', {
    stateDir: STATE,
    args: ['run', '--db', join(RUN, 'indexer.sqlite'), '--port', String(port)],
    env: { AIRBAG_INDEXER_RPS: '40', AIRBAG_TEAM_WALLETS: team, AIRBAG_INDEXER_POLL_MS: '1000', AIRBAG_INDEXER_BACKFILL_PAGES: '20' },
    log: join(RUN, 'indexer.log'),
  });
  let dash;
  const tIdx = Date.now();
  for (let i = 0; i < 60; i++) {
    await sleep(2000);
    try {
      dash = await (await fetch(`http://127.0.0.1:${port}/v1/dashboard`)).json();
      const a = dash?.asOf;
      // caught up: something paid is indexed, nothing queued, within a few slots of the tip
      if (dash?.claims?.byStatus?.paid >= 1 && a && a.pendingProcessing === 0 && a.queue?.due === 0 && a.lagSlots <= 10) break;
    } catch {
      /* not up yet */
    }
  }
  report.timings.indexerCatchUpS = (Date.now() - tIdx) / 1000;
  const payouts = await (await fetch(`http://127.0.0.1:${port}/v1/payouts`)).json().catch(() => null);
  writeFileSync(join(RUN, 'dashboard.json'), JSON.stringify({ dashboard: dash, payouts }, null, 1));
  report.dashboard = dash;
  report.indexerPayouts = payouts;
  say('indexer dashboard', {
    url: `http://127.0.0.1:${port}/v1/dashboard`,
    claims: dash?.claims?.byStatus,
    payoutLatencyS: dash?.latency?.seconds,
    reserve: dash?.vault?.reserveUsdc,
    coverage: dash?.vault?.coverage,
    unexplainedReserve: dash?.vault?.reconcile?.unexplained,
    pmAmm: dash?.pmAmm && { feePayingUsdc: dash.pmAmm.fee_paying_usdc, outsideWallets: dash.pmAmm.outside_wallets, daoFees: dash.pmAmm.fees?.pm_dao },
    file: join(RUN, 'dashboard.json'),
  });
  if (!flag('keep')) {
    await L.stopProc(STATE, 'indexer');
  }
  report.finishedAt = new Date().toISOString();
  report.totalS = (Date.now() - t0) / 1000;
  save();
  say(`done in ${report.totalS.toFixed(0)} s; report ${join(RUN, 'report.json')}`);
}

main().catch((e) => {
  report.error = String(e?.stack ?? e);
  save();
  console.error(`\nDEMO FAILED: ${e?.message ?? e}\nreport: ${join(RUN, 'report.json')}`);
  process.exit(1);
});
