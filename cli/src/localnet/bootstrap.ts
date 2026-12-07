/**
 * One-time initialisation of an Airbag deployment, every transaction under the
 * packet limit, in the order the VM suite boots (tests/litesvm/src/world.rs
 * `World::boot_custom` + `boot_config`, review P1-H1). The localnet runs it from
 * `airbag localnet up`; devnet from `airbag devnet bootstrap` (src/devnet), with its
 * own pins, collateral mint and the default policy.
 *
 *  1. deployer: `stage_write` chunks of ConfigParams → `initialize_config(sha256)`;
 *  2. deployer: `initialize_vault(VaultParams::recoverable_first)`;
 *  3. admin: stage TablesParams → `update_tables(1, sha256)` (localnet: suite tables unless
 *     `--tables`; devnet: the calibrated tables/launch-v2.json, docs/TABLES.md);
 *  4. admin: `init_vol` BTC (σ 50 %) and SOL (σ 80 %);
 *  5. admin: `team_deposit` from the team wallet;
 *  6. anyone: `activate_tables` (at once: the first version waits min(timelock_s, 1 h),
 *     docs/TABLES.md V2.19 S3, which is 0 with the devnet-feature build's 0 timelock the
 *     localnet and devnet use; a deployment with a timelock stops here and is re-run after
 *     the ETA);
 *  7. admin: `set_pause(false, false)` (open sales).
 * Every step is skipped when its account already shows it done, so a re-run is safe.
 * The collateral mint is `ctx.usdcMint` (the deployment's, never the USDC_MINT constant).
 *
 * With `dryRun` nothing is sent: each transaction is built, signed and sized, and
 * (with `simulate`) simulated; steps that depend on an earlier planned step assume it
 * landed.
 */
import { createHash } from 'node:crypto';
import type { Address, Instruction, KeyPairSigner } from '@solana/kit';
import {
  ASSET,
  type ManifestPins,
  STAGE_KIND_CONFIG,
  STAGE_KIND_TABLES,
  SYSVAR_INSTRUCTIONS,
  type AirbagContext,
  ata,
  rungs as rungsGen,
  signAndEncode,
  simpleTx,
  stageWriteIxs,
  tablesActivationEta,
  vault as vaultGen,
} from '@airbag/sdk';
import type { RpcChain } from '@airbag/archivist-prover/kit';

import { HOUR, type PolicyOverrides, configParams, suiteTables, vaultParams } from './params.js';

export interface BootstrapKeys {
  deployer: KeyPairSigner;
  admin: KeyPairSigner;
  guardian: KeyPairSigner;
  factory: KeyPairSigner;
  keeper: KeyPairSigner;
  treasuryOwner: KeyPairSigner;
}

