/**
 * `airbag devnet <keys|pins|fund|mint|bootstrap|tables|faucet|status|pusher|env|rehearse|mirror-measure>`
 * (docs/DEVNET.md). Shared flags: --rpc URL (default https://api.devnet.solana.com,
 * or AIRBAG_DEVNET_RPC_URL), --keys-dir DIR (default keys/devnet), --manifest FILE
 * (default app/public/deployments/devnet.json), --json, --dry-run (build, sign and
 * size every transaction, send nothing), --simulate (with --dry-run: also simulate,
 * read-only), --allow-local (the rehearsal's local validator only).
 *
 * Nothing here prints a secret: keys are reported by public key only.
 */
import { type Address, address } from '@solana/kit';
import { type AssetSymbol, HermesClient, PLACEHOLDER_IDS, PM_AMM_PROTOCOL_DAO, airbagContext, ata, rungs as rungsGen, vault as vaultGen } from '@airbag/sdk';
import { type CliArgs, PrintMirror, serveMirror } from '@airbag/archivist-prover/kit';

import { bootstrap, type TxRecord } from '../localnet/bootstrap.js';
import { stageTables, tablesSummary } from '../tables/commands.js';
import { resolveTables } from '../tables/tables.js';
import { DEVNET_ENV, writeDevnetEnv } from './envfile.js';
import { type DevnetOptions, devnetChain, devnetOptions, print, readManifestFile, rpcLabel, updateManifestFile } from './env.js';
import { CREATABLE, DEVNET_ROLES, type DevnetRole, ensureDevnetKeys, loadDevnetKeys } from './keys.js';
import { readDevnetPins } from './pins.js';
import { deployBudget, programStates } from './programs.js';
import { mirrorEnv, runMirrorPusher, runPusher } from './pusher.js';
import { FAUCET_MAX_USD, SOL, SOL_TARGETS, TEST_MINT, USD, ensureTestMint, faucetMint, fundPlan, fundRoles, mintStatus, parseFaucetAmount, tokenBalance } from './setup.js';

export const DEVNET_HELP = `airbag devnet <command> [--rpc URL] [--keys-dir DIR] [--manifest FILE] [--json]   (docs/DEVNET.md)
  keys                      create the missing role keys in keys/devnet (never the deployer; public keys only)
  pins [--write]            read every pinned dependency's ProgramData on devnet, verify the pm-AMM, Pyth and
                            Wormhole ELFs and oracle accounts against mainnet; refuses (exit 1) on a mismatch;
                            --write records the pins in the manifest
  fund [--dry-run]          top up the roles and the pm-AMM rent PDAs from the deployer (SOL targets in docs/DEVNET.md)
  mint [--team USD] [--no-metadata] [--dry-run]
                            the test collateral dUSDC (6 decimals, authority admin) + metadata, the pm-AMM DAO fee
                            account for it, the role token accounts and the team capital (default $10,000)
  bootstrap [--deposit USD] [--tables calibrated|suite|FILE] [--dry-run] [--simulate]
                            fund + the staged bootstrap with devnet pins, dUSDC, timelock/re-pin 0 (devnet-feature
                            rungs build), PolicyParams::DEFAULT, VaultParams::recoverable_first (deposit $8,000) and
                            tables v1 = the calibrated tables/launch-v2.json (format v2, docs/TABLES.md); writes the
                            manifest (status deployed) and scripts/devnet/.env.devnet
  tables [--tables calibrated|suite|FILE] [--version N] [--activate] [--dry-run] [--simulate]
                            an already-bootstrapped deployment: stage the table, update_tables(N = active + 1),
                            and with --activate activate_tables once the timelock allows (0 on devnet)
  faucet <wallet> [amount ≤ ${FAUCET_MAX_USD}] [--dry-run]
                            the tester's dUSDC account + amount (default 100), signed by the admin
  status                    manifest, programs deployed and = local .so hashes, pins vs chain, balances, budget
  budget                    the SOL to fund, from the local .so sizes and the fund targets (no RPC)
  pusher [--every 3] [--assets BTC,SOL] [--rounds N] [--dry-run]
                            keep the manifest's print accounts fresh from Hermes (HERMES_API_KEY required)
  pusher --source mirror [--assets BTC,SOL] [--rounds N] [--serve 127.0.0.1:8789|off] [--dry-run]
                            no Hermes key: re-post mainnet's ~5 s Pyth Pro push prints as they land (MAINNET_RPC_URL,
                            MAINNET_WS_URL; or AIRBAG_PRINT_SOURCE=mirror) and serve them to the keepers (AIRBAG_MIRROR_URL)
  mirror-measure [--minutes 10] [--assets BTC,SOL] [--rpc-port 18899] [--out FILE]
                            the mirror's latency into a throwaway local validator (real rec2HHDD + router set): nothing public
  env                       (re)write scripts/devnet/.env.devnet (keeps a HERMES_API_KEY value already there)
  rehearse [--keep] [--grid-s 240]
                            the whole flow on a local devnet-shaped validator (devnet slots, no USDC): nothing public`;

