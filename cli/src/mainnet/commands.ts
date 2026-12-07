/**
 * `airbag mainnet <command>` (docs/MAINNET.md). Every command is read-only or a dry run
 * unless `--yes-mainnet` is given AND the manifest's `approval` block covers it
 * (src/mainnet/env.ts). Shared flags: --rpc URL (default the public mainnet RPC, or
 * AIRBAG_MAINNET_RPC_URL), --keys-dir DIR (keys/mainnet), --manifest FILE
 * (app/public/deployments/mainnet.json), --builds DIR (target/deploy: the ELFs that were
 * deployed, i.e. the verified build's output), --priority-fee µLAMPORTS, --json,
 * --dry-run, --simulate (with a dry run: simulate every transaction, read-only),
 * --allow-local (the rehearsal's local validator only).
 */
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type Address, isAddress } from '@solana/kit';
import { type ApprovalScope, PLACEHOLDER_IDS, PM_AMM_DAO_USDC_ATA, SYSVAR_INSTRUCTIONS, USDC_MINT, airbagContext, ata, rungs as rungsGen, tablesActivationEta, vault as vaultGen } from '@airbag/sdk';
import { type CliArgs, RealFundsRefused } from '@airbag/archivist-prover/kit';

import { type ProgramBuilds, programStates } from '../devnet/programs.js';
import { tokenBalance } from '../devnet/setup.js';
import { resolveTables } from '../tables/tables.js';
import { REPO, repo } from '../util/paths.js';
import { mainnetBudget } from './budget.js';
import { type BootstrapState, mainnetBootstrap, parseSigma, usdToBase } from './bootstrap.js';
import { CANARY_MAX_SEED_USD, canaryChecklist, canaryReport, writeCanaryReport } from './canary.js';
import { MAINNET_DIR, type MainnetOptions, approvalProblems, mainnetChain, mainnetOptions, mayAct, print, readMainnetManifest, rpcLabel, updateMainnetManifest } from './env.js';
import { COLD_ROLES, type ColdRole, HOT_ROLES, checkColdRoles, devnetAddresses, ensureMainnetKeys, keyFile, loadMainnetSigners, roleAddresses } from './keys.js';
import { pinDrift, readMainnetPins } from './pins.js';
import { realisedSigma } from './sigma.js';
import { Runner } from './tx.js';

export const MAINNET_HELP = `airbag mainnet <command> [--rpc URL] [--keys-dir DIR] [--manifest FILE] [--builds DIR] [--json]   (docs/MAINNET.md)
  Every command is read-only or a DRY RUN unless --yes-mainnet is given AND the manifest's "approval"
  block (edited by the owner) covers it. Admin steps of a Squads admin are written as proposal files.
  keys [--admin ADDR] [--guardian ADDR] [--treasury ADDR] [--upgrade-authority ADDR]
                          create the keepers' hot keys in keys/mainnet (factory, keeper, prover; the deployer
                          is made by hand) and record the cold roles' addresses; refuses devnet keys
  pins [--write]          read-only: every pinned dependency's ProgramData on mainnet: deploy slot = the pin,
                          ELF = the dump the suites run, upgrade authority; oracle accounts vs the dumps;
                          --write records them in the manifest (refuses on any mismatch)
  budget [--rungs N] [--keeper-days N]
                          SOL and USDC, recoverable vs sunk (no RPC)
  status                  manifest + approval, keys, programs vs the deployed builds, SBPF features, pins,
                          Config / Tables / Vault / samplers, balances, what is next (read-only)
  bootstrap [--deposit USD] [--sigma BTC=%,SOL=%] [--tables calibrated|FILE] [--dry-run] [--simulate] [--yes-mainnet]
                          the staged bootstrap: role USDC accounts and SOL, Config (mainnet pins, USDC, 72 h / 24 h),
                          Vault (recoverable_first), tables v1 = tables/launch-v2.json, activation once due,
                          init_vol at --sigma, team deposit (default $500). Sales stay PAUSED. Re-run until done.
  deposit --usd N         team_deposit from the admin's USDC account (scope bootstrap)
  sales open [--canary] | close [--reanchor]
                          set_pause: open for the team-only canary (scope canary), open to the public (scope
                          open-sales, needs a passed canary; sets the manifest to deployed), or close (guardian;
                          --reanchor also stops re-anchoring). Only the admin lifts a pause
  withdraw --usd N --to OWNER | --execute | --cancel
                          wind-down: request a team withdrawal of free reserve (72 h), execute or cancel it
  canary checklist|report [--write] [--max-seed USD] [--since ISO] [--no-tx]
                          the team-only canary: the ordered checklist with live state, or the report
                          (stranger proof, fixing settlement, collect, reserve to the cent, DAO fee receipt)
  sigma [--days 42]       the current realised σ̂ of BTC and SOL for init_vol (Binance 5-min closes, read-only HTTP)
  env [--schedule canary|launch]
                          (re)write scripts/mainnet/.env.mainnet for the keepers and the indexer (key paths only)
  rehearse [--keep] [--wait-eta]
                          the bootstrap on a LOCAL mainnet-shaped validator (deploy builds, mainnet slots, USDC);
                          --wait-eta waits out the first tables version's 1 h ETA (real time) and finishes the bootstrap`;

