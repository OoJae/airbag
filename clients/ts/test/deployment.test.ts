// The deployment manifest (src/deployment.ts) and the collateral mint as part of the
// deployment context: every builder must take the mint from the context, so a devnet
// deployment on a test mint never touches the mainnet USDC address.
import { readFileSync } from 'node:fs';
import { type Address, generateKeyPairSigner } from '@solana/kit';
import { describe, expect, it } from 'vitest';

import {
  ManifestError,
  PLACEHOLDER_IDS,
  PM_AMM_PROTOCOL_DAO,
  USDC_MINT,
  airbagContext,
  ata,
  buyClaimIx,
  checkManifestPins,
  claimPda,
  contextFromManifest,
  deploymentAltAddresses,
  manifestDeployment,
  parseDeploymentManifest,
  rungAltAddresses,
  rungKeys,
  sellBackIx,
  serializeDeploymentManifest,
} from '../src/index.js';

const TEST_MINT = '462PL8K77RC7wYp3ehkNeDF7qxkGVp59uVfxJXCipqkj' as Address; // any address that is not USDC
const read = (p: string) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8')) as Record<string, unknown>;

const devnetDoc = () => ({
  schema: 1,
  cluster: 'devnet',
  status: 'deployed',
  programs: PLACEHOLDER_IDS,
  usdcMint: TEST_MINT,
  collateral: { symbol: 'dUSDC', decimals: 6, test: true },
  pins: {
    pmAmmSlot: 511_269_300,
    pins: [
      { name: 'pythReceiverCore', program: 'rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ', programData: '96QrNCjmh32H9quY9DX4NEH81nECVsbkATBDZeoVbvLV', slot: 491_006_444 },
      { name: 'pythReceiverPro', program: 'rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp', programData: '3UV7w2yTaqVcUAbWm1KUXdcE1Ziw8CfyyCpZvhKFkPfX', slot: '460336311' },
      { name: 'wormholeCore', program: 'HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ', programData: 'CmumsQAU6TvqW2VLFVySBjQYKqKDeUPMBVdrxJ2YoK1', slot: 487_852_630 },
      { name: 'wormholePro', program: 'HDw2E7P8X1SkCyjvoGsfBGAVUutKcj874bXjHrpVYrVL', programData: '9hLWdeVhSG9ufuQFA5d6zUoZ6qXoMRWrS8i4HGFHnR1x', slot: 460_336_290 },
      { name: 'chainlinkVerifier', program: 'Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c', programData: 'ARpB7g1R3hsySq5rYg4ApH5r9UMCpgAUdeWGcv9XSNwd', slot: 521_546_378 },
      { name: 'hawkeye', program: 'RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj', programData: 'Gv1WgG864CQqF5vedJVbpnhpRpRbTW1A7SyARzSw9B4Y', slot: 466_314_629, note: 'absent on devnet' },
    ],
  },
  printAccounts: { BTC: 'CEMxmjwwYGyXifFxL5m1UNhdxGfnvKpHkJrNSzHokyqk' },
  features: { attachedCover: false, nativeCatch: false, openAndAirbag: false },
  roles: { admin: '7EmxcMsuCSg5NHBVu2Cwz2Zo8uJeyYbGuLyv62SHiXY7' },
  unknownFieldsAreIgnored: true,
});

