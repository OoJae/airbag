/**
 * `airbag devnet` without a cluster:
 * - ProgramData header parsing and the ELF check (exact prefix + zero padding);
 * - `readDevnetPins` against a mock chain built from the real local ELFs and dumps:
 *   devnet-shaped accounts pass, a tampered pm-AMM or receiver ELF, a changed quorum or
 *   a missing receiver refuse; Hawkeye absent keeps its mainnet pin;
 * - the pins as ConfigParams (receivers follow the pins, the localnet default is the
 *   previous hard-coded set, validate-able values);
 * - the manifest file (round trip, RPC labels never leak a provider URL);
 * - the cluster guard (mainnet and testnet always refused, local only with --allow-local);
 * - instruction encoders, faucet bounds, the generated env file and the deploy budget.
 */
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Address, generateKeyPairSigner, getAddressEncoder } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { BPF_LOADER_UPGRADEABLE, PIN_NAMES, SYSTEM_PROGRAM, TOKEN_METADATA_PROGRAM, USDC_MINT, parseDeploymentManifest, rungs as rungsGen } from '@airbag/sdk';
import { GENESIS_HASH, RealFundsRefused, type AccountInfo, type Chain } from '@airbag/archivist-prover/kit';

import { programDataBytes } from '../src/localnet/genesis.js';
import { HAWKEYE_PIN, configParams, localnetPins } from '../src/localnet/params.js';
import { devnetChain, emptyDevnetManifest, readManifestFile, rpcLabel, updateManifestFile } from '../src/devnet/env.js';
import { DEVNET_SLOTS_SEEN, PIN_TARGETS, PM_AMM_ELF_SHA256, decodeReceiverConfig, parseProgramDataHeader, readDevnetPins, verifyElf } from '../src/devnet/pins.js';
import { deployBudget, programRent } from '../src/devnet/programs.js';
import { FAUCET_MAX_USD, parseFaucetAmount } from '../src/devnet/setup.js';
import { createAccountIx, createMetadataIx, rentExemptLamports, transferSolIx } from '../src/devnet/tokens.js';
import { devnetEnvLines, readDotenv, writeDevnetEnv } from '../src/devnet/envfile.js';
import { repo } from '../src/util/paths.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'airbag-devnet-'));
const elf = (p: string) => new Uint8Array(readFileSync(repo(p)));

describe('ProgramData headers and the ELF check', () => {
  it('parses slot and authority', () => {
    const d = programDataBytes(511_269_300n, 'ETGKSFc7KMu32foPegEGiqFiDX3B2bPXhiFhvm8K7R6Y', Uint8Array.of(0x7f, 0x45, 0x4c, 0x46));
    expect(parseProgramDataHeader(d)).toEqual({ slot: 511_269_300n, authority: 'ETGKSFc7KMu32foPegEGiqFiDX3B2bPXhiFhvm8K7R6Y' });
    expect(parseProgramDataHeader(programDataBytes(5n, null, new Uint8Array(1))).authority).toBeNull();
    expect(() => parseProgramDataHeader(new Uint8Array(10))).toThrow(/too short/);
    const prog = new Uint8Array(45);
    prog[0] = 2;
    expect(() => parseProgramDataHeader(prog)).toThrow(/not a ProgramData/);
  });

  it('matches the mainnet pm-AMM ELF behind a devnet header with zero padding, and nothing else', () => {
    const pm = elf('spikes/pm-amm/pm_amm.so');
    const withPadding = new Uint8Array(45 + pm.length + 19_552);
    withPadding.set(programDataBytes(511_269_300n, null, pm));
    const ok = verifyElf(withPadding, pm);
    expect(ok).toMatchObject({ match: true, localLen: 1_513_032, paddingLen: 19_552, paddingZero: true, localSha256: PM_AMM_ELF_SHA256, onchainPrefixSha256: PM_AMM_ELF_SHA256 });
    const flipped = withPadding.slice();
    flipped[45 + 1_000] ^= 1;
    expect(verifyElf(flipped, pm).match).toBe(false);
    const dirty = withPadding.slice();
    dirty[dirty.length - 1] = 1;
    expect(verifyElf(dirty, pm)).toMatchObject({ match: false, paddingZero: false });
    expect(verifyElf(programDataBytes(1n, null, pm.subarray(0, 1_000)), pm).match).toBe(false); // truncated
  });
});