const usd = (b: bigint) => `${(Number(b) / 1e6).toLocaleString('en-US')} ${TEST_MINT.symbol}`;
const sol = (l: bigint) => Number(l) / 1e9;

/** Roles written into the manifest (public keys of the signing roles). */
const MANIFEST_ROLES: DevnetRole[] = ['deployer', 'admin', 'guardian', 'factory', 'keeper', 'treasury', 'prover', 'pusher'];

async function devnetContext(mint: Address) {
  return airbagContext({ ids: PLACEHOLDER_IDS, usdcMint: mint });
}

export async function devnetKeys(o: DevnetOptions): Promise<number> {
  const r = await ensureDevnetKeys(o.keysDir, { create: true });
  const m = updateManifestFile(o.manifestPath, {
    usdcMint: r.addresses['usdc-mint'] ?? null,
    collateral: { symbol: TEST_MINT.symbol, decimals: TEST_MINT.decimals, test: true },
    printAccounts: { ...(r.addresses['print-BTC'] ? { BTC: r.addresses['print-BTC'] } : {}), ...(r.addresses['print-SOL'] ? { SOL: r.addresses['print-SOL'] } : {}) },
    roles: Object.fromEntries(MANIFEST_ROLES.filter((x) => r.addresses[x]).map((x) => [x, r.addresses[x]!])),
  });
  print(o, {
    keysDir: r.dir,
    created: r.created,
    existing: r.existing,
    missing: r.missing,
    addresses: r.addresses,
    roles: Object.fromEntries(Object.entries(DEVNET_ROLES).map(([k, v]) => [k, v])),
    manifest: { path: o.manifestPath, usdcMint: m.usdcMint, printAccounts: m.printAccounts },
    next: r.missing.includes('deployer') ? `create ${o.keysDir}/deployer.json first (docs/DEVNET.md §2)` : 'fund the deployer, then scripts/devnet/build-v3.sh and scripts/devnet/deploy.md',
  });
  return r.missing.length ? 1 : 0;
}

export async function devnetPins(o: DevnetOptions, write: boolean): Promise<number> {
  const { chain, local } = await devnetChain(o);
  const r = await readDevnetPins(chain, { rpcLabel: rpcLabel(o.rpcUrl) });
  const pinsView = {
    pmAmmSlot: r.pins.pmAmmSlot,
    pmAmmElfSha256: r.pins.pmAmmElfSha256,
    receivers: [r.pins.pins[0].program, r.pins.pins[1].program],
    pins: r.pins.pins.map((p) => ({ name: p.name, program: p.program, slot: p.slot, ...(p.note ? { note: p.note } : {}) })),
  };
  print(o, { ok: r.ok, cluster: local ? 'local rehearsal' : 'devnet', checks: r.checks.map((c) => ({ key: c.key, status: c.status, slot: c.slot, authority: c.authority, detail: c.detail })), oracleAccounts: r.oracleAccounts, wouldConfigure: pinsView, refusals: r.refusals });
  if (!r.ok) {
    process.stderr.write(`airbag devnet pins: REFUSED (${r.refusals.length}): ${r.refusals.join('; ')}\n`);
    return 1;
  }
  if (write) {
    updateManifestFile(o.manifestPath, { pins: r.pins }, o.rpcUrl);
    o.log('pins written to the manifest', { manifest: o.manifestPath });
  }
  return 0;
}