const usd = (b: bigint) => `$${(Number(b) / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const sol = (l: bigint) => Number(l) / 1e9;

export function mainnetBuilds(dir: string): ProgramBuilds {
  return {
    rungs: { so: join(dir, 'airbag_rungs.so'), build: 'deploy build (no `devnet` feature: 72 h / 24 h floors)' },
    vault: { so: join(dir, 'airbag_vault.so'), build: 'deploy build' },
    claims: { so: join(dir, 'airbag_claims.so'), build: 'deploy build' },
  };
}

export const mainnetContext = () => airbagContext({ ids: PLACEHOLDER_IDS, usdcMint: USDC_MINT });

/** SBPF feature gates that decide whether a v0 ELF deploys (read 2026-11-25: v3 active, the v0/v1/v2 deploy cut-off inactive). */
export const SBPF_FEATURES = {
  sbpfV3DeployAndExec: '5cC3foj77CWun58pC51ebHFUWavHWKarWyR5UUik7dnC',
  disableV0V1V2Deploy: 'B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g',
} as const;

/** ELF e_flags: 0 = SBPF v0, 3 = v3 (docs/SBF_BUILD.md §5). */
export function elfSbpfVersion(elf: Uint8Array): number | undefined {
  if (elf.length < 52 || elf[0] !== 0x7f || elf[1] !== 0x45) return undefined;
  return new DataView(elf.buffer, elf.byteOffset).getUint32(48, true);
}

async function featureState(chain: { getAccounts: (a: Address[]) => Promise<{ exists: boolean; data: Uint8Array }[]> }) {
  const ids = Object.values(SBPF_FEATURES) as Address[];
  const accs = await chain.getAccounts(ids);
  return Object.fromEntries(
    Object.keys(SBPF_FEATURES).map((name, i) => {
      const a = accs[i];
      if (!a.exists) return [name, 'inactive'];
      const set = a.data[0] === 1;
      return [name, set ? `active since slot ${new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(1, true)}` : 'pending (activates at the next epoch)'];
    }),
  );
}

export async function mainnetKeys(o: MainnetOptions, f: CliArgs['flags']): Promise<number> {
  const r = await ensureMainnetKeys(o.keysDir, { create: true });
  const cold: Partial<Record<ColdRole, string>> = {};
  for (const role of Object.keys(COLD_ROLES) as ColdRole[]) if (typeof f[role] === 'string') cold[role] = f[role] as string;
  const m = readMainnetManifest(o.manifestPath);
  const merged = { ...(m.roles ?? {}), ...cold } as Partial<Record<ColdRole, string>>;
  const problems = [...checkColdRoles(merged, r.addresses, await devnetAddresses()), ...r.reusedDevnet.map((x) => `${x}: a devnet key in ${o.keysDir}; make a fresh one`)];
  if (problems.length) {
    print(o, { ok: false, problems });
    return 1;
  }
  const hotRoles = Object.fromEntries(Object.entries(r.addresses).filter(([k]) => k in HOT_ROLES || k === 'admin' || k === 'guardian'));
  const roles = { ...(m.roles ?? {}), ...hotRoles, ...merged } as Record<string, Address>;
  updateMainnetManifest(o.manifestPath, { roles });
  print(o, {
    keysDir: r.dir,
    created: r.created,
    existing: r.existing,
    missing: r.missing,
    roles,
    hot: HOT_ROLES,
    cold: COLD_ROLES,
    stillNeeded: (Object.keys(COLD_ROLES) as ColdRole[]).filter((x) => !roles[x]),
    next: r.missing.includes('deployer') ? `make ${keyFile(o.keysDir, 'deployer')} by hand: solana-keygen new --no-bip39-passphrase -o ${keyFile(o.keysDir, 'deployer')} (docs/MAINNET.md "Keys and custody")` : 'fund the deployer (docs/MAINNET.md "Budget"), then scripts/mainnet/deploy.md',
  });
  return 0;
}

export async function mainnetPinsCmd(o: MainnetOptions, write: boolean): Promise<number> {
  const { chain, local } = await mainnetChain(o);
  const r = await readMainnetPins(chain, { local, rpcLabel: rpcLabel(o.rpcUrl) });
  print(o, {
    ok: r.ok,
    cluster: local ? 'local rehearsal' : 'mainnet',
    checks: r.checks.map((c) => ({ key: c.key, status: c.status, slot: c.slot, expectedSlot: c.expectedSlot, authority: c.authority, expectedAuthority: c.expectedAuthority, detail: c.detail })),
    oracleAccounts: r.oracleAccounts,
    warnings: r.warnings,
    refusals: r.refusals,
    wouldConfigure: { pmAmmSlot: r.pins.pmAmmSlot, receivers: [r.pins.pins[0].program, r.pins.pins[1].program], pins: r.pins.pins.map((p) => ({ name: p.name, slot: p.slot })) },
  });
  if (!r.ok) {
    process.stderr.write(`airbag mainnet pins: REFUSED (${r.refusals.length}): ${r.refusals.join('; ')}\n`);
    return 1;
  }
  if (write) {
    updateMainnetManifest(o.manifestPath, { pins: r.pins }, o.rpcUrl);
    o.log('pins written to the manifest', { manifest: o.manifestPath });
  }
  return 0;
}

export async function mainnetStatus(o: MainnetOptions): Promise<number> {
  const m = readMainnetManifest(o.manifestPath);
  const scopes: ApprovalScope[] = ['bootstrap', 'canary', 'open-sales', 'wind-down'];
  const out: Record<string, unknown> = {
    manifest: { path: o.manifestPath, status: m.status, canary: m.canary, roles: m.roles, updatedAt: m.updatedAt },
    approval: { block: m.approval ?? null, gate: Object.fromEntries(scopes.map((s) => [s, approvalProblems(m, s).length ? approvalProblems(m, s) : 'open'])) },
  };
  const { chain, local } = await mainnetChain(o);
  out.cluster = local ? 'local rehearsal' : 'mainnet';
  const keys = await ensureMainnetKeys(o.keysDir, { create: false });
  out.keys = { dir: o.keysDir, existing: keys.existing, missing: keys.missing, reusedDevnet: keys.reusedDevnet };
  const ctx = await mainnetContext();
  const builds = mainnetBuilds(o.buildsDir);
  const progs = await programStates(chain, ctx.ids, builds);
  const upg = m.roles?.['upgrade-authority'];
  out.programs = progs.map((p) => ({ name: p.name, id: p.id, deployed: p.deployed, slot: p.slot, authority: p.authority, authorityIs: !p.deployed ? undefined : p.authority === upg ? 'Squads upgrade vault' : p.authority === keys.addresses.deployer ? 'deployer (move it to the Squads upgrade vault after the bootstrap)' : p.authority === null ? 'none (immutable)' : 'OTHER', matchesLocal: p.matchesLocal, local: p.local, ...(p.name === 'rungs' ? { isDeployBuild: p.isDeployBuild } : {}) }));
  const { readFileSync } = await import('node:fs');
  out.sbpf = {
    features: await featureState(chain),
    builds: Object.fromEntries(Object.entries(builds).map(([n, b]) => [n, existsSync(repo(b.so)) ? `v${elfSbpfVersion(new Uint8Array(readFileSync(repo(b.so))))}` : 'missing'])),
    rule: 'v0 deploys while disableV0V1V2Deploy (SIMD-0500) is inactive; once it activates, deploys and upgrades need a v3 build (docs/SBF_BUILD.md §5)',
  };
  out.pins = { recordedDrift: pinDrift(m.pins), checkedAt: m.pins?.checkedAt, recheck: 'airbag mainnet pins' };
  const [cfgI, tabI, vaultI, reserveI, daoI, volB, volS] = await chain.getAccounts([ctx.keys.config, ctx.tables, ctx.keys.vault, ctx.keys.reserve, PM_AMM_DAO_USDC_ATA, ctx.vol[1], ctx.vol[0]]);
  const now = await chain.now();
  const cfgNow = cfgI.exists ? rungsGen.getConfigDecoder().decode(cfgI.data) : undefined;
  if (cfgI.exists) {
    const c = cfgNow!;
    out.config = { admin: c.admin, guardian: c.params.guardian, rungFactory: c.params.rungFactory, usdcMint: c.usdcMint, pmAmmSlot: c.params.pmAmmSlot, pins: c.params.pins.map((p) => p.slot), timelockS: c.params.timelockS, repinDelayS: c.params.repinDelayS, activeTablesVersion: c.activeTablesVersion, salesPaused: c.salesPaused, reanchorPaused: c.reanchorPaused, oracleOutageSince: c.oracleOutageSince };
  } else out.config = 'not initialized';
  if (tabI.exists) {
    const t = rungsGen.getTablesDecoder().decode(tabI.data);
    // the ETA activate_tables checks (docs/TABLES.md V2.19 S3/S4): v1 staged with none active waits min(timelock, 1 h)
    const eta = cfgNow ? tablesActivationEta(cfgNow.activeTablesVersion, t.activatesAt, t.stagedAt, cfgNow.params.timelockS) : t.activatesAt;
    out.tablesV1 = {
      status: ['staged', 'active', 'cancelled'][t.status] ?? t.status,
      stagedAt: new Date(Number(t.stagedAt) * 1000).toISOString(),
      activatesAt: new Date(Number(t.activatesAt) * 1000).toISOString(),
      effectiveActivatesAt: new Date(Number(eta) * 1000).toISOString(),
      activatableNow: t.status === 0 && now >= eta,
      hoursLeft: t.status === 0 ? Math.max(0, Number(eta - now) / 3600) : 0,
      ...(t.status === 0 && now < eta ? { cancelWindow: 'until then the admin (Squads) can withdraw it with cancel_tables; after the ETA anyone can activate it' } : {}),
    };
  } else out.tablesV1 = 'not staged';
  out.samplers = Object.fromEntries(
    [
      ['BTC', volB],
      ['SOL', volS],
    ].map(([n, a]) => {
      const acc = a as typeof volB;
      if (!acc.exists) return [n, 'not initialized'];
      const v = rungsGen.getVolStateDecoder().decode(acc.data);
      const ageS = Number(now - v.lastPublishTime);
      return [n, { samples: v.samples, sigmaPct: Math.round(Math.sqrt(Number(v.varBits) / 2 ** 48) * 1e4) / 100, lastPublishAgeS: ageS, fresh: v.samples > 0n && ageS <= 1_800 }];
    }),
  );
  if (vaultI.exists) {
    const v = vaultGen.getVaultDecoder().decode(vaultI.data);
    const reserve = reserveI.exists ? new DataView(reserveI.data.buffer, reserveI.data.byteOffset).getBigUint64(64, true) : 0n;
    out.vault = { admin: v.admin, keeper: v.params.keeper, guardian: v.params.guardian, treasury: v.params.treasury, timelockS: v.params.timelockS, tierCaps: v.params.tierCaps.map(usd), tier: v.params.tier, maxSeedPerRung: usd(v.params.maxSeedPerRung), classCapBps: v.params.classCapBps, reserve: usd(reserve), teamDeposits: usd(v.teamDeposits), lockedTotal: usd(v.lockedTotal), openClaims: v.openClaims, pmAmmHalted: v.pmAmmHalted, withdrawal: v.withdrawalEta ? { amount: usd(v.withdrawalAmount), eta: new Date(Number(v.withdrawalEta) * 1000).toISOString(), destination: v.withdrawalDestination } : null };
  } else out.vault = 'not initialized';
  out.usdc = { mint: USDC_MINT, pmAmmDaoAccount: { address: PM_AMM_DAO_USDC_ATA, exists: daoI.exists } };
  const roles = m.roles ?? {};
  const bal: Record<string, unknown> = {};
  for (const [r, a] of Object.entries({ ...roles, ...keys.addresses })) bal[r] = sol(await chain.balance(a as Address));
  bal.marketAuthority = sol(await chain.balance(ctx.keys.marketAuthority));
  bal.vaultAuthority = sol(await chain.balance(ctx.keys.vaultAuthority));
  out.solBalances = bal;
  if (roles.admin) out.adminUsdc = usd((await tokenBalance(chain, roles.admin, USDC_MINT)) ?? 0n);
  out.budget = (({ sol: s, assumptions }) => ({ fundDeployerSol: s.fundDeployer.sol, programRentSol: s.programRent.sol, assumptions }))(mainnetBudget(builds));
  print(o, out);
  return 0;
}

async function signerContext(o: MainnetOptions) {
  const s = await loadMainnetSigners(o.keysDir, ['deployer']);
  const roles = roleAddresses(o.manifestPath, s);
  return { s, roles };
}

function makeRunner(o: MainnetOptions, chain: Awaited<ReturnType<typeof mainnetChain>>['chain'], send: boolean, s: Awaited<ReturnType<typeof loadMainnetSigners>>, roles: ReturnType<typeof roleAddresses>) {
  return new Runner({ chain, send, simulate: o.simulate, priorityFee: o.priorityFee, log: o.log, deployer: s.deployer, local: { admin: s.admin, guardian: s.guardian }, addresses: { admin: roles.admin, guardian: roles.guardian }, outDir: o.outDir });
}

export async function mainnetBootstrapCmd(o: MainnetOptions, f: CliArgs['flags']): Promise<number> {
  const tables = resolveTables(f.tables as string | undefined, 'calibrated');
  if (tables.source.includes('suite')) throw new Error('the suite tables are a test fixture: mainnet starts on the calibrated tables/launch-v2.json');
  const m = readMainnetManifest(o.manifestPath);
  const { chain, local } = await mainnetChain(o);
  const send = mayAct(o, m, 'bootstrap', local);
  const { s, roles } = await signerContext(o);
  const ctx = await mainnetContext();
  const deposit = usdToBase(Number(f.deposit ?? 500));
  const sigma = parseSigma(f.sigma as string | undefined);

  // preconditions: a dry run reports them and still plans every transaction
  const problems: string[] = [];
  for (const r of ['admin', 'guardian', 'factory', 'keeper', 'prover', 'treasury'] as const) if (!roles[r]) problems.push(`no ${r} address: \`airbag mainnet keys${['admin', 'guardian', 'treasury'].includes(r) ? ` --${r} ADDR` : ''}\``);
  if (roles.admin && roles.admin === roles.guardian) problems.push('admin = guardian: the guardian only pauses, the admin lifts pauses');
  const drift = pinDrift(m.pins);
  if (drift.length) problems.push(`pins: ${drift.join(', ')} (\`airbag mainnet pins --write\`)`);
  const live = await readMainnetPins(chain, { local, rpcLabel: rpcLabel(o.rpcUrl) });
  if (!live.ok) problems.push(`live pins refused: ${live.refusals.join('; ')}`);
  const progs = await programStates(chain, ctx.ids, mainnetBuilds(o.buildsDir));
  const [cfgI, vaultI] = await chain.getAccounts([ctx.keys.config, ctx.keys.vault]);
  for (const p of progs) {
    if (!p.deployed) problems.push(`airbag_${p.name} (${p.id}) is not deployed: scripts/mainnet/deploy.md`);
    else {
      const needsInit = (p.name === 'rungs' && !cfgI.exists) || (p.name === 'vault' && !vaultI.exists);
      if (needsInit && p.authority !== s.deployer.address) problems.push(`airbag_${p.name} upgrade authority is ${p.authority}, not the deployer ${s.deployer.address}: initialize_${p.name === 'rungs' ? 'config' : 'vault'} would refuse (move the authority to Squads only after the bootstrap's init steps)`);
      if (p.name === 'rungs' && p.isDeployBuild === false) problems.push('airbag_rungs on-chain is not the deploy build (a `devnet`-feature build would accept a 0 timelock): never on mainnet');
      if (p.matchesLocal === false) problems.push(`airbag_${p.name} on-chain bytes differ from ${p.local.path} (--builds: point at the verified build that was deployed)`);
    }
  }
  if (!(await chain.getAccounts([PM_AMM_DAO_USDC_ATA]))[0].exists) problems.push(`the pm-AMM DAO USDC account ${PM_AMM_DAO_USDC_ATA} does not exist`);
  if (send && problems.length) throw new Error(`not ready to bootstrap (nothing was sent):\n- ${problems.join('\n- ')}`);
  for (const p of problems) o.log(`WARNING (dry run continues) ${p}`);
  if (!send) o.log(`DRY RUN: nothing is sent${o.simulate ? ' (simulating, read-only)' : ''}; ${o.send ? '' : 'add --yes-mainnet (with the owner approval in the manifest) to send'}`);

  const runner = makeRunner(o, chain, send, s, roles);
  const st: BootstrapState = await mainnetBootstrap({
    chain,
    ctx,
    runner,
    roles: { admin: roles.admin!, guardian: roles.guardian!, factory: roles.factory!, keeper: roles.keeper!, prover: roles.prover!, treasury: roles.treasury! },
    pins: m.pins ?? live.pins,
    tables,
    sigmaBps: sigma,
    deposit,
    log: o.log,
  });
  if (send && st.config) {
    updateMainnetManifest(
      o.manifestPath,
      {
        programs: ctx.ids,
        usdcMint: USDC_MINT,
        roles: { ...(m.roles ?? {}), ...Object.fromEntries(Object.entries({ deployer: roles.deployer, admin: roles.admin, guardian: roles.guardian, factory: roles.factory, keeper: roles.keeper, prover: roles.prover, treasury: roles.treasury }).filter(([, v]) => v)) } as Record<string, Address>,
        note: `Airbag is bootstrapped on mainnet with sales PAUSED (team-only canary pending; docs/MAINNET.md). Not open to the public.`,
      },
      o.rpcUrl,
    );
  }
  print(o, {
    dryRun: !send,
    adminMode: runner.external('admin') ? 'Squads (admin steps written as proposals)' : 'local key',
    txs: runner.records.map((r) => ({ label: r.label, role: r.role, mode: r.mode, signature: r.signature || undefined, size: r.size, cu: r.cu, ok: r.ok, err: r.err, file: r.file })),
    squadsProposals: runner.proposals.length,
    tables: { source: tables.source, paramsSha256: tables.sha256 },
    state: st,
    wouldRefuse: send ? undefined : problems,
  });
  return 0;
}

