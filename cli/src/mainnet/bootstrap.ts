/**
 * `airbag mainnet bootstrap` (docs/MAINNET.md "Bootstrap"): the one-time initialisation of
 * the mainnet deployment, every step skipped when the chain shows it done, so it is
 * re-run until nothing is left. Sales stay PAUSED throughout (`initialize_config` sets
 * `sales_paused`; nothing here lifts it: `airbag mainnet sales open` does, after the
 * canary).
 *
 *  0. deployer: USDC accounts of the treasury, admin, prover, keeper and factory
 *     (idempotent), and SOL top-ups of the roles and the two rent-paying PDAs;
 *  1. deployer: staged `ConfigParams` (2 × `stage_write`) → `initialize_config`, with the
 *     mainnet pins (`airbag mainnet pins --write`), mainnet USDC, a 72 h timelock and a
 *     24 h re-pin delay (the deploy build's floors) and `PolicyParams::DEFAULT`;
 *  2. deployer: `initialize_vault(VaultParams::recoverable_first)`, 72 h timelock;
 *  3. admin: staged `TablesParams` (6 chunks) → `update_tables(1)`: the calibrated
 *     tables/launch-v2.json (format v2);
 *  4. anyone (the deployer pays): `activate_tables`. The first version's ETA is its
 *     staging second + min(timelock, 1 h) = 1 h on mainnet (docs/TABLES.md V2.19 S3: the
 *     window in which the admin can withdraw a mistaken v1 with `cancel_tables`; nothing can
 *     be seeded or sold before it), so a re-run after step 3 lands reports the ETA and stops,
 *     and the first re-run after the ETA activates; every later version waits the 72 h
 *     timelock from its staging (docs/MAINNET.md "Timeline");
 *  5. admin, once the tables are active: `init_vol` BTC and SOL at `--sigma` (the
 *     current realised σ̂: `airbag mainnet sigma`), so the sampler starts warm;
 *  6. admin: `team_deposit` of `--deposit` (default $500 for the canary; the rest later
 *     with `airbag mainnet deposit`).
 * Steps 1–2 need the deployer to still be the upgrade authority (an Anchor ProgramData
 * constraint). Admin steps go to Squads proposal files when the admin is a Squads vault.
 */
import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import type { Address, Instruction } from '@solana/kit';
import {
  ASSET,
  type AirbagContext,
  type ManifestPins,
  PM_AMM_DAO_USDC_ATA,
  STAGE_KIND_CONFIG,
  STAGE_KIND_TABLES,
  SYSVAR_INSTRUCTIONS,
  ata,
  rungs as rungsGen,
  stageWriteIxs,
  tablesActivationEta,
  tablesEta,
  vault as vaultGen,
} from '@airbag/sdk';
import type { RpcChain } from '@airbag/archivist-prover/kit';

import { HOUR, configParams, vaultParams } from '../localnet/params.js';
import { tokenBalance } from '../devnet/setup.js';
import { createAtaIx, transferSolIx } from '../devnet/tokens.js';
import type { ResolvedTables } from '../tables/tables.js';
import { REPO } from '../util/paths.js';
import { MAINNET_SOL_TARGETS, type MainnetFundTarget, USD } from './budget.js';
import type { Runner } from './tx.js';

export const MAINNET_TIMELOCK_S = 72n * HOUR;
export const MAINNET_REPIN_DELAY_S = 24n * HOUR;

export interface MainnetRoles {
  admin: Address;
  guardian: Address;
  factory: Address;
  keeper: Address;
  prover: Address;
  /** Owner of the treasury USDC account (VaultParams.treasury = its ATA). */
  treasury: Address;
}