export async function devnetFund(o: DevnetOptions): Promise<TxRecord[]> {
  const { chain } = await devnetChain(o);
  const k = await loadDevnetKeys(o.keysDir, ['deployer', 'admin', 'guardian', 'factory', 'keeper', 'prover', 'pusher', 'usdc-mint']);
  const ctx = await devnetContext(k['usdc-mint'].address);
  const plan = await fundPlan(chain, k, ctx);
  o.log('SOL targets', { plan: plan.map((p) => ({ target: p.target, address: p.address, balance: sol(p.balance), want: sol(p.want), topUp: sol(p.topUp) })) });
  return fundRoles({ chain, dryRun: o.dryRun, simulate: o.simulate, log: o.log, deployer: k.deployer, plan });
}

export async function devnetMint(o: DevnetOptions, teamUsd: number, metadata: boolean): Promise<number> {
  const { chain } = await devnetChain(o);
  const k = await loadDevnetKeys(o.keysDir, ['deployer', 'admin', 'treasury', 'prover', 'keeper', 'factory', 'usdc-mint']);
  const ctx = await devnetContext(k['usdc-mint'].address);
  const { records, before } = await ensureTestMint({ chain, dryRun: o.dryRun, simulate: o.simulate, log: o.log, keys: k, ctx, teamCapital: BigInt(Math.round(teamUsd)) * USD, metadata });
  const after = o.dryRun ? before : await mintStatus(chain, ctx.usdcMint, k.admin.address, ctx);
  if (!o.dryRun) updateManifestFile(o.manifestPath, { usdcMint: ctx.usdcMint, collateral: { symbol: TEST_MINT.symbol, decimals: TEST_MINT.decimals, test: true } }, o.rpcUrl);
  print(o, { dryRun: o.dryRun, mint: ctx.usdcMint, authority: after.authority, decimals: after.decimals, supply: after.supply, metadata: after.metadata, daoFeeAccount: { ...after.daoFeeAccount, owner: PM_AMM_PROTOCOL_DAO }, adminBalance: usd(after.adminBalance), txs: records });
  return 0;
}

