/**
 * `airbag mainnet` without a cluster (docs/MAINNET.md):
 * - the send gate: dry run by default; --yes-mainnet on a mainnet genesis needs the owner's
 *   approval in the manifest, per scope (and fundingConfirmed for the bootstrap); a local
 *   genesis needs only the flag;
 * - the cluster guard (devnet and testnet refused, local only with --allow-local) and the
 *   bootstrap refusing on a mainnet-genesis RPC before it reads a key;
 * - the shipped mainnet manifest (not deployed, approval off, the expected mainnet pins),
 *   the approval block the CLI never rewrites, provider URLs never written;
 * - the pins check against mainnet-shaped accounts built from the local dumps: a moved
 *   slot, a changed ELF and a changed receiver quorum refuse; a changed guardian-set byte
 *   or upgrade authority only warns;
 * - the mainnet ConfigParams/VaultParams (72 h / 24 h, mainnet pins, recoverable_first);
 * - Squads proposal files: the exported instructions round-trip and the unsigned
 *   transaction names the vault as fee payer;
 * - σ̂ (the calibration's EWMA), --sigma parsing, the reserve reconciliation, the budget,
 *   cold-role checks, the keepers' env file and the SBPF version of the deploy builds.
 */
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountRole, type Address, generateKeyPairSigner, getBase58Encoder, getTransactionDecoder, getCompiledTransactionMessageDecoder } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { BPF_LOADER_UPGRADEABLE, ManifestError, PIN_NAMES, USDC_MINT, parseDeploymentManifest, rungs as rungsGen, vault as vaultGen } from '@airbag/sdk';
import { GENESIS_HASH, RealFundsRefused, type AccountInfo, type Chain } from '@airbag/archivist-prover/kit';

import { programDataBytes } from '../src/localnet/genesis.js';
import { PIN_TARGETS } from '../src/devnet/pins.js';
import { deployBudget } from '../src/devnet/programs.js';
import { MAINNET_REPIN_DELAY_S, MAINNET_TIMELOCK_S, configParamsFor, parseSigma, usdToBase, vaultParamsFor } from '../src/mainnet/bootstrap.js';
import { MAINNET_SOL_TARGETS, mainnetBudget } from '../src/mainnet/budget.js';
import { canaryChecklist, feeReserveShare, reconcileReserve } from '../src/mainnet/canary.js';
import { elfSbpfVersion, mainnetBootstrapCmd, mainnetBuilds, mainnetEnvLines } from '../src/mainnet/commands.js';
import { type MainnetOptions, approvalProblems, emptyMainnetManifest, mainnetChain, mayAct, readMainnetManifest, rpcLabel, updateMainnetManifest } from '../src/mainnet/env.js';
import { checkColdRoles } from '../src/mainnet/keys.js';
import { MAINNET_PINS, expectedMainnetPins, pinDrift, readMainnetPins } from '../src/mainnet/pins.js';
import { proposalInstructions } from '../src/mainnet/rehearse.js';
import { ewmaSigma } from '../src/mainnet/sigma.js';
import { proposalOf } from '../src/mainnet/tx.js';
import { repo } from '../src/util/paths.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'airbag-mainnet-'));
const elf = (p: string) => new Uint8Array(readFileSync(repo(p)));
const SHIPPED = repo('app/public/deployments/mainnet.json');
const approved = (scope: string[], funding = true) => ({ ...emptyMainnetManifest(), approval: { ownerApproved: true, by: 'owner (Squads member 1)', at: '2026-11-26T09:00:00Z', scope: scope as never, fundingConfirmed: funding } });