export interface BootstrapOptions {
  chain: RpcChain;
  ctx: AirbagContext;
  keys: BootstrapKeys;
  /** Team deposit into the reserve (collateral base units). */
  deposit: bigint;
  policy?: PolicyOverrides;
  /** Dependency pins (default: the mainnet pins the localnet genesis reproduces). */
  pins?: ManifestPins;
  /** Tables version 1, format v2 (default: `suiteTables()`; devnet passes the calibrated tables/launch-v2.json, docs/TABLES.md). */
  tables?: rungsGen.TablesParamsArgs;
  /** Config timelock and re-pin delay (default 0: the devnet-feature airbag_rungs build accepts it). */
  timelockS?: bigint;
  repinDelayS?: bigint;
  /** Vault timelock (default 72 h: the vault is the deploy build, linked against airbag_rungs without `devnet`). */
  vaultTimelockS?: bigint;
  /** Build, sign and size every transaction but send nothing. */
  dryRun?: boolean;
  /** With `dryRun`: also simulate each transaction (read-only RPC). */
  simulate?: boolean;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface TxRecord {
  label: string;
  signature: string;
  ok: boolean;
  cu?: number;
  size: number;
  err?: string;
  /** Dry run: not sent. */
  planned?: boolean;
  signers?: string[];
}

export async function sendIxs(chain: RpcChain, payer: KeyPairSigner, ixs: Instruction[], label: string, cu = 400_000, log?: BootstrapOptions['log']): Promise<TxRecord> {
  const lifetime = await chain.latestBlockhash();
  const wire = await signAndEncode(simpleTx(payer, ixs, cu, { lifetime }));
  const r = await chain.send(wire, { lastValidBlockHeight: lifetime.lastValidBlockHeight });
  const rec: TxRecord = { label, signature: r.signature, ok: r.ok, cu: r.cu, size: wire.size, err: r.err };
  log?.(r.ok ? `ok  ${label}` : `FAILED ${label}`, { signature: r.signature, cu: r.cu, size: wire.size, ...(r.ok ? {} : { err: r.err, logs: r.logs?.slice(-8) }) });
  if (!r.ok) throw new Error(`${label} failed: ${r.err}\n${(r.logs ?? []).slice(-12).join('\n')}`);
  return rec;
}

/** Dry-run twin of `sendIxs`: builds, signs and sizes the transaction (and optionally simulates it); sends nothing. */
export async function planIxs(chain: RpcChain, payer: KeyPairSigner, ixs: Instruction[], label: string, cu = 400_000, o: { simulate?: boolean; log?: BootstrapOptions['log'] } = {}): Promise<TxRecord> {
  const lifetime = await chain.latestBlockhash();
  const wire = await signAndEncode(simpleTx(payer, ixs, cu, { lifetime }));
  const signers = [...new Set([payer.address, ...ixs.flatMap((ix) => (ix.accounts ?? []).filter((a) => 'signer' in a).map((a) => a.address))])];
  const rec: TxRecord = { label, signature: wire.signature, ok: true, size: wire.size, planned: true, signers };
  if (o.simulate) {
    const r = await chain.simulate(wire);
    rec.ok = r.ok;
    rec.cu = r.cu;
    rec.err = r.err;
  }
  o.log?.(`plan ${label}`, { size: wire.size, cuLimit: cu, signers, programs: [...new Set(ixs.map((ix) => ix.programAddress))], ...(o.simulate ? { simulated: rec.ok ? 'ok' : rec.err, cu: rec.cu } : {}) });
  return rec;
}

const sha256 = (b: Uint8Array) => Uint8Array.from(createHash('sha256').update(b).digest());

export async function bootstrap(o: BootstrapOptions): Promise<TxRecord[]> {
  const { chain, ctx, keys, log } = o;
  const k = ctx.keys;
  const mint = ctx.usdcMint;
  const out: TxRecord[] = [];
  const send = async (payer: KeyPairSigner, ixs: Instruction[], label: string, cu?: number) =>
    out.push(o.dryRun ? await planIxs(chain, payer, ixs, label, cu, { simulate: o.simulate, log }) : await sendIxs(chain, payer, ixs, label, cu, log));
  const planned = new Set<Address>();
  const exists = async (a: Address) => planned.has(a) || (await chain.getAccounts([a]))[0].exists;

  const treasuryUsdc = await ata(keys.treasuryOwner.address, mint);
  const teamWallet = await ata(keys.admin.address, mint);

  // 1. config (staged, P1-H1)
  if (!(await exists(k.config))) {
    const params = configParams(keys.admin.address, keys.guardian.address, keys.factory.address, { timelockS: o.timelockS ?? 0n, repinDelayS: o.repinDelayS ?? 0n, policy: o.policy, pins: o.pins });
    const bytes = rungsGen.getConfigParamsEncoder().encode(params) as Uint8Array;
    for (const [i, ix] of stageWriteIxs(ctx, keys.deployer, STAGE_KIND_CONFIG, bytes).entries()) await send(keys.deployer, [ix], `stage_write (config chunk ${i}, ${bytes.length} B total)`);
    const init = await rungsGen.getInitializeConfigInstructionAsync(
      { deployer: keys.deployer, programData: k.rungsProgramData, config: k.config, stage: k.stageConfig, marketAuthority: k.marketAuthority, usdcMint: mint, feeAccount: k.creatorUsdc, instructions: SYSVAR_INSTRUCTIONS, paramsHash: sha256(bytes) },
      { programAddress: ctx.ids.rungs },
    );
    await send(keys.deployer, [init], 'initialize_config (from the stage)');
    if (o.dryRun) planned.add(k.config);
  } else log('config exists, skipped');

  // 2. vault
  if (!(await exists(k.vault))) {
    // the vault keeps the 72 h floor: it is the deploy build, linked against airbag_rungs without `devnet`
    const vp = vaultParams(keys.admin.address, keys.keeper.address, keys.guardian.address, treasuryUsdc, o.vaultTimelockS ?? 72n * HOUR);
    const ix = await vaultGen.getInitializeVaultInstructionAsync(
      { deployer: keys.deployer, programData: k.vaultProgramData, vault: k.vault, vaultAuthority: k.vaultAuthority, usdcMint: mint, reserve: k.reserve, feePool: k.feePool, bountyPool: k.bountyPool, captainsPool: k.captainsPool, instructions: SYSVAR_INSTRUCTIONS, params: vp },
      { programAddress: ctx.ids.vault },
    );
    await send(keys.deployer, [ix], 'initialize_vault (recoverable_first)');
    if (o.dryRun) planned.add(k.vault);
  } else log('vault exists, skipped');

  // 3. tables v1 (staged)
  if (!(await exists(ctx.tables))) {
    const bytes = rungsGen.getTablesParamsEncoder().encode(o.tables ?? suiteTables()) as Uint8Array;
    for (const [i, ix] of stageWriteIxs(ctx, keys.admin, STAGE_KIND_TABLES, bytes).entries()) await send(keys.admin, [ix], `stage_write (tables chunk ${i}, ${bytes.length} B total)`);
    const ix = await rungsGen.getUpdateTablesInstructionAsync(
      { admin: keys.admin, config: k.config, tables: ctx.tables, stage: k.stageTables, instructions: SYSVAR_INSTRUCTIONS, version: ctx.tablesVersion, paramsHash: sha256(bytes) },
      { programAddress: ctx.ids.rungs },
    );
    await send(keys.admin, [ix], 'update_tables (v1, from the stage)');
    if (o.dryRun) planned.add(ctx.tables);
  } else log('tables exist, skipped');

  // 4. samplers
  for (const [asset, sigma] of [
    [ASSET.BTC, 5_000n],
    [ASSET.SOL, 8_000n],
  ] as const) {
    if (await exists(ctx.vol[asset])) continue;
    const ix = await rungsGen.getInitVolInstructionAsync({ admin: keys.admin, config: k.config, vol: ctx.vol[asset], instructions: SYSVAR_INSTRUCTIONS, asset, initialSigmaBps: sigma }, { programAddress: ctx.ids.rungs });
    await send(keys.admin, [ix], `init_vol (${asset === ASSET.BTC ? 'BTC' : 'SOL'}, σ ${Number(sigma) / 100} %)`);
  }

  // 5. team capital
  const [vaultInfo] = await chain.getAccounts([k.vault]);
  const teamDeposits = vaultInfo.exists ? vaultGen.getVaultDecoder().decode(vaultInfo.data).teamDeposits : 0n;
  if (teamDeposits === 0n && o.deposit > 0n) {
    const ix = await vaultGen.getTeamDepositInstructionAsync({ admin: keys.admin, vault: k.vault, source: teamWallet, reserve: k.reserve, instructions: SYSVAR_INSTRUCTIONS, amount: o.deposit }, { programAddress: ctx.ids.vault });
    await send(keys.admin, [ix], `team_deposit ($${Number(o.deposit) / 1e6})`);
  }

  // 6. activate tables, 7. open sales
  const [cfgInfo, tabInfo] = await chain.getAccounts([k.config, ctx.tables]);
  const cfg = cfgInfo.exists ? rungsGen.getConfigDecoder().decode(cfgInfo.data) : undefined;
  const tab = tabInfo.exists ? rungsGen.getTablesDecoder().decode(tabInfo.data) : undefined;
  if (!cfg || cfg.activeTablesVersion !== ctx.tablesVersion) {
    // the ETA activate_tables checks (V2.19 S3/S4): the staging second with a 0 timelock
    const eta = cfg && tab ? tablesActivationEta(cfg.activeTablesVersion, tab.activatesAt, tab.stagedAt, cfg.params.timelockS) : 0n;
    const now = cfg && tab ? await chain.now() : 0n;
    if (eta > now) {
      log(`activate_tables (v1) waits until ${new Date(Number(eta) * 1000).toISOString()} (the first version waits min(timelock ${cfg!.params.timelockS} s, 1 h)): re-run the bootstrap then; sales stay paused`);
      return out;
    }
    const ix = await rungsGen.getActivateTablesInstructionAsync({ config: k.config, tables: ctx.tables }, { programAddress: ctx.ids.rungs });
    await send(keys.admin, [ix], 'activate_tables (v1)');
  }
  if (!cfg || cfg.salesPaused || cfg.reanchorPaused) {
    const ix = await rungsGen.getSetPauseInstructionAsync({ signer: keys.admin, config: k.config, instructions: SYSVAR_INSTRUCTIONS, salesPaused: false, reanchorPaused: false }, { programAddress: ctx.ids.rungs });
    await send(keys.admin, [ix], 'set_pause (open sales)');
  }
  return out;
}