export async function devnetBootstrap(o: DevnetOptions, depositUsd: number, tablesSpec?: string): Promise<number> {
  const tables = resolveTables(tablesSpec, 'calibrated');
  const { chain, local } = await devnetChain(o);
  const k = await loadDevnetKeys(o.keysDir);
  const manifest = readManifestFile(o.manifestPath);
  const ctx = await devnetContext(k['usdc-mint'].address);
  const deposit = BigInt(Math.round(depositUsd)) * USD;

  // 0. preconditions: pins recorded and unchanged, our programs deployed by the deployer, dUSDC ready.
  //    A dry run reports them as warnings and still plans every transaction (review before deploying).
  const problems: string[] = [];
  if (!manifest.pins) throw new Error(`no pins in ${o.manifestPath}: run \`airbag devnet pins --write\` first`);
  const live = await readDevnetPins(chain, { rpcLabel: rpcLabel(o.rpcUrl) });
  if (!live.ok) throw new Error(`pins check refused: ${live.refusals.join('; ')}`);
  const drift = [{ name: 'pmAmm', a: manifest.pins.pmAmmSlot, b: live.pins.pmAmmSlot }, ...manifest.pins.pins.map((p, i) => ({ name: p.name, a: p.slot, b: live.pins.pins[i].slot }))].filter((x) => x.a !== x.b);
  if (drift.length) throw new Error(`a pinned program was redeployed since \`devnet pins --write\`: ${drift.map((d) => `${d.name} ${d.a} → ${d.b}`).join(', ')}; re-run \`airbag devnet pins --write\` and review`);
  const progs = await programStates(chain, ctx.ids);
  for (const p of progs) {
    if (!p.deployed) problems.push(`airbag_${p.name} (${p.id}) is not deployed on this cluster: scripts/devnet/deploy.md`);
    else if (p.authority !== k.deployer.address) problems.push(`airbag_${p.name} upgrade authority is ${p.authority}, not the deployer ${k.deployer.address}: initialize_config / initialize_vault would refuse`);
    if (p.name === 'rungs' && p.isDeployBuild) problems.push('airbag_rungs on-chain is the mainnet deploy build (72 h timelock floor): deploy the devnet-feature build (scripts/devnet/build-v3.sh, scripts/devnet/deploy.md)');
    if (p.matchesLocal === false) o.log(`WARNING airbag_${p.name} on-chain bytes differ from ${p.local.path}`, { onchain: p.onchainSha256, local: p.local.sha256 });
  }
  const ms = await mintStatus(chain, ctx.usdcMint, k.admin.address, ctx);
  if (!ms.exists || !ms.daoFeeAccount.exists) problems.push('the test mint or its pm-AMM DAO fee account is missing: run `airbag devnet mint` first');
  else if (ms.authority !== k.admin.address) problems.push(`mint authority is ${ms.authority}, not the admin`);
  if (ms.teamDeposited === 0n && ms.adminBalance < deposit) problems.push(`the admin holds ${usd(ms.adminBalance)}, the team deposit needs ${usd(deposit)}: run \`airbag devnet mint --team ${depositUsd}\``);
  if (problems.length && !o.dryRun) throw new Error(`not ready to bootstrap:\n- ${problems.join('\n- ')}`);
  for (const p of problems) o.log(`WARNING (dry run continues) ${p}`);

  // 1. SOL for the roles and the rent-paying PDAs
  const records: TxRecord[] = [];
  const plan = await fundPlan(chain, k, ctx, { threshold: 0.5 });
  records.push(...(await fundRoles({ chain, dryRun: o.dryRun, simulate: o.simulate, log: o.log, deployer: k.deployer, plan })));
  if (o.dryRun && plan.some((p) => p.topUp > 0n)) o.log('dry run: roles are not funded yet, so a simulation of the admin steps may fail on the fee payer');

  // 2. the staged bootstrap: devnet pins, dUSDC, PolicyParams::DEFAULT, timelock/re-pin 0 (devnet-feature rungs), vault 72 h,
  //    tables v1 = the calibrated launch table unless --tables says otherwise (docs/TABLES.md)
  o.log('tables v1', { source: tables.source, paramsSha256: tables.sha256 });
  records.push(
    ...(await bootstrap({
      chain,
      ctx,
      keys: { deployer: k.deployer, admin: k.admin, guardian: k.guardian, factory: k.factory, keeper: k.keeper, treasuryOwner: k.treasury },
      deposit,
      pins: manifest.pins,
      tables: tables.params,
      timelockS: 0n,
      repinDelayS: 0n,
      dryRun: o.dryRun,
      simulate: o.simulate,
      log: o.log,
    })),
  );
  if (o.dryRun) {
    print(o, { dryRun: true, txs: records, wouldRefuse: problems, note: 'nothing was sent; re-run without --dry-run to send' });
    return 0;
  }

  // 3. verify, then publish the manifest and the keepers' env
  const [cfgInfo, vaultInfo] = await chain.getAccounts([ctx.keys.config, ctx.keys.vault]);
  const cfg = rungsGen.getConfigDecoder().decode(cfgInfo.data);
  const v = vaultGen.getVaultDecoder().decode(vaultInfo.data);
  if (cfg.usdcMint !== ctx.usdcMint || v.usdcMint !== ctx.usdcMint) throw new Error(`Config/Vault mint ${cfg.usdcMint}/${v.usdcMint} is not ${ctx.usdcMint}`);
  const roles = Object.fromEntries(MANIFEST_ROLES.map((r) => [r, k[r].address]));
  updateManifestFile(
    o.manifestPath,
    {
      status: 'deployed',
      note: `Airbag on devnet${local ? ' (LOCAL REHEARSAL)' : ''}: collateral is the team's test token ${TEST_MINT.symbol} (not USDC; airbag devnet faucet / the app's faucet), config timelock 0 (devnet-feature airbag_rungs), Pyth prints: signed mainnet prints (the Hermes-free mirror of Pyth Pro push feeds, or Hermes with a key) posted Full through rec2HHDD. Phoenix is mainnet-only: attached cover and Open + Airbag are off.`,
      programs: ctx.ids,
      usdcMint: ctx.usdcMint,
      collateral: { symbol: TEST_MINT.symbol, decimals: TEST_MINT.decimals, test: true },
      printAccounts: { BTC: k['print-BTC'].address, SOL: k['print-SOL'].address },
      roles,
    },
    o.rpcUrl,
  );
  writeDevnetEnv(local ? o.manifestPath.replace(/[^/]+$/, '.env.devnet') : DEVNET_ENV, { keysDir: o.keysDir, manifestPath: o.manifestPath, rpcUrl: o.rpcUrl, teamWallets: MANIFEST_ROLES.map((r) => k[r].address) });
  print(o, {
    ok: true,
    txs: records.map((r) => ({ label: r.label, signature: r.signature, size: r.size, cu: r.cu })),
    config: { usdcMint: cfg.usdcMint, pmAmmSlot: cfg.params.pmAmmSlot, timelockS: cfg.params.timelockS, activeTablesVersion: cfg.activeTablesVersion, salesPaused: cfg.salesPaused },
    tables: { source: tables.source, paramsSha256: tables.sha256 },
    vault: { usdcMint: v.usdcMint, teamDeposits: usd(v.teamDeposits), timelockS: v.params.timelockS },
    manifest: o.manifestPath,
    env: local ? undefined : DEVNET_ENV,
    next: 'start the pusher, the keepers and the indexer: docs/DEVNET.md §7–9',
  });
  return 0;
}