describe('the send gate', () => {
  it('is a dry run without --yes-mainnet, whatever the manifest says', () => {
    expect(mayAct({ send: false }, approved(['bootstrap']), 'bootstrap', false)).toBe(false);
    expect(mayAct({ send: false }, emptyMainnetManifest(), 'bootstrap', false)).toBe(false);
  });
  it('on mainnet, --yes-mainnet needs ownerApproved, by, at and the scope; the bootstrap also needs fundingConfirmed', () => {
    expect(() => mayAct({ send: true }, emptyMainnetManifest(), 'bootstrap', false)).toThrow(RealFundsRefused);
    expect(() => mayAct({ send: true }, approved(['canary']), 'bootstrap', false)).toThrow(/does not include "bootstrap"/);
    expect(() => mayAct({ send: true }, approved(['bootstrap'], false), 'bootstrap', false)).toThrow(/fundingConfirmed/);
    const noBy = approved(['bootstrap']);
    delete (noBy.approval as { by?: string }).by;
    expect(() => mayAct({ send: true }, noBy, 'bootstrap', false)).toThrow(/approval.by/);
    const off = approved(['bootstrap']);
    off.approval.ownerApproved = false;
    expect(() => mayAct({ send: true }, off, 'bootstrap', false)).toThrow(/ownerApproved is false/);
    expect(mayAct({ send: true }, approved(['bootstrap']), 'bootstrap', false)).toBe(true);
    expect(mayAct({ send: true }, approved(['canary'], false), 'canary', false)).toBe(true); // funding is a bootstrap gate
    expect(() => mayAct({ send: true }, approved(['canary']), 'open-sales', false)).toThrow(/open-sales/);
  });
  it('a local genesis (the rehearsal) needs only the flag', () => {
    expect(mayAct({ send: true }, emptyMainnetManifest(), 'open-sales', true)).toBe(true);
  });
  it('lists every reason the gate is closed', () => {
    expect(approvalProblems(emptyMainnetManifest(), 'bootstrap')).toHaveLength(5);
    expect(approvalProblems({ ...emptyMainnetManifest(), approval: undefined }, 'canary')[0]).toMatch(/no "approval" block/);
  });
});

async function rpcWithGenesis(hash: string) {
  const srv = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      const { id } = JSON.parse(b) as { id: number };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: hash }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, close: () => srv.close() };
}

describe('the cluster guard', () => {
  it('devnet and testnet are always refused; a local genesis only with --allow-local; mainnet passes', async () => {
    for (const [hash, allowLocal, want] of [
      [GENESIS_HASH.devnet, true, /devnet/],
      [GENESIS_HASH.testnet, true, /testnet/],
      ['4uhcLocalLocalLocalLocalLocalLocalLocalLocal1', false, /not mainnet/],
    ] as const) {
      const s = await rpcWithGenesis(hash);
      try {
        await expect(mainnetChain({ rpcUrl: s.url, allowLocal })).rejects.toThrow(RealFundsRefused);
        await expect(mainnetChain({ rpcUrl: s.url, allowLocal })).rejects.toThrow(want);
      } finally {
        s.close();
      }
    }
    const m = await rpcWithGenesis(GENESIS_HASH.mainnet);
    const l = await rpcWithGenesis('4uhcLocalLocalLocalLocalLocalLocalLocalLocal1');
    try {
      expect((await mainnetChain({ rpcUrl: m.url, allowLocal: false })).local).toBe(false);
      expect((await mainnetChain({ rpcUrl: l.url, allowLocal: true })).local).toBe(true);
    } finally {
      m.close();
      l.close();
    }
  });
  it('`bootstrap --yes-mainnet` on a mainnet RPC without the approval refuses before it reads a key', async () => {
    const s = await rpcWithGenesis(GENESIS_HASH.mainnet);
    const dir = tmp();
    const manifestPath = join(dir, 'mainnet.json');
    writeFileSync(manifestPath, readFileSync(SHIPPED));
    const o: MainnetOptions = { rpcUrl: s.url, keysDir: join(dir, 'no-keys'), manifestPath, buildsDir: 'target/deploy', allowLocal: false, send: true, simulate: false, json: true, priorityFee: 0n, outDir: dir, log: () => {} };
    try {
      await expect(mainnetBootstrapCmd(o, {})).rejects.toThrow(RealFundsRefused);
      await expect(mainnetBootstrapCmd(o, {})).rejects.toThrow(/refusing to send on mainnet \(bootstrap\)/);
    } finally {
      s.close();
    }
    expect(readdirSync(dir)).toEqual(['mainnet.json']); // nothing written
  });
});

