/**
 * A deployment image for the mock chain, built only with the generated Codama
 * codecs (the same bytes the programs write): Config with PolicyParams::DEFAULT
 * (programs/airbag_rungs/src/state.rs), neutral tables (logic::neutral_tables),
 * a vault, samplers, rungs, fixings, escrows and claims.
 */
import { type Address, address, none, generateKeyPairSigner } from '@solana/kit';
import { getMintEncoder, getTokenEncoder, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import {
  type AirbagContext,
  FEED_IDS,
  PM_AMM_PROGRAM,
  type RungKeys,
  airbagContext,
  claims as claimsGen,
  claimPda,
  hexToBytes,
  randomMarketId,
  rungKeys,
  rungs as rungsGen,
  vault as vaultGen,
} from '@airbag/sdk';

import type { MockChain } from './mockChain.js';

type RO = { readonly length: number; readonly [i: number]: number };

export function blank<T>(dec: { decode(b: Uint8Array): T }, size: number, disc: RO): T {
  const z = new Uint8Array(size);
  for (let i = 0; i < disc.length; i++) z[i] = disc[i];
  return dec.decode(z);
}

export const POLICY_DEFAULT: rungsGen.PolicyParams = {
  armDelayS: 30n,
  proofGraceS: 3_600n,
  maxConfBpsSingle: 25n,
  maxConfBpsPair: 200n,
  pairMinSepS: 1n,
  pairMaxSepS: 10n,
  maxFutureSkewS: 10n,
  confKNum: 0n,
  confKDen: 1n,
  checkpointOffsetsS: [0n, 15n, 30n, 45n, 60n],
  checkpointMaxLagS: 10n,
  checkpointMaxConfBps: 100n,
  challengeWindowS: 600n,
  fallbackAfterS: 72n * 3_600n,
  minFallbackCheckpoints: 3,
  buyMaxStalenessS: 8n,
  buyMaxConfBps: 25n,
  minDstarBps: 100n,
  maxDstarBps: 3_500n,
  minTimeToExpiryS: 600n,
  finalLockS: 300n,
  eventLockS: 300n,
  minRungDurationS: 3_600n,
  volMinIntervalS: 60n,
  volMaxAgeS: 30n,
  volMaxStalenessS: 1_800n,
  sigmaBreakerE2: 400n,
  breakerWindowMinS: 240n,
  breakerWindowMaxS: 360n,
  confBreakerBps: 25n,
  confBreakerSpanS: 30n,
  breakerCooldownS: 1_800n,
};

export const USD = 1_000_000n;

export interface MockDeployment {
  ctx: AirbagContext;
  chain: MockChain;
  config: rungsGen.Config;
  tables: rungsGen.Tables;
  vault: vaultGen.Vault;
  writeConfig(c: rungsGen.Config): void;
  writeVault(v: vaultGen.Vault): void;
  writeTables(t: rungsGen.Tables): void;
  addRung(p: { asset: number; direction: number; barrierE8: bigint; endTs: bigint; class?: number; seeded?: bigint; singleRulePaid?: bigint; status?: number; sizeThreshold?: bigint; extensionAtCreate?: bigint }): Promise<{ rk: RungKeys; rung: rungsGen.Rung }>;
  addClaim(rk: RungKeys, p: { owner?: Address; cover: bigint; t0: bigint; nonce?: bigint; status?: number }): Promise<{ address: Address; owner: Address }>;
  fixing(asset: number, endTs: bigint): rungsGen.Fixing | undefined;
  writeFixing(asset: number, endTs: bigint, f: rungsGen.Fixing): Promise<void>;
  setVol(asset: number, v: Partial<rungsGen.VolState>): void;
  setTokenBalance(account: Address, owner: Address, mint: Address, amount: bigint): void;
}

export async function mockDeployment(chain: MockChain, opts: { assets?: number[] } = {}): Promise<MockDeployment> {
  const ctx = await airbagContext();
  const ids = ctx.ids;
  const config = blank(rungsGen.getConfigDecoder(), rungsGen.getConfigSize(), rungsGen.CONFIG_DISCRIMINATOR);
  const feedOf = (a: number) => hexToBytes([FEED_IDS.SOL, FEED_IDS.BTC, FEED_IDS.ETH][a] ?? '00'.repeat(32));
  config.activeTablesVersion = 1;
  config.usdcMint = ctx.keys.usdcMint;
  config.params.policy = { ...POLICY_DEFAULT };
  config.params.pmAmmSlot = 457_158_853n;
  config.params.assets = config.params.assets.map((a, i) => (i < 3 ? { ...a, enabled: true, pythFeedId: feedOf(i), sizeThreshold: 1_000n * USD } : a));
  const tables = blank(rungsGen.getTablesDecoder(), rungsGen.getTablesSize(), rungsGen.TABLES_DISCRIMINATOR);
  tables.version = 1;
  tables.status = 1;
  tables.params = {
    ...tables.params,
    ewmaHalfLifeS: 6n * 3_600n,
    horizonBoundsS: [3_600n, 86_400n, 7n * 86_400n, 400n * 86_400n],
    kBoundsE4: [5_000, 7_500, 10_000, 12_500, 15_000, 17_500, 20_000, 65_535],
    pathMultE4: tables.params.pathMultE4.map((a) => a.map((c) => c.map((d) => d.map((h) => h.map(() => 10_000))))),
    smileE4: tables.params.smileE4.map((a) => a.map((c) => c.map((d) => d.map((h) => h.map(() => 10_000))))),
    marginBps: 3_000,
    gasUsdc: 100_000n,
    maxDzE4: 1_000,
    bucketMarginBps: 1_000,
    kMarginLpBps: 25,
    kNodesE4: [3_600, 6_170, 8_690, 11_200, 13_710, 16_220, 18_730, 21_670],
    hNodesS: [1_800, 43_200, 345_600, 2_592_000],
    anchorSmileE4: tables.params.anchorSmileE4.map((a) => a.map((c) => c.map((d) => d.map((h) => h.map(() => 10_000))))),
  };
  const vault = blank(vaultGen.getVaultDecoder(), vaultGen.getVaultSize(), vaultGen.VAULT_DISCRIMINATOR);
  vault.reserve = ctx.keys.reserve;
  vault.params = { ...vault.params, tierCaps: [100n * USD, 250n * USD, 500n * USD], maxSeedPerRung: 5_000n * USD, rungCapBpsOfReserve: 2_500n, assetDirCapBps: 6_000n, classCapBps: [3_000n, 7_000n] };

  const writeConfig = (c: rungsGen.Config) => chain.set(ctx.keys.config, ids.rungs, new Uint8Array(rungsGen.getConfigEncoder().encode(c)));
  const writeTables = (t: rungsGen.Tables) => chain.set(ctx.tables, ids.rungs, new Uint8Array(rungsGen.getTablesEncoder().encode(t)));
  const writeVault = (v: vaultGen.Vault) => chain.set(ctx.keys.vault, ids.vault, new Uint8Array(vaultGen.getVaultEncoder().encode(v)));
  writeConfig(config);
  writeTables(tables);
  writeVault(vault);
  const setTokenBalance = (account: Address, owner: Address, mint: Address, amount: bigint) =>
    chain.set(
      account,
      TOKEN_PROGRAM_ADDRESS,
      new Uint8Array(getTokenEncoder().encode({ mint, owner, amount, delegate: none(), state: 1, isNative: none(), delegatedAmount: 0n, closeAuthority: none() })),
    );
  setTokenBalance(ctx.keys.reserve, ctx.keys.vaultAuthority, ctx.keys.usdcMint, 3_000n * USD);
  const setVol = (asset: number, v: Partial<rungsGen.VolState>) => {
    const base = blank(rungsGen.getVolStateDecoder(), rungsGen.getVolStateSize(), rungsGen.VOL_STATE_DISCRIMINATOR);
    chain.set(ctx.vol[asset], ids.rungs, new Uint8Array(rungsGen.getVolStateEncoder().encode({ ...base, asset, ...v })));
  };
  for (const a of opts.assets ?? [0, 1]) setVol(a, { samples: 10n, varBits: 0n, lastPublishTime: chain.nowTs - 30n, lastGridTs: chain.nowTs - 30n });

  const fixings = new Map<string, rungsGen.Fixing>();
  const writeFixing = async (asset: number, endTs: bigint, f: rungsGen.Fixing) => {
    const rk = await rungKeys(ids, { asset, direction: 0, barrierE8: 1n, endTs, marketId: 1n });
    fixings.set(`${asset}:${endTs}`, f);
    chain.set(rk.fixing, ids.rungs, new Uint8Array(rungsGen.getFixingEncoder().encode(f)));
  };

  return {
    ctx,
    chain,
    config,
    tables,
    vault,
    writeConfig,
    writeVault,
    writeTables,
    setVol,
    setTokenBalance,
    fixing: (asset, endTs) => fixings.get(`${asset}:${endTs}`),
    writeFixing,
    async addRung(p) {
      const rk = await rungKeys(ids, { asset: p.asset, direction: p.direction, barrierE8: p.barrierE8, endTs: p.endTs, marketId: randomMarketId() });
      const rung = blank(rungsGen.getRungDecoder(), rungsGen.getRungSize(), rungsGen.RUNG_DISCRIMINATOR);
      Object.assign(rung, {
        asset: p.asset,
        direction: p.direction,
        barrierE8: p.barrierE8,
        endTs: p.endTs,
        market: rk.market,
        marketId: rk.marketId,
        yesMint: rk.yesMint,
        noMint: rk.noMint,
        pmVault: rk.pmVault,
        fixing: rk.fixing,
        seedPriceBps: 500,
        createdAt: chain.nowTs - 3_600n,
        status: p.status ?? 1,
        class: p.class ?? 0,
        extensionAtCreate: p.extensionAtCreate ?? 0n,
        terms: {
          armDelayS: 30n,
          proofGraceS: 3_600n,
          maxConfBpsSingle: 25n,
          maxConfBpsPair: 200n,
          pairMinSepS: 1n,
          pairMaxSepS: 10n,
          maxFutureSkewS: 10n,
          confKNum: 0n,
          confKDen: 1n,
          sizeThreshold: p.sizeThreshold ?? 1_000n * USD,
          pythFeedId: feedOf(p.asset),
          chainlinkStreamId: new Uint8Array(32),
        },
      });
      chain.set(rk.rung, ids.rungs, new Uint8Array(rungsGen.getRungEncoder().encode(rung)));
      if (!fixings.has(`${p.asset}:${p.endTs}`)) {
        const f = blank(rungsGen.getFixingDecoder(), rungsGen.getFixingSize(), rungsGen.FIXING_DISCRIMINATOR);
        f.asset = p.asset;
        f.endTs = p.endTs;
        f.pythFeedId = feedOf(p.asset);
        fixings.set(`${p.asset}:${p.endTs}`, f);
        chain.set(rk.fixing, ids.rungs, new Uint8Array(rungsGen.getFixingEncoder().encode(f)));
      }
      const esc = blank(claimsGen.getRungEscrowDecoder(), claimsGen.getRungEscrowSize(), claimsGen.RUNG_ESCROW_DISCRIMINATOR);
      Object.assign(esc, { rung: rk.rung, market: rk.market, yesMint: rk.yesMint, noMint: rk.noMint, singleRulePaid: p.singleRulePaid ?? 0n });
      chain.set(rk.escrow, ids.claims, new Uint8Array(claimsGen.getRungEscrowEncoder().encode(esc)));
      const inv = blank(vaultGen.getRungInventoryDecoder(), vaultGen.getRungInventorySize(), vaultGen.RUNG_INVENTORY_DISCRIMINATOR);
      Object.assign(inv, { rung: rk.rung, market: rk.market, asset: p.asset, direction: p.direction, seeded: p.seeded ?? 1_000n * USD, status: 1 });
      chain.set(rk.inventory, ids.vault, new Uint8Array(vaultGen.getRungInventoryEncoder().encode(inv)));
      // the mints and pm vault the factory reads
      chain.set(rk.yesMint, TOKEN_PROGRAM_ADDRESS, new Uint8Array(getMintEncoder().encode({ mintAuthority: none(), supply: 0n, decimals: 6, isInitialized: true, freezeAuthority: none() })));
      chain.set(rk.noMint, TOKEN_PROGRAM_ADDRESS, new Uint8Array(getMintEncoder().encode({ mintAuthority: none(), supply: 0n, decimals: 6, isInitialized: true, freezeAuthority: none() })));
      void PM_AMM_PROGRAM;
      return { rk, rung };
    },
    async addClaim(rk, p) {
      const owner = p.owner ?? (await generateKeyPairSigner()).address;
      const nonce = p.nonce ?? BigInt(Math.floor(Math.random() * 1e9));
      const addr = await claimPda(ids, rk.rung, owner, nonce);
      const c = blank(claimsGen.getClaimDecoder(), claimsGen.getClaimSize(), claimsGen.CLAIM_DISCRIMINATOR);
      Object.assign(c, { owner, rung: rk.rung, nonce, cover: p.cover, t0: p.t0, escrowed: 2n * p.cover, status: p.status ?? 0 });
      chain.set(addr, ids.claims, new Uint8Array(claimsGen.getClaimEncoder().encode(c)));
      return { address: addr, owner };
    },
  };
}

export const SOME_ADDRESS = address('So11111111111111111111111111111111111111112');