/**
 * `airbag devnet tables`: roll a (new) table onto an already-bootstrapped deployment: stage it,
 * `update_tables(active + 1)` and, with --activate, `activate_tables` (timelock 0 on the
 * devnet-feature build). Refuses a table `validate_tables` would refuse before sending anything.
 */
export async function devnetTables(o: DevnetOptions, f: CliArgs['flags']): Promise<number> {
  const tables = resolveTables(f.tables as string | undefined, 'calibrated');
  const { chain } = await devnetChain(o);
  const k = await loadDevnetKeys(o.keysDir, ['admin', 'usdc-mint']);
  const ctx = await devnetContext(k['usdc-mint'].address);
  const r = await stageTables({ chain, ctx, admin: k.admin, tables, version: f.version !== undefined ? Number(f.version) : undefined, activate: f.activate === true, dryRun: o.dryRun, simulate: o.simulate, log: o.log });
  print(o, { dryRun: o.dryRun, tables: tablesSummary(tables), version: r.version, account: r.tables, activeBefore: r.activeBefore, activeAfter: r.activeAfter, activatesAt: r.activatesAt, effectiveActivatesAt: r.effectiveActivatesAt, status: r.status, txs: r.txs });
  return 0;
}

export async function devnetFaucet(o: DevnetOptions, wallet: string | undefined, amountArg: string | undefined): Promise<number> {
  if (!wallet) throw new Error('usage: airbag devnet faucet <wallet> [amount ≤ 1000]');
  const owner = address(wallet);
  const amount = parseFaucetAmount(amountArg);
  const { chain } = await devnetChain(o);
  const k = await loadDevnetKeys(o.keysDir, ['admin', 'usdc-mint']);
  const mint = k['usdc-mint'].address;
  const before = (await tokenBalance(chain, owner, mint)) ?? 0n;
  const rec = await faucetMint({ chain, dryRun: o.dryRun, simulate: o.simulate, log: o.log, admin: k.admin, mint, wallet: owner, amount });
  const after = o.dryRun ? before : ((await tokenBalance(chain, owner, mint)) ?? 0n);
  print(o, { dryRun: o.dryRun, wallet: owner, account: await ata(owner, mint), mint, amount: usd(amount), balanceBefore: usd(before), balanceAfter: usd(after), tx: rec });
  return 0;
}