describe('the mainnet manifest', () => {
  it('ships not deployed, USDC, approval off, the canary not run, and exactly the expected mainnet pins', () => {
    const m = parseDeploymentManifest(JSON.parse(readFileSync(SHIPPED, 'utf8')), 'mainnet');
    expect(m.status).toBe('not-deployed');
    expect(m.usdcMint).toBe(USDC_MINT);
    expect(m.collateral).toEqual({ symbol: 'USDC', decimals: 6, test: false });
    expect(m.approval).toMatchObject({ ownerApproved: false, scope: [], fundingConfirmed: false });
    expect(m.canary).toEqual({ status: 'not-run', at: undefined, report: undefined, summary: undefined });
    expect(pinDrift(m.pins)).toEqual([]);
    expect(m.pins?.checkedRpc).toBe('https://api.mainnet-beta.solana.com');
    expect(readFileSync(SHIPPED, 'utf8')).not.toMatch(/\[\s*\d+\s*,\s*\d+\s*,/); // no key bytes
  });
  it('the CLI never rewrites the approval block, never writes a provider URL, and refuses another cluster or mint', () => {
    const f = join(tmp(), 'mainnet.json');
    writeFileSync(f, JSON.stringify(approved(['bootstrap'])));
    const m = updateMainnetManifest(f, { note: 'x', approval: { ownerApproved: false } } as never, 'https://mainnet.helius-rpc.com/?api-key=SECRET');
    expect(m.approval?.ownerApproved).toBe(true);
    expect(readMainnetManifest(f).approval?.scope).toEqual(['bootstrap']);
    expect(readFileSync(f, 'utf8')).not.toMatch(/SECRET|helius/);
    expect(rpcLabel('https://api.mainnet-beta.solana.com/')).toBe('https://api.mainnet-beta.solana.com');
    expect(rpcLabel('https://rpc.example/key123')).toBe('custom');
    writeFileSync(f, JSON.stringify({ ...emptyMainnetManifest(), cluster: 'devnet' }));
    expect(() => readMainnetManifest(f)).toThrow(/not mainnet's/);
    writeFileSync(f, JSON.stringify({ ...emptyMainnetManifest(), usdcMint: '462PL8K77RC7wYp3ehkNeDF7qxkGVp59uVfxJXCipqkj' }));
    expect(() => readMainnetManifest(f)).toThrow(/not mainnet USDC/);
  });
  it('the SDK parser validates approval and canary', () => {
    const base = emptyMainnetManifest();
    expect(() => parseDeploymentManifest({ ...base, approval: { ownerApproved: 'yes', scope: [] } })).toThrow(ManifestError);
    expect(() => parseDeploymentManifest({ ...base, approval: { ownerApproved: true, scope: ['everything'] } })).toThrow(/approval.scope/);
    expect(() => parseDeploymentManifest({ ...base, approval: { ownerApproved: true, scope: [], at: 'tomorrow' } })).toThrow(/ISO-8601/);
    expect(() => parseDeploymentManifest({ ...base, canary: { status: 'great' } })).toThrow(/canary.status/);
    expect(parseDeploymentManifest({ ...base, approval: { ownerApproved: true, scope: ['canary', 'canary'], at: '2026-11-30T06:00:00Z', fundingConfirmed: true } }).approval).toMatchObject({ scope: ['canary'], fundingConfirmed: true });
  });
});

/** Mainnet-shaped accounts from the local dumps: mainnet slots and authorities, mainnet ELFs, the dumped oracle accounts. */
function mainnetLikeChain(t: { pmSlot?: bigint; recProElf?: boolean; quorum?: boolean; guardianByte?: boolean; authority?: boolean } = {}): Chain {
  const m = new Map<string, AccountInfo>();
  for (const p of PIN_TARGETS) {
    const want = MAINNET_PINS[p.key];
    const bytes = p.elf ? elf(p.elf).slice() : new Uint8Array(64);
    if (p.key === 'recPro' && t.recProElf) bytes[4_096] ^= 0xff;
    const slot = p.key === 'pmAmm' && t.pmSlot ? t.pmSlot : want.slot;
    const auth = p.key === 'pmAmm' && t.authority ? 'upg8KLALUN7ByDHiBu4wEbMDTC6UnSVFSYfTyGfXuzr' : want.authority;
    const padded = new Uint8Array(45 + bytes.length + 128);
    padded.set(programDataBytes(slot, auth, bytes));
    m.set(p.programData, { address: p.programData, exists: true, owner: BPF_LOADER_UPGRADEABLE, data: padded });
  }
  const dir = repo('spikes/oracles/replay/state/accounts');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const v = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { pubkey: string; owner: string; data_base64: string };
    const data = new Uint8Array(Buffer.from(v.data_base64, 'base64'));
    if (v.pubkey.startsWith('H3R4M45f') && t.quorum) data[data.length - 1 - (data.length - 1 - 8 - 32 - 1 - 32 - 4 - 34 - 8)] = 1;
    if (v.pubkey.startsWith('59LY6jV5') && t.guardianByte) data[data.length - 1] ^= 1;
    m.set(v.pubkey, { address: v.pubkey as Address, exists: true, owner: v.owner as Address, data });
  }
  return { kind: 'mock', async getAccounts(a: Address[]) { return a.map((x) => m.get(x) ?? { address: x, exists: false, data: new Uint8Array() }); } } as unknown as Chain;
}

describe('mainnet pins', () => {
  it('the expected pins are the localnet genesis set (the compiled defaults)', () => {
    const p = expectedMainnetPins();
    expect(p.pmAmmSlot).toBe(457_158_853n);
    expect(p.pins.map((x) => x.name)).toEqual([...PIN_NAMES]);
    expect(p.pins.map((x) => x.slot)).toEqual([327_047_637n, 417_825_260n, 441_901_675n, 417_825_233n, 306_675_177n, 466_314_629n]);
  });
  it('passes on mainnet-shaped accounts', async () => {
    const r = await readMainnetPins(mainnetLikeChain());
    expect(r.refusals).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.checks.every((c) => c.status === 'ok')).toBe(true);
    expect(r.oracleAccounts.every((a) => a.status === 'identical')).toBe(true);
    expect(pinDrift(r.pins)).toEqual([]);
  });
  it('refuses a redeployed dependency, a changed ELF and a changed receiver quorum', async () => {
    expect((await readMainnetPins(mainnetLikeChain({ pmSlot: 480_000_000n }))).refusals.join()).toMatch(/pmAmm: slot 480000000; deploy slot 480000000 ≠ pin 457158853/);
    expect((await readMainnetPins(mainnetLikeChain({ recProElf: true }))).refusals.join()).toMatch(/recPro:.*ELF differs/);
    expect((await readMainnetPins(mainnetLikeChain({ quorum: true }))).refusals.join()).toMatch(/receiver_pro_compatible Config.*mismatch/);
  });
  it('only warns on a changed guardian-set byte or a new upgrade authority', async () => {
    const r = await readMainnetPins(mainnetLikeChain({ guardianByte: true, authority: true }));
    expect(r.ok).toBe(true);
    expect(r.warnings.join()).toMatch(/pmAmm: upgrade authority is upg8/);
    expect(r.warnings.join()).toMatch(/refresh the dump/);
  });
  it('pinDrift names every pin that moved', () => {
    const p = expectedMainnetPins();
    p.pins[1] = { ...p.pins[1], slot: 1n };
    expect(pinDrift(p)).toEqual(['pythReceiverPro 1 ≠ 417825260']);
    expect(pinDrift(undefined)[0]).toMatch(/no pins recorded/);
  });
});

