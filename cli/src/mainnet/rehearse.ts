/**
 * `airbag mainnet rehearse`: the mainnet commands against a LOCAL mainnet-shaped
 * validator, so the bootstrap the owner will run has run end to end on the real
 * programs first. Nothing leaves this machine.
 *
 * The validator differs from devnet's rehearsal where mainnet differs from devnet:
 * - airbag_rungs is the DEPLOY build (target/deploy: the 72 h timelock and 24 h re-pin
 *   floors), like vault and claims; nothing is the `devnet`-feature build;
 * - the pinned dependencies carry the MAINNET slots (the localnet genesis's), with the
 *   mainnet ELFs; USDC at its mainnet address, minted by a local authority;
 * - the admin is an EXTERNAL address (a stand-in for the Squads admin vault): the CLI
 *   only knows its address and writes its steps as proposal files; the rehearsal then
 *   "executes" each proposal by signing the exported instructions with the stand-in key,
 *   which proves the files carry the right instructions. The guardian is a local key.
 * Then: keys → pins --write → bootstrap (dry run with simulation, send, proposals
 * executed) → re-run with --sigma: the first tables version activates at once
 * (docs/TABLES.md V2.18) and init_vol is proposed → proposals executed → re-run (nothing
 * left) → the checks (72 h / 24 h, mainnet pins, USDC, sales paused, Tables v1 active with
 * activates_at = staged_at) → a second tables version staged by the admin stand-in: its
 * ETA is staged_at + 72 h and activate_tables is refused before it → `sales open --canary`
 * planned as a Squads proposal (preconditions met; not executed, sales stay paused) →
 * `deposit` → withdraw request / execute refused before the ETA / cancel by the guardian →
 * upgrade authority moved to the Squads upgrade-vault stand-in with `solana program
 * set-upgrade-authority` → status → canary checklist and report. Everything stays in
 * scripts/mainnet/.rehearsal.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccountRole, type Instruction, type KeyPairSigner } from '@solana/kit';
import { USDC_MINT, rungs as rungsGen, vault as vaultGen } from '@airbag/sdk';
import { type CliArgs, RpcChain, persistentKeypair } from '@airbag/archivist-prover/kit';

import { sendIxs } from '../localnet/bootstrap.js';
import { LOCAL_GUARDIANS, guardianKeysFromSeed, writeGenesis } from '../localnet/genesis.js';
import { agavePath, rpcAlive, startValidator, stopValidator } from '../localnet/validator.js';
import { repo } from '../util/paths.js';
import { SOL } from './budget.js';
import { mainnetAdminCmd, mainnetBootstrapCmd, mainnetCanaryCmd, mainnetContext, mainnetKeys, mainnetPinsCmd, mainnetStatus } from './commands.js';
import { type MainnetOptions, emptyMainnetManifest, updateMainnetManifest } from './env.js';
import type { SquadsProposal } from './tx.js';
import { MAINNET_REPIN_DELAY_S, MAINNET_TIMELOCK_S } from './bootstrap.js';
import { expectedMainnetPins } from './pins.js';

export const MAINNET_REHEARSAL_DIR = repo('scripts', 'mainnet', '.rehearsal');

/** Rebuilds a proposal's instructions with the stand-in vault key as their signer. */
export function proposalInstructions(p: SquadsProposal, vault: KeyPairSigner): Instruction[] {
  return p.instructions.map((ix) => ({
    programAddress: ix.programId,
    accounts: ix.accounts.map((a) => {
      const role = a.isSigner ? (a.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : a.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY;
      if (a.isSigner && a.pubkey !== vault.address) throw new Error(`proposal ${p.n} needs a signer other than the vault: ${a.pubkey}`);
      return a.isSigner ? { address: a.pubkey, role, signer: vault } : { address: a.pubkey, role };
    }),
    data: new Uint8Array(Buffer.from(ix.dataBase64, 'base64')),
  }));
}

/** Runs a CLI command function, capturing what it prints. */
async function quiet<T>(f: () => Promise<T>): Promise<{ value?: T; out: string; error?: string }> {
  const w = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((c: string | Uint8Array) => {
    out += typeof c === 'string' ? c : Buffer.from(c).toString();
    return true;
  }) as typeof process.stdout.write;
  try {
    return { value: await f(), out };
  } catch (e) {
    return { out, error: e instanceof Error ? e.message : String(e) };
  } finally {
    process.stdout.write = w;
  }
}

export async function mainnetRehearse(base: MainnetOptions, f: CliArgs['flags']): Promise<number> {
  const st = MAINNET_REHEARSAL_DIR;
  const t0 = Date.now();
  const report: Record<string, unknown> = { startedAt: new Date().toISOString(), steps: [] };
  const steps = report.steps as { t: number; step: string; ok: boolean; extra?: unknown }[];
  const say = (step: string, extra?: unknown, ok = true) => {
    steps.push({ t: (Date.now() - t0) / 1000, step, ok, extra });
    base.log(`rehearsal: ${ok ? 'ok ' : 'FAIL'} ${step}`, extra as Record<string, unknown> | undefined);
  };
  const save = () => writeFileSync(join(st, 'report.json'), JSON.stringify(report, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1));

  stopValidator(st);
  rmSync(st, { recursive: true, force: true });
  mkdirSync(st, { recursive: true });
  const rpcUrl = 'http://127.0.0.1:8899';
  if (await rpcAlive(rpcUrl)) throw new Error(`${rpcUrl} is in use: stop the localnet first (scripts/localnet/down.sh)`);
  const manifestPath = join(st, 'mainnet.json');
  writeFileSync(manifestPath, JSON.stringify({ ...emptyMainnetManifest(), note: 'LOCAL REHEARSAL manifest (scripts/mainnet/.rehearsal)' }, null, 2));
  const o: MainnetOptions = { ...base, rpcUrl, keysDir: join(st, 'keys'), manifestPath, buildsDir: 'target/deploy', allowLocal: true, send: false, simulate: false, outDir: st, priorityFee: 0n, json: true, log: (m, e) => process.stderr.write(`[mainnet] ${m}${e ? ' ' + JSON.stringify(e, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)) : ''}\n`) };
  const sendO: MainnetOptions = { ...o, send: true };

  try {
    // 1. keys: a hand-made deployer stand-in, the keepers' keys, a LOCAL guardian; the admin, treasury and upgrade vault are external addresses
    const deployer = await persistentKeypair(o.keysDir, 'deployer');
    const guardian = await persistentKeypair(o.keysDir, 'guardian');
    const adminVault = await persistentKeypair(join(st, 'vaults'), 'admin');
    const upgradeVault = await persistentKeypair(join(st, 'vaults'), 'upgrade');
    const treasury = await persistentKeypair(join(st, 'vaults'), 'treasury');
    const keys = await quiet(() => mainnetKeys(o, { admin: adminVault.address, treasury: treasury.address, 'upgrade-authority': upgradeVault.address }));
    say('keys: hot keys created, cold roles recorded (admin = Squads stand-in, external)', { deployer: deployer.address, admin: adminVault.address, guardian: guardian.address, exit: keys.value, error: keys.error }, keys.value === 0);

    // 2. genesis: the three DEPLOY builds, mainnet pin slots and ELFs, USDC at its mainnet address; the admin vault holds $1,000
    const guardians = guardianKeysFromSeed(Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).toString('hex'), LOCAL_GUARDIANS);
    const g = await writeGenesis({
      dir: join(st, 'genesis'),
      rungsSo: repo('target/deploy/airbag_rungs.so'),
      vaultSo: repo('target/deploy/airbag_vault.so'),
      claimsSo: repo('target/deploy/airbag_claims.so'),
      deployer: deployer.address,
      usdcMintAuthority: deployer.address,
      fund: [
        { address: deployer.address, lamports: 100n * SOL },
        { address: guardian.address, lamports: SOL / 10n },
      ],
      usdc: [{ owner: adminVault.address, amount: 1_000_000_000n }],
      localGuardians: guardians.map((x) => x.eth),
    });
    const v = await startValidator({ stateDir: st, accountsDir: g.accountsDir, extraArgs: g.args });
    say('validator (mainnet-shaped: deploy builds, mainnet slots, USDC)', { pid: v.pid });
    const chain = new RpcChain(rpcUrl, 'confirmed');
    const ctx = await mainnetContext();

    // 3. pins
    const pins = await quiet(() => mainnetPinsCmd(o, true));
    say('pins --write (mainnet slots; Hawkeye absent locally)', { exit: pins.value, error: pins.error }, pins.value === 0);

    // 4. bootstrap: dry run + simulation, then send; the admin's steps become proposal files
    const dry = await quiet(() => mainnetBootstrapCmd({ ...o, simulate: true }, { deposit: '500' }));
    const dryOut = dry.out ? (JSON.parse(dry.out) as { txs: { label: string; mode: string }[] }) : undefined;
    say('bootstrap --dry-run --simulate: every transaction planned, nothing sent', { exit: dry.value, error: dry.error, planned: dryOut?.txs.length, squads: dryOut?.txs.filter((x) => x.mode === 'squads').length }, dry.value === 0 && (dryOut?.txs.length ?? 0) >= 10);
    const [cfgBefore] = await chain.getAccounts([ctx.keys.config]);
    say('dry run sent nothing (no Config on chain)', undefined, !cfgBefore.exists);
    const run1 = await quiet(() => mainnetBootstrapCmd(sendO, { deposit: '500' }));
    const out1 = JSON.parse(run1.out || '{}') as { txs?: { label: string; mode: string; file?: string }[] };
    const files = (out1.txs ?? []).filter((x) => x.mode === 'squads').map((x) => x.file!);
    say('bootstrap (send): deployer steps sent, admin steps written as Squads proposals', { exit: run1.value, error: run1.error, sent: out1.txs?.filter((x) => x.mode === 'sent').map((x) => x.label), proposals: files.length }, run1.value === 0 && files.length === 8);

    // 5. "execute" the proposals in order, signed by the vault stand-in
    const execute = async (fs: string[]) => {
      const done: string[] = [];
      for (const file of fs) {
        const p = JSON.parse(readFileSync(file, 'utf8')) as SquadsProposal;
        const r = await sendIxs(chain, adminVault, proposalInstructions(p, adminVault), `squads #${p.n} ${p.label}`, 200_000);
        done.push(`${p.n} ${p.label}: ${r.ok ? 'ok' : r.err}`);
      }
      return done;
    };
    const executed = await execute(files);
    say('Squads proposals executed in order (6 tables chunks, update_tables, team_deposit)', { executed }, executed.length === files.length && executed.every((x) => x.endsWith(': ok')));

    // 6. re-run with --sigma: the first tables version activates at once (V2.18), init_vol is proposed
    const sigma = { deposit: '500', sigma: 'BTC=45,SOL=75' };
    const run2 = await quiet(() => mainnetBootstrapCmd(sendO, sigma));
    const out2 = JSON.parse(run2.out || '{}') as { txs?: { label: string; mode: string; file?: string }[]; state?: { pending: string[] } };
    const sent2 = (out2.txs ?? []).filter((x) => x.mode === 'sent').map((x) => x.label);
    const files2 = (out2.txs ?? []).filter((x) => x.mode === 'squads').map((x) => x.file!);
    say('bootstrap re-run: activate_tables sent at once (the first version), init_vol BTC/SOL proposed', { exit: run2.value, error: run2.error, sent: sent2, proposals: files2.length }, run2.value === 0 && sent2.some((l) => l.startsWith('activate_tables')) && files2.length === 2);
    const executed2 = await execute(files2);
    say('Squads proposals executed (init_vol BTC, SOL)', { executed: executed2 }, executed2.length === 2 && executed2.every((x) => x.endsWith(': ok')));
    const run3 = await quiet(() => mainnetBootstrapCmd(sendO, sigma));
    const out3 = JSON.parse(run3.out || '{}') as { txs?: { label: string; mode: string }[]; state?: { pending: string[] } };
    // only SOL top-ups may remain (the admin stand-in paid the stage, Tables and VolState rent while executing)
    const left = (out3.txs ?? []).filter((x) => !x.label.startsWith('fund '));
    say('bootstrap re-run: nothing left but SOL top-ups; nothing pending', { exit: run3.value, txs: out3.txs?.map((x) => `${x.mode}: ${x.label}`), pending: out3.state?.pending }, run3.value === 0 && left.length === 0 && (out3.state?.pending.length ?? 1) === 0);

    // 7. what the chain shows
    const [cfgI, tabI, vaultI] = await chain.getAccounts([ctx.keys.config, ctx.tables, ctx.keys.vault]);
    const cfg = rungsGen.getConfigDecoder().decode(cfgI.data);
    const tab = rungsGen.getTablesDecoder().decode(tabI.data);
    const vault = vaultGen.getVaultDecoder().decode(vaultI.data);
    const want = expectedMainnetPins();
    const checks = {
      timelockS: cfg.params.timelockS === MAINNET_TIMELOCK_S,
      repinDelayS: cfg.params.repinDelayS === MAINNET_REPIN_DELAY_S,
      pmAmmSlot: cfg.params.pmAmmSlot === want.pmAmmSlot,
      pins: cfg.params.pins.every((p, i) => p.slot === want.pins[i].slot),
      usdc: cfg.usdcMint === USDC_MINT && vault.usdcMint === USDC_MINT,
      admin: cfg.admin === adminVault.address && vault.admin === adminVault.address,
      guardian: cfg.params.guardian === guardian.address,
      salesPaused: cfg.salesPaused === true,
      tablesActive: tab.status === 1 && cfg.activeTablesVersion === 1,
      etaImmediate: tab.activatesAt === tab.stagedAt,
      vaultTimelock: vault.params.timelockS === MAINNET_TIMELOCK_S,
      deposit: vault.teamDeposits === 500_000_000n,
    };
    say('on chain: 72 h / 24 h, mainnet pins, USDC, Squads admin, sales paused, Tables v1 active (ETA = its staging second), $500 deposited', { checks, stagedAt: new Date(Number(tab.stagedAt) * 1000).toISOString() }, Object.values(checks).every(Boolean));

    // 8. a second tables version waits the 72 h timelock: staged by the admin stand-in, refused before its ETA
    {
      const { planIxs } = await import('../localnet/bootstrap.js');
      const { resolveTables } = await import('../tables/tables.js');
      const { STAGE_KIND_TABLES, SYSVAR_INSTRUCTIONS, airbagContext, stageWriteIxs } = await import('@airbag/sdk');
      const ctx2 = await airbagContext({ ids: ctx.ids, usdcMint: USDC_MINT, tablesVersion: 2 });
      const params = resolveTables('calibrated', 'calibrated').params;
      const bytes = rungsGen.getTablesParamsEncoder().encode(params) as Uint8Array;
      const staged: boolean[] = [];
      for (const ix of stageWriteIxs(ctx2, adminVault, STAGE_KIND_TABLES, bytes)) staged.push((await sendIxs(chain, adminVault, [ix], 'stage_write (tables v2)')).ok);
      const hash = new Uint8Array(createHash('sha256').update(bytes).digest());
      const up = await rungsGen.getUpdateTablesInstructionAsync(
        { admin: adminVault, config: ctx.keys.config, tables: ctx2.tables, stage: ctx.keys.stageTables, instructions: SYSVAR_INSTRUCTIONS, version: 2, paramsHash: hash },
        { programAddress: ctx.ids.rungs },
      );
      const u = await sendIxs(chain, adminVault, [up], 'update_tables (v2)', 200_000);
      const t2 = rungsGen.getTablesDecoder().decode((await chain.getAccounts([ctx2.tables]))[0].data);
      say('tables v2 staged after the first activation: ETA = staged_at + 72 h', { chunks: staged.length, updateOk: u.ok, activatesAt: new Date(Number(t2.activatesAt) * 1000).toISOString() }, staged.every(Boolean) && u.ok && t2.activatesAt - t2.stagedAt === MAINNET_TIMELOCK_S);
      const ix = await rungsGen.getActivateTablesInstructionAsync({ config: ctx.keys.config, tables: ctx2.tables }, { programAddress: ctx.ids.rungs });
      const r = await planIxs(chain, deployer, [ix], 'activate_tables (v2, before the ETA)', 150_000, { simulate: true });
      say('activate_tables (v2) before its ETA: refused by the program (TimelockNotElapsed)', { err: r.err }, !r.ok);
    }

    // 9. sales open --canary: preconditions met now; planned as a Squads proposal, not executed (sales stay paused)
    const open = await quiet(() => mainnetAdminCmd(sendO, 'sales', { command: 'mainnet', positional: ['sales', 'open'], flags: { canary: true } }));
    const openTxs = (JSON.parse(open.out || '{}') as { txs?: { mode: string; label: string }[] }).txs ?? [];
    const pausedStill = rungsGen.getConfigDecoder().decode((await chain.getAccounts([ctx.keys.config]))[0].data).salesPaused;
    say('sales open --canary: preconditions met (tables active at once, samplers, deposit); written as a Squads proposal, not executed', { exit: open.value, error: open.error, txs: openTxs.map((x) => `${x.mode}: ${x.label}`) }, open.value === 0 && openTxs.length === 1 && openTxs[0].mode === 'squads' && pausedStill === true);
    const dep = await quiet(() => mainnetAdminCmd(sendO, 'deposit', { command: 'mainnet', positional: ['deposit'], flags: { usd: '100' } }));
    const depFile = (JSON.parse(dep.out || '{}') as { txs?: { file?: string }[] }).txs?.[0]?.file;
    if (depFile) {
      const p = JSON.parse(readFileSync(depFile, 'utf8')) as SquadsProposal;
      await sendIxs(chain, adminVault, proposalInstructions(p, adminVault), `squads ${p.label}`);
    }
    const afterDep = vaultGen.getVaultDecoder().decode((await chain.getAccounts([ctx.keys.vault]))[0].data).teamDeposits;
    say('deposit --usd 100 (Squads proposal, executed)', { teamDeposits: Number(afterDep) / 1e6 }, afterDep === 600_000_000n);
    {
      const { createAtaIx } = await import('../devnet/tokens.js');
      await sendIxs(chain, deployer, [await createAtaIx(deployer, treasury.address, USDC_MINT)], 'treasury USDC account (idempotent)');
    }
    const wr = await quiet(() => mainnetAdminCmd(sendO, 'withdraw', { command: 'mainnet', positional: ['withdraw'], flags: { usd: '50', to: treasury.address } }));
    const wrFile = (JSON.parse(wr.out || '{}') as { txs?: { file?: string }[] }).txs?.[0]?.file;
    if (wrFile) {
      const p = JSON.parse(readFileSync(wrFile, 'utf8')) as SquadsProposal;
      await sendIxs(chain, adminVault, proposalInstructions(p, adminVault), `squads ${p.label}`);
    }
    const queued = vaultGen.getVaultDecoder().decode((await chain.getAccounts([ctx.keys.vault]))[0].data);
    const now = await chain.now();
    say('withdraw --usd 50: request_withdrawal queued with ETA ≈ now + 72 h', { eta: new Date(Number(queued.withdrawalEta) * 1000).toISOString() }, queued.withdrawalAmount === 50_000_000n && queued.withdrawalEta >= now + MAINNET_TIMELOCK_S - 120n);
    const ex = await quiet(() => mainnetAdminCmd({ ...o, simulate: true }, 'withdraw', { command: 'mainnet', positional: ['withdraw'], flags: { execute: true } }));
    const exTx = (JSON.parse(ex.out || '{}') as { txs?: { ok: boolean; err?: string }[] }).txs?.[0];
    say('withdraw --execute before the ETA: the simulation is refused', { err: exTx?.err }, exTx?.ok === false);
    const cancel = await quiet(() => mainnetAdminCmd(sendO, 'withdraw', { command: 'mainnet', positional: ['withdraw'], flags: { cancel: true } }));
    const cleared = vaultGen.getVaultDecoder().decode((await chain.getAccounts([ctx.keys.vault]))[0].data).withdrawalEta === 0n;
    say('withdraw --cancel by the local guardian key (sent directly)', { exit: cancel.value, error: cancel.error }, cancel.value === 0 && cleared);

    // 10. upgrade authority → the Squads upgrade vault stand-in (docs/MAINNET.md "Keys and custody")
    const moved: string[] = [];
    for (const id of [ctx.ids.rungs, ctx.ids.vault, ctx.ids.claims]) {
      const r = spawnSync('solana', ['--url', rpcUrl, '--keypair', join(o.keysDir, 'deployer.json'), 'program', 'set-upgrade-authority', id, '--upgrade-authority', join(o.keysDir, 'deployer.json'), '--new-upgrade-authority', upgradeVault.address, '--skip-new-upgrade-authority-signer-check'], { encoding: 'utf8', env: { ...process.env, PATH: agavePath() } });
      moved.push(`${id}: ${r.status === 0 ? 'moved' : r.stderr.trim().slice(0, 160)}`);
    }
    const st2 = await quiet(() => mainnetStatus(o));
    const progs = (JSON.parse(st2.out || '{}') as { programs?: { authorityIs?: string; matchesLocal?: boolean; isDeployBuild?: boolean; name: string }[] }).programs ?? [];
    say('upgrade authority moved to the Squads upgrade vault stand-in; status reads it', { moved, programs: progs.map((p) => `${p.name}: ${p.authorityIs}, matches ${p.matchesLocal}`) }, progs.length === 3 && progs.every((p) => p.authorityIs === 'Squads upgrade vault' && p.matchesLocal));

    // 11. canary: the checklist reads the chain; the report has nothing to pass yet
    const cl = await quiet(() => mainnetCanaryCmd(o, 'checklist', {}));
    const rp = await quiet(() => mainnetCanaryCmd(o, 'report', { 'no-tx': true }));
    const rpOut = JSON.parse(rp.out || '{}') as { passed?: boolean; vault?: { reconcile?: { withinCent: boolean } } };
    say('canary checklist + report: the reserve reconciles to the cent; the canary has not run', { checklistExit: cl.value, reportExit: rp.value, passed: rpOut.passed, reconcile: rpOut.vault?.reconcile }, cl.value === 0 && rpOut.passed === false && rpOut.vault?.reconcile?.withinCent === true);

    // the manifest never left not-deployed (the app offers nothing)
    const man = JSON.parse(readFileSync(manifestPath, 'utf8')) as { status: string; approval: { ownerApproved: boolean } };
    say('the rehearsal manifest is still not-deployed; the approval block untouched', { status: man.status, ownerApproved: man.approval.ownerApproved }, man.status === 'not-deployed' && man.approval.ownerApproved === false);
    updateMainnetManifest(manifestPath, { note: 'LOCAL REHEARSAL manifest (scripts/mainnet/.rehearsal): done' });
    report.ok = steps.every((s) => s.ok);
    report.seconds = Math.round((Date.now() - t0) / 1000);
    return report.ok ? 0 : 1;
  } catch (e) {
    report.ok = false;
    report.error = e instanceof Error ? (e.stack ?? e.message) : String(e);
    throw e;
  } finally {
    save();
    if (f.keep !== true) stopValidator(st);
    base.log(`rehearsal report: ${join(st, 'report.json')}${f.keep === true ? ' (validator kept running: stop it with `airbag mainnet rehearse-stop`)' : ''}`);
  }
}

export function mainnetRehearseStop(): boolean {
  return stopValidator(MAINNET_REHEARSAL_DIR);
}