/** The SOL a devnet deployment needs, from the local .so sizes and the fund targets (no RPC). */
export function budgetReport() {
  const budget = deployBudget();
  const ops = Object.values(SOL_TARGETS).reduce((a, b) => a + b, 0n);
  return {
    programRentSol: sol(budget.totalLamports),
    programs: budget.programs.map((p) => ({ name: p.name, so: p.so, bytes: p.bytes, rentSol: sol(p.lamports) })),
    operationsSol: sol(ops),
    operations: Object.fromEntries(Object.entries(SOL_TARGETS).map(([k, v]) => [k, sol(v)])),
    totalSol: sol(budget.totalLamports + ops),
    note: 'program rent = (len + 128) × 6,960 lamports for ProgramData (45 B + ELF, max-len = the .so) and the Program account (36 B), returned by `solana program close`; operations = the `devnet fund` targets (docs/DEVNET.md §1); plus deploy fees (~0.02 SOL) and a margin',
  };
}

export async function devnetStatus(o: DevnetOptions): Promise<number> {
  const manifest = readManifestFile(o.manifestPath);
  const out: Record<string, unknown> = {
    manifest: { path: o.manifestPath, status: manifest.status, usdcMint: manifest.usdcMint, collateral: manifest.collateral, printAccounts: manifest.printAccounts, updatedAt: manifest.updatedAt },
    budget: budgetReport(),
  };
  const { chain, local } = await devnetChain(o);
  out.cluster = local ? 'local rehearsal' : 'devnet';
  out.programs = (await programStates(chain)).map((p) => ({ name: p.name, id: p.id, deployed: p.deployed, slot: p.slot, authority: p.authority, matchesLocal: p.matchesLocal, local: p.local, onchainSha256: p.onchainSha256, ...(p.name === 'rungs' ? { isMainnetDeployBuild: p.isDeployBuild } : {}) }));
  if (manifest.pins) {
    const live = await chain.getAccounts([manifest.pins.pins[0].programData]); // cheap liveness read; the full check is `devnet pins`
    out.pins = { pmAmmSlot: manifest.pins.pmAmmSlot, checkedAt: manifest.pins.checkedAt, recCoreReadable: live[0].exists, recheck: 'airbag devnet pins' };
  }
  const k = await ensureDevnetKeys(o.keysDir, { create: false });
  const balances: Record<string, unknown> = {};
  for (const [r, a] of Object.entries(k.addresses)) if (!r.startsWith('print-') && r !== 'usdc-mint') balances[r] = sol(await chain.balance(a));
  out.keys = { dir: o.keysDir, missing: k.missing };
  out.solBalances = balances;
  const mint = k.addresses['usdc-mint'];
  if (mint) {
    const ctx = await devnetContext(mint);
    balances.marketAuthority = sol(await chain.balance(ctx.keys.marketAuthority));
    balances.vaultAuthority = sol(await chain.balance(ctx.keys.vaultAuthority));
    const ms = await mintStatus(chain, mint, k.addresses.admin ?? mint, ctx);
    const [cfgInfo, reserve, prints] = [(await chain.getAccounts([ctx.keys.config]))[0], await chain.getAccounts([ctx.keys.reserve]), await chain.getAccounts(Object.values(manifest.printAccounts))];
    out.collateral = { mint, exists: ms.exists, authority: ms.authority, supply: ms.supply === undefined ? undefined : usd(ms.supply), metadata: ms.metadata, daoFeeAccount: ms.daoFeeAccount, admin: usd(ms.adminBalance), teamDeposited: usd(ms.teamDeposited), reserve: reserve[0].exists ? usd((await tokenBalance(chain, ctx.keys.vaultAuthority, mint)) ?? 0n) : null };
    if (cfgInfo.exists) {
      const cfg = rungsGen.getConfigDecoder().decode(cfgInfo.data);
      out.config = { usdcMint: cfg.usdcMint, pmAmmSlot: cfg.params.pmAmmSlot, pins: cfg.params.pins.map((p) => p.slot), timelockS: cfg.params.timelockS, activeTablesVersion: cfg.activeTablesVersion, salesPaused: cfg.salesPaused };
    } else out.config = 'not initialized';
    out.printAccounts = Object.fromEntries(Object.keys(manifest.printAccounts).map((a, i) => [a, prints[i].exists ? 'exists' : 'not posted yet']));
  }
  print(o, out);
  return 0;
}