/** A chain whose ProgramData accounts carry the devnet slots over the local mainnet ELFs, plus the dumped oracle accounts. */
function devnetLikeChain(tamper: { pmAmm?: boolean; recPro?: boolean; quorum?: boolean; dropRecCore?: boolean; governance?: boolean } = {}): Chain {
  const m = new Map<string, AccountInfo>();
  const slots: Record<string, bigint> = { ...DEVNET_SLOTS_SEEN };
  for (const t of PIN_TARGETS) {
    if (t.key === 'hawkeye' || (t.key === 'recCore' && tamper.dropRecCore)) continue;
    const bytes = elf(t.elf!).slice();
    if ((t.key === 'pmAmm' && tamper.pmAmm) || (t.key === 'recPro' && tamper.recPro)) bytes[4_096] ^= 0xff;
    const padded = new Uint8Array(45 + bytes.length + 64);
    padded.set(programDataBytes(slots[t.key], 'upg8KLALUN7ByDHiBu4wEbMDTC6UnSVFSYfTyGfXuzr', bytes));
    m.set(t.programData, { address: t.programData, exists: true, owner: BPF_LOADER_UPGRADEABLE, data: padded });
  }
  const dir = repo('spikes/oracles/replay/state/accounts');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const v = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { pubkey: string; owner: string; data_base64: string };
    const data = new Uint8Array(Buffer.from(v.data_base64, 'base64'));
    if (v.pubkey.startsWith('H3R4M45f')) {
      if (tamper.governance) data[8] ^= 1; // devnet's governance key differs: accepted
      if (tamper.quorum) data[data.length - 1 - (data.length - 1 - 8 - 32 - 1 - 32 - 4 - 34 - 8)] = 1; // minimum_signatures
    }
    m.set(v.pubkey, { address: v.pubkey as Address, exists: true, owner: v.owner as Address, data });
  }
  return {
    kind: 'mock',
    async getAccounts(addrs: Address[]) {
      return addrs.map((a) => m.get(a) ?? { address: a, exists: false, data: new Uint8Array() });
    },
  } as unknown as Chain;
}

describe('devnet pins', () => {
  it('reads the devnet slots, keeps Hawkeye at its mainnet pin, and passes on devnet-shaped accounts', async () => {
    const r = await readDevnetPins(devnetLikeChain({ governance: true }));
    expect(r.refusals).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.pins.pmAmmSlot).toBe(511_269_300n);
    expect(r.pins.pmAmmElfSha256).toBe(PM_AMM_ELF_SHA256);
    expect(r.pins.pins.map((p) => p.name)).toEqual([...PIN_NAMES]);
    expect(r.pins.pins.map((p) => p.slot)).toEqual([491_006_444n, 460_336_311n, 487_852_630n, 460_336_290n, 521_546_378n, HAWKEYE_PIN.slot]);
    expect(r.checks.find((c) => c.key === 'hawkeye')?.status).toBe('absent');
    expect(r.oracleAccounts.find((a) => a.address.startsWith('H3R4M45f'))?.status).toBe('same-verification');
    expect(r.oracleAccounts.filter((a) => a.status === 'identical')).toHaveLength(5);
  });
  it('refuses a pm-AMM ELF that is not the mainnet ELF', async () => {
    const r = await readDevnetPins(devnetLikeChain({ pmAmm: true }));
    expect(r.ok).toBe(false);
    expect(r.refusals.join()).toMatch(/pmAmm: ELF differs/);
  });
  it('refuses a different receiver ELF, a missing receiver and a changed quorum', async () => {
    expect((await readDevnetPins(devnetLikeChain({ recPro: true }))).refusals.join()).toMatch(/recPro: ELF differs/);
    expect((await readDevnetPins(devnetLikeChain({ dropRecCore: true }))).refusals.join()).toMatch(/recCore: ProgramData does not exist/);
    expect((await readDevnetPins(devnetLikeChain({ quorum: true }))).refusals.join()).toMatch(/receiver_pro_compatible Config.*mismatch/);
  });
  it('refuses when the local pm-AMM file is not the pinned ELF', async () => {
    const r = await readDevnetPins(devnetLikeChain(), { readElf: (p) => (p.includes('pm_amm') ? new Uint8Array(1_513_032) : elf(p)) });
    expect(r.refusals.join()).toMatch(/not the pinned mainnet pm-AMM ELF/);
  });
  it('decodes the receiver config', () => {
    const v = JSON.parse(readFileSync(repo('spikes/oracles/replay/state/accounts/H3R4M45f2gyqp6geVUruapzZdyxpgGZ96UnWkDM3ndye.json'), 'utf8')) as { data_base64: string };
    const c = decodeReceiverConfig(new Uint8Array(Buffer.from(v.data_base64, 'base64')));
    expect([c.wormhole, c.minimumSignatures, c.singleUpdateFeeLamports, c.dataSources.length]).toEqual(['HDw2E7P8X1SkCyjvoGsfBGAVUutKcj874bXjHrpVYrVL', 3, 0n, 1]);
  });
});