describe('mainnet params', () => {
  const k = '11111111111111111111111111111112' as Address;
  it('Config: 72 h timelock, 24 h re-pin, mainnet pins, PolicyParams::DEFAULT; it encodes', () => {
    const p = configParamsFor({ admin: k, guardian: k, factory: k }, expectedMainnetPins());
    expect([p.timelockS, p.repinDelayS]).toEqual([MAINNET_TIMELOCK_S, MAINNET_REPIN_DELAY_S]);
    expect([p.timelockS, p.repinDelayS]).toEqual([259_200n, 86_400n]);
    expect(p.pmAmmSlot).toBe(457_158_853n);
    expect(p.receivers).toEqual(['rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ', 'rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp']);
    expect([p.policy.minRungDurationS, p.policy.finalLockS, p.policy.challengeWindowS, p.policy.minTimeToExpiryS]).toEqual([3_600n, 300n, 600n, 600n]);
    const bytes = rungsGen.getConfigParamsEncoder().encode(p) as Uint8Array;
    expect(bytes.length).toBe(1_237);
  });
  it('Vault: recoverable_first with a 72 h timelock and the treasury USDC account', async () => {
    const v = await vaultParamsFor({ admin: k, keeper: k, guardian: k, treasury: k }, USDC_MINT);
    expect(v.timelockS).toBe(259_200n);
    expect(v.tierCaps).toEqual([100_000_000n, 250_000_000n, 500_000_000n]);
    expect([v.rungCapBpsOfReserve, v.maxSeedPerRung, v.drawdownBps]).toEqual([2_500n, 5_000_000_000n, 1_000n]);
    expect(v.classCapBps).toEqual([3_000n, 7_000n]);
    expect(v.treasury).not.toBe(k);
    expect((vaultGen.getVaultParamsEncoder().encode(v) as Uint8Array).length).toBeGreaterThan(200);
  });
  it('--sigma and amounts', () => {
    expect(parseSigma('BTC=64.31,SOL=82')).toEqual({ BTC: 6_431n, SOL: 8_200n });
    expect(parseSigma(undefined)).toBeUndefined();
    expect(() => parseSigma('BTC=64')).toThrow(/both/);
    expect(() => parseSigma('BTC=5,SOL=80')).toThrow(/10–300/);
    expect(() => parseSigma('ETH=50,SOL=80')).toThrow(/expected/);
    expect(usdToBase(500)).toBe(500_000_000n);
    expect(usdToBase(0.01)).toBe(10_000n);
    expect(() => usdToBase(Number.NaN)).toThrow();
  });
});