export async function devnetPusher(o: DevnetOptions, f: CliArgs['flags']): Promise<number> {
  const source = String(f.source ?? process.env.AIRBAG_PRINT_SOURCE ?? 'hermes').trim().toLowerCase();
  if (source === 'mirror') return devnetMirrorPusher(o, f);
  if (source !== 'hermes' && source !== '') throw new Error(`unknown print source "${source}" (hermes or mirror)`);
  const hermesKey = process.env.HERMES_API_KEY?.trim();
  const hermesUrl = (f.hermes as string | undefined) ?? process.env.HERMES_URL;
  const { chain, local } = await devnetChain(o);
  if (!local && (!hermesKey || hermesKey === 'localnet'))
    throw new Error('refusing to start the devnet pusher without HERMES_API_KEY (devnet push feeds are stale; docs/DEVNET.md "Hermes"). Without a key, `--source mirror` (or AIRBAG_PRINT_SOURCE=mirror) re-posts mainnet\'s ~5 s Pyth Pro push prints instead (docs/DEVNET.md §8)');
  const assets = String(f.assets ?? 'BTC,SOL').split(',').map((s) => s.trim().toUpperCase()) as AssetSymbol[];
  const k = await loadDevnetKeys(o.keysDir, ['pusher', ...assets.map((a) => `print-${a}` as DevnetRole)]);
  const accounts = Object.fromEntries(assets.map((a) => [a, k[`print-${a}` as DevnetRole]]));
  const ac = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => ac.abort());
  const everyS = Number(f.every ?? 3);
  if (!(everyS >= 1)) throw new Error('--every must be ≥ 1 s');
  o.log('pusher starting', { rpc: rpcLabel(o.rpcUrl), hermes: hermesUrl ?? 'https://hermes.pyth.network', everyS, assets, payer: k.pusher.address, accounts: Object.fromEntries(assets.map((a) => [a, accounts[a].address])), estSolPerDay: (assets.length * 5_000 * (86_400 / everyS)) / 1e9 });
  const recs = await runPusher({ chain, hermes: new HermesClient({ baseUrl: hermesUrl, apiKey: hermesKey }), payer: k.pusher, accounts, everyS, dryRun: o.dryRun, rounds: f.rounds ? Number(f.rounds) : undefined, signal: ac.signal, log: o.log });
  if (f.rounds) print(o, { posts: recs });
  return recs.some((r) => !r.ok) && f.rounds ? 1 : 0;
}