export interface BootstrapInput {
  chain: RpcChain;
  ctx: AirbagContext;
  runner: Runner;
  roles: MainnetRoles;
  pins: ManifestPins;
  tables: ResolvedTables;
  /** Initial σ̂ per asset in bps (5,000 = 50 % a year); required once the tables are active. */
  sigmaBps?: { BTC: bigint; SOL: bigint };
  deposit: bigint;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface BootstrapState {
  config: boolean;
  vault: boolean;
  tables: { exists: boolean; status?: number; activatesAt?: bigint; activeVersion: number };
  vol: { BTC: boolean; SOL: boolean };
  teamDeposits: bigint;
  salesPaused?: boolean;
  /** What is left after this run (empty: bootstrap complete). */
  pending: string[];
  /** When `activate_tables` becomes possible (unix seconds), if staged and not active. */
  activationEta?: bigint;
}

const sha256 = (b: Uint8Array) => Uint8Array.from(createHash('sha256').update(b).digest());

export function configParamsFor(roles: Pick<MainnetRoles, 'admin' | 'guardian' | 'factory'>, pins: ManifestPins) {
  return configParams(roles.admin, roles.guardian, roles.factory, { timelockS: MAINNET_TIMELOCK_S, repinDelayS: MAINNET_REPIN_DELAY_S, pins });
}

export async function vaultParamsFor(roles: Pick<MainnetRoles, 'admin' | 'keeper' | 'guardian' | 'treasury'>, usdcMint: Address) {
  return vaultParams(roles.admin, roles.keeper, roles.guardian, await ata(roles.treasury, usdcMint), MAINNET_TIMELOCK_S);
}

export async function mainnetBootstrap(i: BootstrapInput): Promise<BootstrapState> {
  const { chain, ctx, runner, roles, log } = i;
  const k = ctx.keys;
  const mint = ctx.usdcMint;
  const send = runner.o.send;
  const deployer = runner.o.deployer;
  const planned = new Set<Address>();
  const exists = async (a: Address) => planned.has(a) || (await chain.getAccounts([a]))[0].exists;

  // 0a. USDC accounts (the treasury's must exist before the first fee sweep; the prover's earns bounties)
  const owners: [string, Address][] = [
    ['treasury', roles.treasury],
    ['admin', roles.admin],
    ['prover', roles.prover],
    ['keeper', roles.keeper],
    ['factory', roles.factory],
  ];
  const atas = await Promise.all(owners.map(([, w]) => ata(w, mint)));
  const accs = await chain.getAccounts(atas);
  const missing = owners.filter((_, j) => !accs[j].exists);
  if (missing.length) await runner.run('deployer', await Promise.all(missing.map(([, w]) => createAtaIx(deployer, w, mint))), `create USDC accounts: ${missing.map(([n]) => n).join(', ')}`, 200_000);
  else log('role USDC accounts exist, skipped');

  // 0b. SOL top-ups (a balance under half its target is raised to the target)
  const who: Record<MainnetFundTarget, Address> = { admin: roles.admin, guardian: roles.guardian, factory: roles.factory, keeper: roles.keeper, prover: roles.prover, marketAuthority: k.marketAuthority, vaultAuthority: k.vaultAuthority };
  const tops: Instruction[] = [];
  const topped: string[] = [];
  for (const [t, want] of Object.entries(MAINNET_SOL_TARGETS) as [MainnetFundTarget, bigint][]) {
    const bal = await chain.balance(who[t]);
    if (bal * 2n < want) {
      tops.push(transferSolIx(deployer, who[t], want - bal));
      topped.push(`${t} +${Number(want - bal) / 1e9}`);
    }
  }
  if (tops.length) {
    const total = tops.reduce((a, ix) => a + new DataView((ix.data as Uint8Array).buffer).getBigUint64(4, true), 0n);
    const have = await chain.balance(deployer.address);
    if (send && have < total + 50_000_000n) throw new Error(`the deployer holds ${Number(have) / 1e9} SOL; the top-ups need ${Number(total) / 1e9} SOL + fees (docs/MAINNET.md "Budget")`);
    await runner.run('deployer', tops, `fund ${topped.join(', ')} SOL`, 50_000);
  } else log('roles funded, nothing to top up');

  // 1. Config (staged, P1-H1): mainnet pins, USDC, 72 h / 24 h, PolicyParams::DEFAULT
  if (!(await exists(k.config))) {
    const params = configParamsFor(roles, i.pins);
    const bytes = rungsGen.getConfigParamsEncoder().encode(params) as Uint8Array;
    for (const [j, ix] of stageWriteIxs(ctx, deployer, STAGE_KIND_CONFIG, bytes).entries()) await runner.run('deployer', [ix], `stage_write (config chunk ${j}, ${bytes.length} B total)`);
    const init = await rungsGen.getInitializeConfigInstructionAsync(
      { deployer, programData: k.rungsProgramData, config: k.config, stage: k.stageConfig, marketAuthority: k.marketAuthority, usdcMint: mint, feeAccount: k.creatorUsdc, instructions: SYSVAR_INSTRUCTIONS, paramsHash: sha256(bytes) },
      { programAddress: ctx.ids.rungs },
    );
    await runner.run('deployer', [init], 'initialize_config (mainnet pins, USDC, timelock 72 h, re-pin 24 h; sales paused)');
    if (!send) planned.add(k.config);
  } else log('config exists, skipped');

  // 2. Vault: VaultParams::recoverable_first, 72 h
  if (!(await exists(k.vault))) {
    const ix = await vaultGen.getInitializeVaultInstructionAsync(
      { deployer, programData: k.vaultProgramData, vault: k.vault, vaultAuthority: k.vaultAuthority, usdcMint: mint, reserve: k.reserve, feePool: k.feePool, bountyPool: k.bountyPool, captainsPool: k.captainsPool, instructions: SYSVAR_INSTRUCTIONS, params: await vaultParamsFor(roles, mint) },
      { programAddress: ctx.ids.vault },
    );
    await runner.run('deployer', [ix], 'initialize_vault (recoverable_first, timelock 72 h)');
    if (!send) planned.add(k.vault);
  } else log('vault exists, skipped');

  // 3. Tables v1 = the calibrated launch table (admin)
  const admin = runner.signer('admin');
  let tablesQueued = false;
  if (!(await exists(ctx.tables))) {
    const bytes = rungsGen.getTablesParamsEncoder().encode(i.tables.params) as Uint8Array;
    for (const [j, ix] of stageWriteIxs(ctx, admin, STAGE_KIND_TABLES, bytes).entries()) await runner.run('admin', [ix], `stage_write (tables chunk ${j}, ${bytes.length} B total)`);
    const ix = await rungsGen.getUpdateTablesInstructionAsync(
      { admin, config: k.config, tables: ctx.tables, stage: k.stageTables, instructions: SYSVAR_INSTRUCTIONS, version: ctx.tablesVersion, paramsHash: sha256(bytes) },
      { programAddress: ctx.ids.rungs },
    );
    await runner.run('admin', [ix], `update_tables (v${ctx.tablesVersion} = ${relative(REPO, i.tables.source) || i.tables.source}, params ${i.tables.sha256.slice(0, 12)}…)`);
    tablesQueued = true;
  } else log('tables v1 exist, skipped');

  // 4. activation (permissionless) once the ETA has passed
  const now = await chain.now();
  const [cfgInfo, tabInfo] = await chain.getAccounts([k.config, ctx.tables]);
  const cfg = cfgInfo.exists ? rungsGen.getConfigDecoder().decode(cfgInfo.data) : undefined;
  const tab = tabInfo.exists ? rungsGen.getTablesDecoder().decode(tabInfo.data) : undefined;
  let active = (cfg?.activeTablesVersion ?? 0) >= ctx.tablesVersion;
  let activationEta: bigint | undefined;
  const activeBefore = cfg?.activeTablesVersion ?? 0;
  const timelockS = cfg?.params.timelockS ?? MAINNET_TIMELOCK_S;
  if (!active && tab && tab.status === 0) {
    // the ETA activate_tables checks (docs/TABLES.md V2.19 S3/S4): v1 staged with none active = staged_at + 1 h
    const eta: bigint = tablesActivationEta(activeBefore, tab.activatesAt, tab.stagedAt, timelockS);
    activationEta = eta;
    if (now >= eta) {
      const ix = await rungsGen.getActivateTablesInstructionAsync({ config: k.config, tables: ctx.tables }, { programAddress: ctx.ids.rungs });
      await runner.run('deployer', [ix], `activate_tables (v${ctx.tablesVersion})`, 150_000);
      active = true; // a dry run plans the next steps as if it landed
    } else
      log(
        `tables v${ctx.tablesVersion} staged at ${new Date(Number(tab.stagedAt) * 1000).toISOString()}: activate_tables possible at ${new Date(Number(eta) * 1000).toISOString()} (in ${(Number(eta - now) / 3600).toFixed(2)} h)` +
          (activeBefore === 0 ? `, the first version's cancel window (cancel_tables by the admin withdraws a mistaken v${ctx.tablesVersion} until then)` : '') +
          '; re-run bootstrap (with --sigma) then to send activate_tables and init_vol',
      );
  } else if (!active && tablesQueued) {
    // V2.19 S3: the first version waits min(timelock, 1 h) from its staging; a later one the full timelock
    const first = activeBefore === 0;
    const eta: bigint = tablesEta(activeBefore, now, timelockS);
    activationEta = eta;
    log(
      first
        ? `dry run / Squads: once update_tables lands${runner.external('admin') ? ' (after the proposals execute)' : ''}, the first tables version can be activated ${Number(eta - now) / 3600} h later (its cancel window, docs/TABLES.md V2.19 S3; ≈ ${new Date(Number(eta) * 1000).toISOString()} if it landed now): re-run bootstrap (with --sigma) after that to send activate_tables and init_vol`
        : `dry run / Squads: once update_tables lands, activate_tables is possible at the ETA = landing + timelock (≈ ${new Date(Number(eta) * 1000).toISOString()})`,
    );
  }

  // 5. samplers at the current realised σ̂, once the tables are active (the sampler starts then)
  const vols = await chain.getAccounts([ctx.vol[ASSET.BTC], ctx.vol[ASSET.SOL]]);
  const volState = { BTC: vols[0].exists, SOL: vols[1].exists };
  if (active) {
    for (const [name, asset] of [
      ['BTC', ASSET.BTC],
      ['SOL', ASSET.SOL],
    ] as const) {
      if (volState[name]) continue;
      if (!i.sigmaBps) {
        if (send) throw new Error('init_vol needs the current realised σ̂: pass --sigma BTC=<% a year>,SOL=<% a year> (`airbag mainnet sigma` prints it)');
        log(`dry run: init_vol ${name} not planned without --sigma`);
        continue;
      }
      const ix = await rungsGen.getInitVolInstructionAsync({ admin, config: k.config, vol: ctx.vol[asset], instructions: SYSVAR_INSTRUCTIONS, asset, initialSigmaBps: i.sigmaBps[name] }, { programAddress: ctx.ids.rungs });
      await runner.run('admin', [ix], `init_vol (${name}, σ ${Number(i.sigmaBps[name]) / 100} %)`, 100_000);
    }
  } else log('init_vol waits for the active tables (the sampler starts at activation; σ̂ is set then, from the current realised volatility)');

  // 6. team capital
  const [vaultInfo] = await chain.getAccounts([k.vault]);
  const teamDeposits = vaultInfo.exists ? vaultGen.getVaultDecoder().decode(vaultInfo.data).teamDeposits : 0n;
  if (teamDeposits === 0n && i.deposit > 0n) {
    const src = await ata(roles.admin, mint);
    const bal = (await tokenBalance(chain, roles.admin, mint)) ?? 0n;
    if (bal < i.deposit) {
      const msg = `the admin's USDC account ${src} holds $${Number(bal) / 1e6}; the deposit needs $${Number(i.deposit) / 1e6}`;
      if (send && !runner.external('admin')) throw new Error(msg);
      log(`WARNING ${msg}`);
    }
    const ix = await vaultGen.getTeamDepositInstructionAsync({ admin, vault: k.vault, source: src, reserve: k.reserve, instructions: SYSVAR_INSTRUCTIONS, amount: i.deposit }, { programAddress: ctx.ids.vault });
    await runner.run('admin', [ix], `team_deposit ($${Number(i.deposit) / 1e6})`, 100_000);
  } else log('team deposit already made (top up with `airbag mainnet deposit`)', { teamDeposits: Number(teamDeposits) / 1e6 });

  // what the chain shows now (a dry run changed nothing)
  const [c2, t2, v2, vb, vs] = await chain.getAccounts([k.config, ctx.tables, k.vault, ctx.vol[ASSET.BTC], ctx.vol[ASSET.SOL]]);
  const cfgNow = c2.exists ? rungsGen.getConfigDecoder().decode(c2.data) : undefined;
  const tabNow = t2.exists ? rungsGen.getTablesDecoder().decode(t2.data) : undefined;
  const depNow = v2.exists ? vaultGen.getVaultDecoder().decode(v2.data).teamDeposits : 0n;
  const activeNow = (cfgNow?.activeTablesVersion ?? 0) >= ctx.tablesVersion;
  const pending: string[] = [];
  if (!cfgNow) pending.push('initialize_config');
  if (!v2.exists) pending.push('initialize_vault');
  if (!tabNow) pending.push('update_tables');
  if (!activeNow) pending.push(activationEta ? `activate_tables at ${new Date(Number(activationEta) * 1000).toISOString()}` : 'activate_tables');
  if (!vb.exists || !vs.exists) pending.push('init_vol BTC/SOL (after activation, at the current σ̂)');
  if (depNow === 0n) pending.push('team_deposit');
  if (runner.proposals.length) pending.push(`${runner.proposals.length} Squads proposal(s): propose, approve and execute them in order, then re-run`);
  if (!(await chain.getAccounts([PM_AMM_DAO_USDC_ATA]))[0].exists) pending.push(`the pm-AMM DAO USDC account ${PM_AMM_DAO_USDC_ATA} is missing (every pm-AMM swap needs it)`);
  return {
    config: Boolean(cfgNow),
    vault: v2.exists,
    tables: { exists: Boolean(tabNow), status: tabNow?.status, activatesAt: tabNow?.activatesAt, activeVersion: cfgNow?.activeTablesVersion ?? 0 },
    vol: { BTC: vb.exists, SOL: vs.exists },
    teamDeposits: depNow,
    salesPaused: cfgNow?.salesPaused,
    pending,
    activationEta,
  };
}

/** `--sigma BTC=52,SOL=78` (annualised %) → bps; within the program's plausible range. */
export function parseSigma(v: string | undefined): { BTC: bigint; SOL: bigint } | undefined {
  if (!v) return undefined;
  const out: Partial<Record<'BTC' | 'SOL', bigint>> = {};
  for (const part of v.split(',')) {
    const m = /^\s*(BTC|SOL)\s*=\s*(\d{1,3}(?:\.\d{1,2})?)\s*%?\s*$/i.exec(part);
    if (!m) throw new Error(`--sigma "${part}": expected BTC=<percent>,SOL=<percent> (annualised)`);
    const pct = Number(m[2]);
    if (!(pct >= 10 && pct <= 300)) throw new Error(`--sigma ${m[1]}=${pct} %: outside 10–300 % a year`);
    out[m[1].toUpperCase() as 'BTC' | 'SOL'] = BigInt(Math.round(pct * 100));
  }
  if (out.BTC === undefined || out.SOL === undefined) throw new Error('--sigma needs both BTC and SOL');
  return out as { BTC: bigint; SOL: bigint };
}

export const usdToBase = (usd: number): bigint => {
  if (!(usd >= 0) || !Number.isFinite(usd)) throw new Error(`not an amount: ${usd}`);
  return BigInt(Math.round(usd * 100)) * (USD / 100n);
};