describe('pins in ConfigParams', () => {
  const k = '11111111111111111111111111111112' as Address;
  it('the localnet default is the mainnet set it always was', () => {
    const p = configParams(k, k, k, {});
    expect(p.pmAmmSlot).toBe(457_158_853n);
    expect(p.pins.map((x) => x.slot)).toEqual([327_047_637n, 417_825_260n, 441_901_675n, 417_825_233n, 306_675_177n, 466_314_629n]);
    expect(p.pins[5]).toEqual({ program: 'RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj', programData: 'Gv1WgG864CQqF5vedJVbpnhpRpRbTW1A7SyARzSw9B4Y', slot: 466_314_629n });
    expect(localnetPins().pins.map((x) => x.name)).toEqual([...PIN_NAMES]);
  });
  it('devnet pins go into pm_amm_slot, receivers and pins, with the default policy', async () => {
    const r = await readDevnetPins(devnetLikeChain());
    const p = configParams(k, k, k, { timelockS: 0n, repinDelayS: 0n, pins: r.pins });
    expect(p.pmAmmSlot).toBe(511_269_300n);
    expect(p.receivers).toEqual([p.pins[0].program, p.pins[1].program]);
    expect(p.pins[1].slot).toBe(460_336_311n);
    expect([p.policy.minRungDurationS, p.policy.finalLockS, p.policy.challengeWindowS, p.policy.minTimeToExpiryS]).toEqual([3_600n, 300n, 600n, 600n]); // PolicyParams::DEFAULT
    const bytes = rungsGen.getConfigParamsEncoder().encode(p) as Uint8Array;
    expect(rungsGen.getConfigParamsDecoder().decode(bytes).pins.map((x) => x.slot)).toEqual(r.pins.pins.map((x) => x.slot));
    expect(() => configParams(k, k, k, { pins: { ...r.pins, pins: [...r.pins.pins].reverse() } })).toThrow(/in that order/);
  });
});