export async function mainnetAdminCmd(o: MainnetOptions, sub: string, args: CliArgs): Promise<number> {
  const f = args.flags;
  const m = readMainnetManifest(o.manifestPath);
  const { chain, local } = await mainnetChain(o);
  const ctx = await mainnetContext();
  const k = ctx.keys;
  const [cfgI, vaultI, volB, volS] = await chain.getAccounts([k.config, k.vault, ctx.vol[1], ctx.vol[0]]);
  if (!cfgI.exists || !vaultI.exists) throw new Error('not bootstrapped: `airbag mainnet bootstrap` first');
  const cfg = rungsGen.getConfigDecoder().decode(cfgI.data);
  const v = vaultGen.getVaultDecoder().decode(vaultI.data);
  let scope: ApprovalScope;
  const pre: string[] = [];
  const action = sub === 'sales' ? `sales-${args.positional[1] ?? ''}` : sub;
  switch (action) {
    case 'deposit':
      scope = 'bootstrap';
      break;
    case 'sales-open':
      scope = f.canary === true ? 'canary' : 'open-sales';
      if (cfg.activeTablesVersion < 1) pre.push('the tables are not active yet');
      if (!volB.exists || !volS.exists) pre.push('the samplers are not initialized (bootstrap with --sigma after activation)');
      if (v.teamDeposits === 0n) pre.push('no team deposit');
      if (scope === 'open-sales') {
        if (m.canary?.status !== 'passed') pre.push(`the canary has not passed (manifest canary.status = ${m.canary?.status ?? 'none'}; \`airbag mainnet canary report --write\`)`);
        const upg = m.roles?.['upgrade-authority'];
        const progs = await programStates(chain, ctx.ids, mainnetBuilds(o.buildsDir));
        if (!upg || progs.some((p) => p.authority !== upg)) pre.push(`the upgrade authority of every program must be the Squads upgrade vault ${upg ?? '(roles.upgrade-authority unset)'} before public sales`);
        if (v.teamDeposits < 7_000_000_000n) pre.push(`team deposits ${usd(v.teamDeposits)}: Recoverable-first needs ≈ $8,000 ($3,000 reserve + $4,000 peak seeds + margin): \`airbag mainnet deposit\``);
      }
      break;
    case 'sales-close':
      scope = m.approval?.scope.find((x) => x !== 'bootstrap') ?? 'canary';
      break;
    case 'withdraw':
      scope = 'wind-down';
      break;
    default:
      process.stderr.write(MAINNET_HELP + '\n');
      return 2;
  }
  if (pre.length && !(action === 'sales-open' && !cfg.salesPaused)) {
    if (o.send) throw new RealFundsRefused(`refusing ${action} (nothing was sent):\n- ${pre.join('\n- ')}`);
    for (const p of pre) o.log(`WARNING (dry run continues) ${p}`);
  }
  const send = mayAct(o, m, scope, local);
  const { s, roles } = await signerContext(o);
  const runner = makeRunner(o, chain, send, s, roles);
  const out: Record<string, unknown> = { action, scope, dryRun: !send };
  if (action === 'deposit') {
    const amount = usdToBase(Number(f.usd ?? NaN));
    const admin = runner.signer('admin');
    const src = await ata(admin.address, USDC_MINT);
    const bal = (await tokenBalance(chain, admin.address, USDC_MINT)) ?? 0n;
    if (bal < amount) o.log(`WARNING the admin's USDC account holds ${usd(bal)}; the deposit needs ${usd(amount)}`);
    const ix = await vaultGen.getTeamDepositInstructionAsync({ admin, vault: k.vault, source: src, reserve: k.reserve, instructions: SYSVAR_INSTRUCTIONS, amount }, { programAddress: ctx.ids.vault });
    await runner.run('admin', [ix], `team_deposit (${usd(amount)})`, 100_000);
  } else if (action === 'sales-open') {
    if (!cfg.salesPaused && !cfg.reanchorPaused) o.log('sales are already open on-chain');
    else {
      const admin = runner.signer('admin');
      const ix = await rungsGen.getSetPauseInstructionAsync({ signer: admin, config: k.config, instructions: SYSVAR_INSTRUCTIONS, salesPaused: false, reanchorPaused: false }, { programAddress: ctx.ids.rungs });
      await runner.run('admin', [ix], `set_pause (open sales${f.canary === true ? ' for the team-only canary' : ' to the public'})`, 60_000);
    }
    const [after] = await chain.getAccounts([k.config]);
    const open = !rungsGen.getConfigDecoder().decode(after.data).salesPaused;
    out.salesOpenOnChain = open;
    if (send && open && f.canary !== true) {
      updateMainnetManifest(o.manifestPath, { status: 'deployed', programs: ctx.ids, usdcMint: USDC_MINT, note: 'Airbag on mainnet: collateral USDC; prints from Pyth push accounts and Hermes; Recoverable-first launch grid. Attached cover and Open + Airbag are off.' }, o.rpcUrl);
      out.manifest = 'status deployed: commit it and publish the app build';
    } else if (send && open) updateMainnetManifest(o.manifestPath, { canary: { status: 'running', at: new Date().toISOString() } });
  } else if (action === 'sales-close') {
    const guardian = runner.signer('guardian');
    const reanchor = f.reanchor === true || cfg.reanchorPaused;
    if (cfg.salesPaused && cfg.reanchorPaused === reanchor) o.log('already paused on-chain');
    else {
      const ix = await rungsGen.getSetPauseInstructionAsync({ signer: guardian, config: k.config, instructions: SYSVAR_INSTRUCTIONS, salesPaused: true, reanchorPaused: reanchor }, { programAddress: ctx.ids.rungs });
      await runner.run('guardian', [ix], `set_pause (close sales${reanchor ? ' and re-anchoring' : ''}; payouts, expiries and settlement continue)`, 60_000);
    }
  } else if (action === 'withdraw') {
    if (f.execute === true) {
      if (!v.withdrawalEta) throw new Error('no withdrawal is queued');
      const ix = await vaultGen.getExecuteWithdrawalInstructionAsync({ vault: k.vault, vaultAuthority: k.vaultAuthority, reserve: k.reserve, destination: v.withdrawalDestination }, { programAddress: ctx.ids.vault });
      await runner.run('deployer', [ix], `execute_withdrawal (${usd(v.withdrawalAmount)} → ${v.withdrawalDestination}; ETA ${new Date(Number(v.withdrawalEta) * 1000).toISOString()})`, 100_000);
    } else if (f.cancel === true) {
      const role = runner.external('guardian') ? 'admin' : 'guardian';
      const ix = await vaultGen.getCancelWithdrawalInstructionAsync({ signer: runner.signer(role), vault: k.vault }, { programAddress: ctx.ids.vault });
      await runner.run(role, [ix], 'cancel_withdrawal', 60_000);
    } else {
      const amount = usdToBase(Number(f.usd ?? NaN));
      const to = String(f.to ?? '');
      if (!isAddress(to)) throw new Error('--to OWNER: the wallet whose USDC account receives the withdrawal');
      const destination = await ata(to as Address, USDC_MINT);
      if (!(await chain.getAccounts([destination]))[0].exists) o.log(`WARNING ${destination} (USDC account of ${to}) does not exist yet: create it before execute_withdrawal`);
      const free = (await tokenBalance(chain, k.vaultAuthority, USDC_MINT) ?? 0n) - v.lockedTotal;
      if (amount > free) o.log(`WARNING ${usd(amount)} is more than today's free reserve ${usd(free)}: execute_withdrawal pays only free reserve`);
      const ix = await vaultGen.getRequestWithdrawalInstructionAsync({ admin: runner.signer('admin'), vault: k.vault, instructions: SYSVAR_INSTRUCTIONS, amount, destination }, { programAddress: ctx.ids.vault });
      await runner.run('admin', [ix], `request_withdrawal (${usd(amount)} → ${destination}; executable after the 72 h vault timelock)`, 60_000);
    }
  }
  out.txs = runner.records.map((r) => ({ label: r.label, role: r.role, mode: r.mode, signature: r.signature || undefined, ok: r.ok, err: r.err, file: r.file }));
  print(o, out);
  return 0;
}