describe('Squads proposals', () => {
  it('the exported instructions round-trip, and the unsigned transaction has the vault as fee payer', async () => {
    const vault = await generateKeyPairSigner();
    const { getSetPauseInstructionAsync } = rungsGen;
    const { mainnetContext } = await import('../src/mainnet/commands.js');
    const ctx = await mainnetContext();
    const { createNoopSigner } = await import('@solana/kit');
    const ix = await getSetPauseInstructionAsync({ signer: createNoopSigner(vault.address), config: ctx.keys.config, salesPaused: false, reanchorPaused: false }, { programAddress: ctx.ids.rungs });
    const p = proposalOf(1, 'set_pause (open)', vault.address, [ix], { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 0n });
    expect(p.instructions[0].programId).toBe(ctx.ids.rungs);
    expect(p.instructions[0].accounts.find((a) => a.isSigner)?.pubkey).toBe(vault.address);
    const back = proposalInstructions(p, vault)[0];
    expect(back.programAddress).toBe(ix.programAddress);
    expect(Buffer.from(back.data!)).toEqual(Buffer.from(ix.data!));
    expect(back.accounts!.map((a) => [a.address, a.role])).toEqual(ix.accounts!.map((a) => [a.address, a.role]));
    expect(back.accounts!.find((a) => a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER)).toHaveProperty('signer', vault);
    const tx = getTransactionDecoder().decode(getBase58Encoder().encode(p.transactionBase58));
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    expect(msg.version).toBe('legacy');
    expect(msg.staticAccounts[0]).toBe(vault.address);
    expect(Object.values(tx.signatures).every((s) => s === null)).toBe(true); // unsigned
    expect(p.size).toBeLessThanOrEqual(1_232);
  });
});