describe('the devnet manifest file', () => {
  it('round-trips through the parser, never writing a provider URL', () => {
    const f = join(tmp(), 'devnet.json');
    expect(readManifestFile(f)).toEqual(emptyDevnetManifest());
    const m = updateManifestFile(f, { usdcMint: '462PL8K77RC7wYp3ehkNeDF7qxkGVp59uVfxJXCipqkj' as Address }, 'https://devnet.helius-rpc.com/?api-key=SECRET');
    expect(m.rpcUrl).toBe('custom');
    expect(readFileSync(f, 'utf8')).not.toMatch(/SECRET|helius/);
    expect(parseDeploymentManifest(JSON.parse(readFileSync(f, 'utf8')), 'devnet').usdcMint).toBe('462PL8K77RC7wYp3ehkNeDF7qxkGVp59uVfxJXCipqkj');
    expect(rpcLabel('https://api.devnet.solana.com/')).toBe('https://api.devnet.solana.com');
    expect(rpcLabel('http://127.0.0.1:8899')).toBe('http://127.0.0.1:8899');
    expect(rpcLabel('https://user:pw@rpc.example/key123')).toBe('custom');
    writeFileSync(f, JSON.stringify({ ...emptyDevnetManifest(), cluster: 'mainnet' }));
    expect(() => readManifestFile(f)).toThrow(/not devnet's/);
  });
  it('the shipped devnet manifest: test mint, devnet pins, deployed (2026-12-07) at the real program ids', () => {
    const m = parseDeploymentManifest(JSON.parse(readFileSync(repo('app/public/deployments/devnet.json'), 'utf8')), 'devnet');
    expect(m.status).toBe('deployed');
    expect(m.programs).toEqual({ rungs: 'AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2', vault: 'AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6', claims: 'AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe' });
    expect(m.usdcMint).not.toBe(USDC_MINT);
    expect(m.pins?.pmAmmSlot).toBe(DEVNET_SLOTS_SEEN.pmAmm);
    expect(readFileSync(repo('app/public/deployments/devnet.json'), 'utf8')).not.toMatch(/\[\s*\d+\s*,\s*\d+\s*,/); // no key bytes
  });
});

describe('the cluster guard', () => {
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
  it('mainnet and testnet are always refused; a local genesis only with --allow-local', async () => {
    for (const [hash, allowLocal, want] of [
      [GENESIS_HASH.mainnet, true, /MAINNET/],
      [GENESIS_HASH.testnet, true, /testnet/],
      ['4uhcLocalLocalLocalLocalLocalLocalLocalLocal1', false, /not devnet/],
    ] as const) {
      const s = await rpcWithGenesis(hash);
      try {
        await expect(devnetChain({ rpcUrl: s.url, allowLocal })).rejects.toThrow(RealFundsRefused);
        await expect(devnetChain({ rpcUrl: s.url, allowLocal })).rejects.toThrow(want);
      } finally {
        s.close();
      }
    }
    const d = await rpcWithGenesis(GENESIS_HASH.devnet);
    const l = await rpcWithGenesis('4uhcLocalLocalLocalLocalLocalLocalLocalLocal1');
    try {
      expect((await devnetChain({ rpcUrl: d.url, allowLocal: false })).local).toBe(false);
      expect((await devnetChain({ rpcUrl: l.url, allowLocal: true })).local).toBe(true);
    } finally {
      d.close();
      l.close();
    }
  });
});

describe('encoders, faucet, env file, budget', () => {
  it('System transfer / createAccount and Metaplex CreateMetadataAccountV3 bytes', async () => {
    const a = await generateKeyPairSigner();
    const b = await generateKeyPairSigner();
    const t = transferSolIx(a, b.address, 1_500_000_000n);
    expect(t.programAddress).toBe(SYSTEM_PROGRAM);
    expect([...t.data!]).toEqual([2, 0, 0, 0, ...new Uint8Array(new BigUint64Array([1_500_000_000n]).buffer)]);
    const c = createAccountIx(a, b, rentExemptLamports(82), 82, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' as Address);
    expect(c.data!.length).toBe(52);
    expect(new DataView(c.data!.buffer).getBigUint64(12, true)).toBe(82n);
    expect([...c.data!.subarray(20)]).toEqual([...(getAddressEncoder().encode('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' as Address) as Uint8Array)]);
    expect(rentExemptLamports(82)).toBe(1_461_600n); // the SPL mint rent
    const md = await createMetadataIx(a, b.address, a, { name: 'Airbag devnet USDC', symbol: 'dUSDC' });
    expect(md.programAddress).toBe(TOKEN_METADATA_PROGRAM);
    const name = new TextEncoder().encode('Airbag devnet USDC');
    expect([...md.data!.subarray(0, 5 + name.length)]).toEqual([33, name.length, 0, 0, 0, ...name]);
    expect([...md.data!.subarray(-7)]).toEqual([0, 0, 0, 0, 0, 1, 0]); // fee 0, no creators/collection/uses, mutable, no collection details
    await expect(createMetadataIx(a, b.address, a, { name: 'x'.repeat(33), symbol: 'd' })).rejects.toThrow(/≤ 32/);
  });
  it('faucet amounts are bounded to (0, 1,000] dUSDC', () => {
    expect(parseFaucetAmount(undefined)).toBe(100_000_000n);
    expect(parseFaucetAmount('12.5')).toBe(12_500_000n);
    expect(parseFaucetAmount(String(FAUCET_MAX_USD))).toBe(1_000_000_000n);
    for (const bad of ['0', '1000.000001', '1001', '-5', 'abc', '1e3']) expect(() => parseFaucetAmount(bad)).toThrow();
  });
  it('the env file carries key paths only and keeps a Hermes key it finds; never an empty HERMES_API_KEY line', () => {
    const d = tmp();
    const f = join(d, '.env.devnet');
    const o = { keysDir: join(d, 'keys'), manifestPath: join(d, 'devnet.json'), rpcUrl: 'https://api.devnet.solana.com' };
    writeDevnetEnv(f, o);
    let env = readDotenv(f);
    expect(env.AIRBAG_CLUSTER).toBe('devnet');
    expect(env.AIRBAG_DEPLOYMENT).toBe(o.manifestPath);
    expect(env.AIRBAG_KEYPAIR).toBe(join(d, 'keys', 'prover.json'));
    expect('HERMES_API_KEY' in env).toBe(false);
    writeFileSync(f, readFileSync(f, 'utf8') + 'HERMES_API_KEY=k3y\n');
    writeDevnetEnv(f, o);
    env = readDotenv(f);
    expect(env.HERMES_API_KEY).toBe('k3y');
    expect(devnetEnvLines(o).some((l) => /^HERMES_API_KEY=$/.test(l))).toBe(false);
  });
  it('program rent from the .so sizes: (len + 128) × 6,960 lamports', () => {
    expect(programRent(758_080)).toEqual({ programData: 5_277_440_880n, program: 1_141_440n, total: 5_278_582_320n });
    const b = deployBudget();
    expect(b.programs.map((p) => p.name)).toEqual(['rungs', 'vault', 'claims']);
    if (b.programs.every((p) => p.bytes > 0)) expect(Number(b.totalLamports) / 1e9).toBeGreaterThan(15); // ~15.6 SOL for today's builds
  });
});