export async function mainnetCanaryCmd(o: MainnetOptions, sub: string, f: CliArgs['flags']): Promise<number> {
  const m = readMainnetManifest(o.manifestPath);
  const { chain } = await mainnetChain(o);
  const ctx = await mainnetContext();
  if (sub === 'checklist') {
    const [cfgI, vaultI, volB, volS] = await chain.getAccounts([ctx.keys.config, ctx.keys.vault, ctx.vol[1], ctx.vol[0]]);
    const cfg = cfgI.exists ? rungsGen.getConfigDecoder().decode(cfgI.data) : undefined;
    const now = await chain.now();
    const fresh = (a: typeof volB) => a.exists && Number(now - rungsGen.getVolStateDecoder().decode(a.data).lastPublishTime) <= 1_800;
    const upg = m.roles?.['upgrade-authority'];
    const progs = await programStates(chain, ctx.ids, mainnetBuilds(o.buildsDir));
    const list = canaryChecklist({
      tablesActive: (cfg?.activeTablesVersion ?? 0) >= 1,
      volFresh: { BTC: fresh(volB), SOL: fresh(volS) },
      deposit: vaultI.exists ? vaultGen.getVaultDecoder().decode(vaultI.data).teamDeposits : 0n,
      salesPaused: cfg?.salesPaused,
      upgradeAuthorityMoved: Boolean(upg) && progs.every((p) => p.authority === upg),
      approvalCanary: approvalProblems(m, 'canary').length === 0,
    });
    print(o, { canary: m.canary ?? { status: 'not-run' }, checklist: list });
    return 0;
  }
  if (sub === 'report') {
    const r = await canaryReport({ chain, ctx, maxSeed: usdToBase(Number(f['max-seed'] ?? CANARY_MAX_SEED_USD)), since: f.since ? BigInt(Math.floor(Date.parse(String(f.since)) / 1000)) : undefined, transactions: f['no-tx'] !== true });
    let file: string | undefined;
    if (f.write === true) {
      file = writeCanaryReport(join(o.outDir, 'canary'), r);
      updateMainnetManifest(o.manifestPath, { canary: { status: r.passed ? 'passed' : 'failed', at: new Date().toISOString(), report: file, summary: r.items.filter((x) => x.ok !== true).map((x) => x.step).join('; ').slice(0, 480) || 'every item ok' } });
    }
    print(o, { ...r, file });
    return r.passed ? 0 : 1;
  }
  process.stderr.write('usage: airbag mainnet canary checklist|report [--write] [--max-seed USD] [--since ISO] [--no-tx]\n');
  return 2;
}