describe('σ̂, the reconciliation, the budget, roles, env, SBPF', () => {
  it('ewmaSigma recovers the σ of a synthetic 5-minute GBM path, and a flat price is 0', () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
    const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
    const sigma = 0.6;
    const step = sigma * Math.sqrt(5 / 525_600);
    const closes = [60_000];
    for (let i = 0; i < 42 * 288; i++) closes.push(closes[closes.length - 1] * Math.exp(step * gauss() - (step * step) / 2));
    expect(ewmaSigma(closes).sigma).toBeGreaterThan(0.55);
    expect(ewmaSigma(closes).sigma).toBeLessThan(0.65);
    expect(ewmaSigma(Array(14 * 288 + 5).fill(100)).sigma).toBe(0);
    expect(() => ewmaSigma([1, 2, 3])).toThrow(/at least/);
  });
  it('the reserve reconciles to the cent from the vault books; fees follow caps::fee_split', () => {
    expect(feeReserveShare(1_000_000n)).toBe(400_000n);
    expect(feeReserveShare(3n)).toBe(3n); // every floor is 0: the reserve keeps the dust
    expect(feeReserveShare(7n)).toBe(4n); // 1 + 1 + 1 to the pools
    const b = { teamDeposits: 8_000_000_000n, teamWithdrawals: 0n, totalSeeded: 200_000_000n, totalCollected: 205_120_000n, totalPremiums: 1_500_000n, totalPaid: 5_000_000n, feesSwept: 100_000n };
    const r = reconcileReserve(b, 8_001_660_000n);
    expect(r.expected).toBe(8_001_660_000n);
    expect(r.withinCent).toBe(true);
    expect(r.pnlVsDeposits).toBe(1_660_000n);
    expect(reconcileReserve(b, 8_001_680_001n).withinCent).toBe(false);
  });
  it('the canary checklist is ordered and reads the live state', () => {
    const l = canaryChecklist({ tablesActive: true, volFresh: { BTC: true, SOL: false }, deposit: 500_000_000n, salesPaused: true, upgradeAuthorityMoved: true, approvalCanary: false });
    expect(l.map((x) => x.n)).toEqual([...l.keys()]);
    expect(l[0].state).toBe('todo');
    expect(l[2].state).toBe('todo'); // SOL sampler stale
    expect(l[3].state).toBe('done');
  });
  it('the budget: program rent from the deploy builds, recoverable and sunk kept apart', () => {
    const b = mainnetBudget(mainnetBuilds('target/deploy'));
    const rent = Number(deployBudget(mainnetBuilds('target/deploy')).totalLamports) / 1e9;
    expect(b.sol.programRent.sol).toBeCloseTo(rent, 2);
    expect(b.sol.programRent.recoverable).toBe(true);
    const targets = Object.values(MAINNET_SOL_TARGETS).reduce((a, x) => a + x, 0n);
    expect(b.sol.fundDeployer.sol).toBeGreaterThan(rent + Number(targets) / 1e9);
    expect(b.sol.sunkRent.sol).toBeGreaterThan(0.9);
    expect(b.usdc.teamDeposit.usd).toBe(b.usdc.reserve.usd + b.usdc.seedsPeak.usd + b.usdc.canarySeeds.usd + b.usdc.margin.usd);
  });
  it('cold roles: no devnet key, no hot key, admin ≠ guardian ≠ upgrade multisig', () => {
    const a = '7EmxcMsuCSg5NHBVu2Cwz2Zo8uJeyYbGuLyv62SHiXY7';
    const b = 'CRji66F12vF36bbDzNZuhqEfrur6oP8yTJU1u6WEKpo';
    expect(checkColdRoles({ admin: a }, {}, new Set([a]))[0]).toMatch(/devnet key/);
    expect(checkColdRoles({ admin: b, guardian: b }, {}, new Set()).join()).toMatch(/must differ/);
    expect(checkColdRoles({ admin: b, 'upgrade-authority': b }, {}, new Set()).join()).toMatch(/different Squads multisigs/);
    expect(checkColdRoles({ treasury: b }, { factory: b }, new Set()).join()).toMatch(/hot factory key/);
    expect(checkColdRoles({ admin: 'nope' }, {}, new Set())[0]).toMatch(/not a base58/);
    expect(checkColdRoles({ admin: a, guardian: b }, {}, new Set())).toEqual([]);
  });
  it('the keepers env file: mainnet, key paths only, no Hermes key value', () => {
    const lines = mainnetEnvLines({ keysDir: 'keys/mainnet', manifestPath: SHIPPED, rpcUrl: 'https://rpc.example', schedule: 'canary', teamWallets: [] });
    expect(lines).toContain('AIRBAG_CLUSTER=mainnet');
    expect(lines.find((l) => l.startsWith('AIRBAG_SCHEDULE='))).toMatch(/mainnet-canary\.json$/);
    expect(lines.filter((l) => /^HERMES_API_KEY=/.test(l))).toEqual([]);
    expect(lines.find((l) => l.startsWith('AIRBAG_KEYPAIR='))).toMatch(/keys\/mainnet\/prover\.json$/);
  });
  it('the deploy builds are SBPF v0 (mainnet accepts v0 deploys while SIMD-0500 is inactive)', () => {
    for (const p of ['airbag_rungs', 'airbag_vault', 'airbag_claims']) expect(elfSbpfVersion(elf(`target/deploy/${p}.so`))).toBe(0);
    expect(elfSbpfVersion(new Uint8Array(10))).toBeUndefined();
  });
});