describe('deployment manifest', () => {
  it('parses a devnet manifest: programs, test mint, pins (slots as bigints), roles', async () => {
    const m = parseDeploymentManifest(devnetDoc(), 'devnet');
    expect(m.usdcMint).toBe(TEST_MINT);
    expect(m.collateral).toEqual({ symbol: 'dUSDC', decimals: 6, test: true });
    expect(m.pins!.pmAmmSlot).toBe(511_269_300n);
    expect(m.pins!.pins.map((p) => p.slot)).toEqual([491_006_444n, 460_336_311n, 487_852_630n, 460_336_290n, 521_546_378n, 466_314_629n]);
    expect(m.pins!.pins[5].note).toBe('absent on devnet');
    expect(m.roles).toEqual({ admin: '7EmxcMsuCSg5NHBVu2Cwz2Zo8uJeyYbGuLyv62SHiXY7' });
    await expect(checkManifestPins(m.pins!)).resolves.toBeUndefined(); // every ProgramData is its program's loader PDA
    // JSON round trip
    expect(parseDeploymentManifest(JSON.parse(serializeDeploymentManifest(m)))).toEqual(m);
  });

  it('parses the manifests the app ships (localnet, devnet, mainnet)', () => {
    for (const c of ['localnet', 'devnet', 'mainnet'] as const) {
      const m = parseDeploymentManifest(read(`../../../app/public/deployments/${c}.json`), c);
      expect(m.cluster).toBe(c);
    }
    expect(parseDeploymentManifest(read('../../../app/public/deployments/localnet.json')).usdcMint).toBe(USDC_MINT);
    const dev = parseDeploymentManifest(read('../../../app/public/deployments/devnet.json'));
    expect(dev.usdcMint).not.toBe(USDC_MINT); // devnet runs on the team's test mint
    expect(dev.collateral?.test).toBe(true);
    expect(dev.pins?.pins.map((p) => p.name)).toEqual(['pythReceiverCore', 'pythReceiverPro', 'wormholeCore', 'wormholePro', 'chainlinkVerifier', 'hawkeye']);
  });

  it('refuses malformed documents', () => {
    const ok = devnetDoc();
    expect(() => parseDeploymentManifest({ ...ok, schema: 2 })).toThrow(ManifestError);
    expect(() => parseDeploymentManifest(ok, 'mainnet')).toThrow(/for devnet, expected mainnet/);
    expect(() => parseDeploymentManifest({ ...ok, usdcMint: 'not-a-key' })).toThrow(/usdcMint/);
    expect(() => parseDeploymentManifest({ ...ok, usdcMint: null })).toThrow(/usdcMint required/);
    expect(() => parseDeploymentManifest({ ...ok, programs: null })).toThrow(/programs required/);
    expect(() => parseDeploymentManifest({ ...ok, printAccounts: { DOGE: TEST_MINT } })).toThrow(/unknown asset/);
    expect(() => parseDeploymentManifest({ ...ok, collateral: { symbol: 'way-too-long-symbol', decimals: 6 } })).toThrow(/symbol/);
    expect(() => parseDeploymentManifest({ ...ok, roles: { Admin: TEST_MINT } })).toThrow(/role name/);
    const pins = structuredClone(ok.pins);
    pins.pins.reverse();
    expect(() => parseDeploymentManifest({ ...ok, pins })).toThrow(/expected "pythReceiverCore"/);
    expect(() => parseDeploymentManifest({ ...ok, pins: { ...ok.pins, pins: ok.pins.pins.slice(1) } })).toThrow(/6 entries/);
    expect(() => parseDeploymentManifest({ ...ok, pins: { ...ok.pins, pmAmmSlot: 0 } })).toThrow(/pmAmmSlot/);
    expect(() => parseDeploymentManifest({ ...ok, pins: { ...ok.pins, pmAmmSlot: 1.5 } })).toThrow(/pmAmmSlot/);
    // a not-deployed manifest may omit programs and mint
    expect(parseDeploymentManifest({ ...ok, status: 'not-deployed', programs: null, usdcMint: null }).programs).toBeNull();
  });

  it('a pin whose ProgramData is not its loader PDA is refused', async () => {
    const m = parseDeploymentManifest(devnetDoc());
    const bad = structuredClone(m.pins!);
    bad.pins[5] = { ...bad.pins[5], programData: bad.pins[4].programData };
    await expect(checkManifestPins(bad)).rejects.toThrow(/hawkeye/);
  });
});

describe('the collateral mint is part of the deployment context', () => {
  it('defaults to mainnet USDC (localnet and mainnet unchanged)', async () => {
    const ctx = await airbagContext();
    expect(ctx.usdcMint).toBe(USDC_MINT);
    expect(ctx.keys.usdcMint).toBe(USDC_MINT);
    expect(manifestDeployment(undefined)).toEqual({ ids: PLACEHOLDER_IDS, usdcMint: USDC_MINT });
  });

  it('a manifest mint routes into every derived account and builder', async () => {
    const ctx = await contextFromManifest(parseDeploymentManifest(devnetDoc()));
    expect(ctx.usdcMint).toBe(TEST_MINT);
    expect(ctx.keys.usdcMint).toBe(TEST_MINT);
    expect(ctx.keys.reserve).toBe(await ata(ctx.keys.vaultAuthority, TEST_MINT));
    expect(ctx.keys.creatorUsdc).toBe(await ata(ctx.keys.marketAuthority, TEST_MINT));
    expect(ctx.keys.daoUsdc).toBe(await ata(PM_AMM_PROTOCOL_DAO, TEST_MINT));
    expect(deploymentAltAddresses(ctx)).toContain(TEST_MINT);
    expect(deploymentAltAddresses(ctx)).not.toContain(USDC_MINT);

    const rk = await rungKeys(ctx.ids, { asset: 1, direction: 0, barrierE8: 6_200_000_000_000n, endTs: 1_795_134_600n, marketId: 77n }, ctx.usdcMint);
    expect(rk.escrowUsdc).toBe(await ata(rk.escrow, TEST_MINT));
    expect(rungAltAddresses(ctx, rk)).not.toContain(USDC_MINT);
    const buyer = await generateKeyPairSigner();
    const claim = await claimPda(ctx.ids, rk.rung, buyer.address, 1n);
    const buy = await buyClaimIx(ctx, buyer, rk, claim, { cover: 10_000_000n, nonce: 1n, amountIn: 1n, maxPremium: 2n } as never, { priceUpdate: rk.fixing });
    const sell = await sellBackIx(ctx, buyer, rk, claim, 1n);
    for (const ix of [buy, sell]) {
      const accts = ix.accounts!.map((a) => a.address);
      expect(accts).toContain(TEST_MINT);
      expect(accts).toContain(await ata(buyer.address, TEST_MINT));
      expect(accts).toContain(await ata(PM_AMM_PROTOCOL_DAO, TEST_MINT));
      expect(accts).not.toContain(USDC_MINT);
      expect(accts).not.toContain(await ata(buyer.address, USDC_MINT));
    }
  });
});