/** `scripts/mainnet/.env.mainnet` for the keepers and the indexer: key PATHS only, never key bytes or the Hermes key. */
export function mainnetEnvLines(o: { keysDir: string; manifestPath: string; rpcUrl: string; schedule: 'canary' | 'launch'; teamWallets: string[] }): string[] {
  const k = (r: string) => resolve(keyFile(o.keysDir, r));
  return [
    '# Written by `airbag mainnet env` (docs/MAINNET.md "Go-live"). MAINNET: real funds.',
    '# Key PATHS only; the keypair files stay in keys/mainnet (git-ignored). Never commit this file.',
    'AIRBAG_CLUSTER=mainnet',
    `AIRBAG_RPC_URL=${o.rpcUrl}`,
    `AIRBAG_DEPLOYMENT=${resolve(o.manifestPath)}`,
    `AIRBAG_KEYPAIR=${k('prover')}`,
    `AIRBAG_FACTORY_KEYPAIR=${k('factory')}`,
    `AIRBAG_KEEPER_KEYPAIR=${k('keeper')}`,
    `AIRBAG_STATE_DIR=${resolve(join(MAINNET_DIR, '.state', 'keepers'))}`,
    `AIRBAG_SCHEDULE=${repo(o.schedule === 'canary' ? 'keepers/rung-factory/config/mainnet-canary.json' : 'keepers/rung-factory/config/recoverable-first.json')}`,
    'AIRBAG_PRESET=recoverable-first',
    '# Priority fee on keeper transactions (µlamports/CU); raise it if transactions land late.',
    'AIRBAG_PRIORITY_FEE_MICROLAMPORTS=20000',
    '# Hermes is REQUIRED (the keepers refuse to start without it, exit 4): export HERMES_API_KEY in the shell.',
    '# HERMES_API_KEY=',
    'AIRBAG_PUSH_READS=true',
    `AIRBAG_PRINT_RPC_URL=${o.rpcUrl}`,
    'AIRBAG_METRICS_PORT=9464',
    `AIRBAG_INDEXER_DB=${resolve(join(MAINNET_DIR, '.state', 'indexer.sqlite'))}`,
    'AIRBAG_INDEXER_RPS=4',
    `AIRBAG_TEAM_WALLETS=${o.teamWallets.join(',')}`,
  ];
}