/** `devnet pusher --source mirror`: the Hermes-free pusher, and the relay the keepers subscribe to. */
async function devnetMirrorPusher(o: DevnetOptions, f: CliArgs['flags']): Promise<number> {
  const { chain } = await devnetChain(o);
  const assets = String(f.assets ?? 'BTC,SOL').split(',').map((s) => s.trim().toUpperCase()) as AssetSymbol[];
  const k = await loadDevnetKeys(o.keysDir, ['pusher', ...assets.map((a) => `print-${a}` as DevnetRole)]);
  const accounts = Object.fromEntries(assets.map((a) => [a, k[`print-${a}` as DevnetRole]]));
  const ac = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => ac.abort());
  const m = mirrorEnv();
  const mirror = new PrintMirror({ assets, ...m }, (level, msg, extra) => level !== 'debug' && o.log(msg, extra));
  // the relay the keepers subscribe to (AIRBAG_MIRROR_URL); `[::]:8789` for a private network between containers
  const serve = f.serve === undefined || f.serve === true ? (process.env.AIRBAG_MIRROR_SERVE ?? '127.0.0.1:8789') : String(f.serve);
  let server: Awaited<ReturnType<typeof serveMirror>> | undefined;
  if (serve !== 'off' && serve !== 'false') {
    const i = serve.lastIndexOf(':');
    const host = serve.slice(0, i).replace(/^\[(.*)\]$/, '$1') || '127.0.0.1';
    server = await serveMirror(mirror, { host, port: Number(serve.slice(i + 1)), assets }, (_l, msg, extra) => o.log(msg, extra));
  }
  o.log('pusher starting (mirror)', { rpc: rpcLabel(o.rpcUrl), mainnet: rpcLabel(m.rpcUrl), websocket: Boolean(m.wsUrl), relay: server ? `http://${serve}` : 'off', assets, payer: k.pusher.address, accounts: Object.fromEntries(assets.map((a) => [a, accounts[a].address])), estSolPerDay: (assets.length * 5_000 * (86_400 / 5)) / 1e9 });
  try {
    const noConfirm = ['1', 'true', 'yes'].includes(String(process.env.AIRBAG_PUSHER_NO_CONFIRM ?? '').toLowerCase());
    const recs = await runMirrorPusher({ chain, mirror, payer: k.pusher, accounts, dryRun: o.dryRun, posts: f.rounds ? Number(f.rounds) : undefined, signal: ac.signal, log: o.log, noConfirm });
    if (f.rounds) print(o, { posts: recs, mirror: mirror.stats() });
    return recs.some((r) => !r.ok) && f.rounds ? 1 : 0;
  } finally {
    server?.close();
  }
}

export async function devnetEnv(o: DevnetOptions): Promise<number> {
  const k = await loadDevnetKeys(o.keysDir, MANIFEST_ROLES);
  writeDevnetEnv(DEVNET_ENV, { keysDir: o.keysDir, manifestPath: o.manifestPath, rpcUrl: o.rpcUrl, teamWallets: MANIFEST_ROLES.map((r) => k[r].address) });
  print(o, { written: DEVNET_ENV });
  return 0;
}

export async function devnetMain(args: CliArgs): Promise<number> {
  const sub = args.positional[0] ?? 'help';
  const f = args.flags;
  const o = devnetOptions(args);
  switch (sub) {
    case 'keys':
      return devnetKeys(o);
    case 'pins':
      return devnetPins(o, f.write === true);
    case 'fund':
      print(o, { dryRun: o.dryRun, txs: await devnetFund(o) });
      return 0;
    case 'mint':
      return devnetMint(o, Number(f.team ?? 10_000), f['no-metadata'] !== true);
    case 'bootstrap':
      return devnetBootstrap(o, Number(f.deposit ?? 8_000), f.tables as string | undefined);
    case 'tables':
      return devnetTables(o, f);
    case 'faucet':
      return devnetFaucet(o, args.positional[1], args.positional[2] ?? (f.amount as string | undefined));
    case 'status':
      return devnetStatus(o);
    case 'budget':
      print(o, budgetReport());
      return 0;
    case 'pusher':
      return devnetPusher(o, f);
    case 'env':
      return devnetEnv(o);
    case 'rehearse': {
      const { rehearse } = await import('./rehearse.js');
      return rehearse(o, f);
    }
    case 'mirror-measure': {
      const { mirrorMeasure } = await import('./mirror-measure.js');
      return mirrorMeasure(o, f);
    }
    case 'help':
      process.stdout.write(DEVNET_HELP + '\n');
      return 0;
  }
  process.stderr.write(DEVNET_HELP + '\n');
  return 2;
}

export { CREATABLE, SOL };