export async function mainnetMain(args: CliArgs): Promise<number> {
  const sub = args.positional[0] ?? 'help';
  const f = args.flags;
  const o = mainnetOptions(args);
  switch (sub) {
    case 'keys':
      return mainnetKeys(o, f);
    case 'pins':
      return mainnetPinsCmd(o, f.write === true);
    case 'budget':
      print(o, mainnetBudget(mainnetBuilds(o.buildsDir), { rungs: f.rungs ? Number(f.rungs) : undefined, keeperDays: f['keeper-days'] ? Number(f['keeper-days']) : undefined }));
      return 0;
    case 'status':
      return mainnetStatus(o);
    case 'bootstrap':
      return mainnetBootstrapCmd(o, f);
    case 'deposit':
    case 'sales':
    case 'withdraw':
      return mainnetAdminCmd(o, sub, args);
    case 'canary':
      return mainnetCanaryCmd(o, args.positional[1] ?? 'checklist', f);
    case 'sigma': {
      const days = Number(f.days ?? 42);
      const r = [await realisedSigma('BTC', { days }), await realisedSigma('SOL', { days })];
      print(o, { sigma: r, flag: `--sigma BTC=${r[0].sigmaPct},SOL=${r[1].sigmaPct}` });
      return 0;
    }
    case 'env': {
      const m = readMainnetManifest(o.manifestPath);
      const schedule = f.schedule === 'launch' ? 'launch' : 'canary';
      const file = join(o.outDir, '.env.mainnet');
      const team = Object.values(m.roles ?? {});
      writeFileSync(file, mainnetEnvLines({ keysDir: o.keysDir, manifestPath: o.manifestPath, rpcUrl: o.rpcUrl, schedule, teamWallets: team }).join('\n') + '\n', { mode: 0o600 });
      print(o, { written: file.replace(REPO + '/', ''), schedule });
      return 0;
    }
    case 'rehearse': {
      const { mainnetRehearse } = await import('./rehearse.js');
      return mainnetRehearse(o, f);
    }
    case 'help':
      process.stdout.write(MAINNET_HELP + '\n');
      return 0;
  }
  process.stderr.write(MAINNET_HELP + '\n');
  return 2;
}

