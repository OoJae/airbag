/**
 * The devnet set-up transactions other than the program bootstrap:
 * - `fundRoles`: SOL top-ups from the deployer to the role keys and to the two program
 *   PDAs that pay pm-AMM rent (MarketAuthority: ~0.0392 SOL per market; VaultAuthority:
 *   ~0.0019 SOL per open LpPosition; spikes/pm-amm/INTERFACE.md §2.4);
 * - `ensureTestMint`: the test collateral mint (dUSDC, 6 decimals, mint authority =
 *   admin, no freeze authority) with Metaplex metadata, the pm-AMM DAO fee account for
 *   it (the pm-AMM requires `dao_usdc` owned by 4qXy… with the market's collateral mint,
 *   INTERFACE.md §2.2; ATA creation is permissionless), the collateral ATAs of the roles
 *   and the team capital in the admin ATA;
 * - `faucetMint`: a tester's ATA plus up to 1,000 dUSDC.
 * Each step reads the chain first and only does what is missing, so every command is
 * safe to re-run. With `dryRun` the transactions are built, signed and sized (and with
 * `simulate` simulated), never sent.
 */
import type { Address, Instruction, KeyPairSigner } from '@solana/kit';
import { getMintDecoder, getTokenDecoder } from '@solana-program/token';
import { PM_AMM_PROTOCOL_DAO, TOKEN_PROGRAM, type AirbagContext, ata, metadataPda, vault as vaultGen } from '@airbag/sdk';
import type { RpcChain } from '@airbag/archivist-prover/kit';

import { type TxRecord, planIxs, sendIxs } from '../localnet/bootstrap.js';
import type { DevnetSigners } from './keys.js';
import { createAtaIx, createMetadataIx, createMintIxs, mintToIx, transferSolIx } from './tokens.js';

export const SOL = 1_000_000_000n;
export const USD = 1_000_000n;

export const TEST_MINT = { name: 'Airbag devnet USDC', symbol: 'dUSDC', decimals: 6 } as const;
/** Largest faucet grant (whole dUSDC). */
export const FAUCET_MAX_USD = 1_000;

/**
 * SOL each role (or PDA) is topped up to by `devnet fund` / `devnet bootstrap`: 1.94 SOL
 * in all, sized from the rehearsal's measurements (docs/DEVNET.md §1) for the first
 * days of the Recoverable-first grid; `devnet fund` tops up again later.
 */
export const SOL_TARGETS = {
  admin: 200_000_000n, // bootstrap ~0.02 SOL (stage, Tables, 2 VolState); each faucet grant to a new wallet 0.00204 (its ATA)
  guardian: 10_000_000n, // pause-only
  factory: 400_000_000n, // ~0.024 SOL per rung (Rung, Fixing, escrow accounts, lookup table): ~16 rungs
  keeper: 100_000_000n, // ~0.0023 SOL per seed + re-anchor fees
  prover: 100_000_000n, // price accounts (0.0018 SOL each), posts, proofs, checkpoints, settlement
  pusher: 600_000_000n, // 2 posts per round: ~0.29 SOL/day at 3 s, ~0.17 at 5 s
  marketAuthority: 500_000_000n, // 0.0392 SOL per pm-AMM market, never returned: ~12 markets
  vaultAuthority: 30_000_000n, // 0.0019 SOL per open LpPosition (returned at withdrawal)
} as const;
export type FundTarget = keyof typeof SOL_TARGETS;

export interface StepOptions {
  chain: RpcChain;
  dryRun: boolean;
  simulate?: boolean;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

async function run(o: StepOptions, payer: KeyPairSigner, ixs: Instruction[], label: string, cu = 200_000): Promise<TxRecord> {
  return o.dryRun ? planIxs(o.chain, payer, ixs, label, cu, { simulate: o.simulate, log: o.log }) : sendIxs(o.chain, payer, ixs, label, cu, o.log);
}

export interface FundPlan {
  target: FundTarget;
  address: Address;
  balance: bigint;
  want: bigint;
  topUp: bigint;
}

/**
 * Top-ups needed: a balance below `threshold` × target is raised to the target
 * (`devnet fund`: threshold 1; a bootstrap re-run: ½, so re-running it does not send
 * dust top-ups for what the first run spent).
 */
export async function fundPlan(chain: RpcChain, k: Pick<DevnetSigners, 'admin' | 'guardian' | 'factory' | 'keeper' | 'prover' | 'pusher'>, ctx: AirbagContext, o: { targets?: Partial<Record<FundTarget, bigint>>; threshold?: number } = {}): Promise<FundPlan[]> {
  const targets = o.targets ?? SOL_TARGETS;
  const thresholdBps = BigInt(Math.round((o.threshold ?? 1) * 10_000));
  const who: Record<FundTarget, Address> = {
    admin: k.admin.address,
    guardian: k.guardian.address,
    factory: k.factory.address,
    keeper: k.keeper.address,
    prover: k.prover.address,
    pusher: k.pusher.address,
    marketAuthority: ctx.keys.marketAuthority,
    vaultAuthority: ctx.keys.vaultAuthority,
  };
  const out: FundPlan[] = [];
  for (const [t, want] of Object.entries(targets) as [FundTarget, bigint][]) {
    const balance = await chain.balance(who[t]);
    out.push({ target: t, address: who[t], balance, want, topUp: balance * 10_000n < want * thresholdBps ? want - balance : 0n });
  }
  return out;
}

export async function fundRoles(o: StepOptions & { deployer: KeyPairSigner; plan: FundPlan[] }): Promise<TxRecord[]> {
  const need = o.plan.filter((p) => p.topUp > 0n);
  if (!need.length) {
    o.log('roles funded, nothing to top up');
    return [];
  }
  const total = need.reduce((a, p) => a + p.topUp, 0n);
  const have = await o.chain.balance(o.deployer.address);
  if (!o.dryRun && have < total + 10_000_000n) throw new Error(`the deployer holds ${Number(have) / 1e9} SOL; the top-ups need ${Number(total) / 1e9} SOL + fees (docs/DEVNET.md §1)`);
  // a dozen transfers fit one transaction
  const ixs = need.map((p) => transferSolIx(o.deployer, p.address, p.topUp));
  return [await run(o, o.deployer, ixs, `fund ${need.map((p) => `${p.target} +${Number(p.topUp) / 1e9}`).join(', ')} SOL`, 50_000)];
}

export interface MintStatus {
  mint: Address;
  exists: boolean;
  authority: Address | null;
  decimals?: number;
  supply?: bigint;
  metadata: boolean;
  daoFeeAccount: { address: Address; exists: boolean };
  adminBalance: bigint;
  teamDeposited: bigint;
}

export async function tokenBalance(chain: RpcChain, owner: Address, mint: Address): Promise<bigint | null> {
  const [a] = await chain.getAccounts([await ata(owner, mint)]);
  return a.exists ? getTokenDecoder().decode(a.data).amount : null;
}

export async function mintStatus(chain: RpcChain, mint: Address, admin: Address, ctx: AirbagContext): Promise<MintStatus> {
  const dao = await ata(PM_AMM_PROTOCOL_DAO, mint);
  const [m, md, d, v] = await chain.getAccounts([mint, await metadataPda(mint), dao, ctx.keys.vault]);
  const dec = m.exists && m.owner === TOKEN_PROGRAM ? getMintDecoder().decode(m.data) : undefined;
  return {
    mint,
    exists: m.exists,
    authority: dec ? (dec.mintAuthority.__option === 'Some' ? dec.mintAuthority.value : null) : null,
    decimals: dec?.decimals,
    supply: dec?.supply,
    metadata: md.exists,
    daoFeeAccount: { address: dao, exists: d.exists },
    adminBalance: (await tokenBalance(chain, admin, mint)) ?? 0n,
    teamDeposited: v.exists ? vaultGen.getVaultDecoder().decode(v.data).teamDeposits : 0n,
  };
}

export interface MintOptions extends StepOptions {
  keys: Pick<DevnetSigners, 'deployer' | 'admin' | 'treasury' | 'prover' | 'keeper' | 'factory' | 'usdc-mint'>;
  ctx: AirbagContext;
  /** Team capital to hold in the admin ATA before the bootstrap's team deposit (base units). */
  teamCapital: bigint;
  metadata: boolean;
}

/** Creates the test mint, its metadata, the DAO fee account, the role ATAs and the team capital; skips what exists. */
export async function ensureTestMint(o: MintOptions): Promise<{ records: TxRecord[]; before: MintStatus }> {
  const { keys, ctx } = o;
  const mint = keys['usdc-mint'].address;
  if (ctx.usdcMint !== mint) throw new Error(`context mint ${ctx.usdcMint} is not the usdc-mint key ${mint}`);
  const st = await mintStatus(o.chain, mint, keys.admin.address, ctx);
  const records: TxRecord[] = [];
  if (st.exists && st.authority !== keys.admin.address) throw new Error(`mint ${mint} exists with authority ${st.authority}, not the admin ${keys.admin.address}: refusing`);
  if (st.exists && st.decimals !== TEST_MINT.decimals) throw new Error(`mint ${mint} has ${st.decimals} decimals, expected ${TEST_MINT.decimals}`);

  // 1. the mint (+ metadata so wallets show "dUSDC")
  const first: Instruction[] = [];
  if (!st.exists) first.push(...createMintIxs(keys.deployer, keys['usdc-mint'], keys.admin.address, TEST_MINT.decimals));
  else o.log('mint exists, skipped', { mint });
  if (o.metadata && !st.metadata) first.push(await createMetadataIx(keys.deployer, mint, keys.admin, { name: TEST_MINT.name, symbol: TEST_MINT.symbol }));
  if (first.length) records.push(await run(o, keys.deployer, first, `create ${TEST_MINT.symbol} mint (${TEST_MINT.decimals} decimals, authority admin)${o.metadata && !st.metadata ? ' + metadata' : ''}`, 150_000));

  // 2. token accounts: the pm-AMM DAO fee account for this mint, the treasury (fee sweeps), the team wallet, prover (bounty), keeper, factory
  const owners: [string, Address][] = [
    ['pm-AMM DAO', PM_AMM_PROTOCOL_DAO],
    ['treasury', keys.treasury.address],
    ['admin', keys.admin.address],
    ['prover', keys.prover.address],
    ['keeper', keys.keeper.address],
    ['factory', keys.factory.address],
  ];
  const atas = await Promise.all(owners.map(async ([, w]) => ata(w, mint)));
  const accs = await o.chain.getAccounts(atas);
  const missing = owners.filter((_, i) => !accs[i].exists);
  if (missing.length) records.push(await run(o, keys.deployer, await Promise.all(missing.map(([, w]) => createAtaIx(keys.deployer, w, mint))), `create ${TEST_MINT.symbol} accounts: ${missing.map(([n]) => n).join(', ')}`, 200_000));
  else o.log('token accounts exist, skipped');

  // 3. team capital: top the admin ATA up to `teamCapital`, unless the team deposit already happened
  if (st.teamDeposited > 0n) o.log('team deposit already in the vault: no team capital minted', { teamDeposited: st.teamDeposited });
  else if (st.adminBalance < o.teamCapital) {
    const amount = o.teamCapital - st.adminBalance;
    records.push(await run(o, keys.deployer, [await mintToIx(mint, keys.admin.address, keys.admin, amount)], `mint ${Number(amount) / 1e6} ${TEST_MINT.symbol} team capital to the admin`, 50_000));
  } else o.log('admin already holds the team capital', { balance: st.adminBalance });
  return { records, before: st };
}

/** `devnet faucet`: the tester's ATA (idempotent) + `amount` (≤ 1,000 dUSDC), signed by the admin (mint authority, payer). */
export async function faucetMint(o: StepOptions & { admin: KeyPairSigner; mint: Address; wallet: Address; amount: bigint }): Promise<TxRecord> {
  if (o.amount <= 0n || o.amount > BigInt(FAUCET_MAX_USD) * USD) throw new Error(`faucet amount must be in (0, ${FAUCET_MAX_USD}] ${TEST_MINT.symbol}`);
  const ixs = [await createAtaIx(o.admin, o.wallet, o.mint), await mintToIx(o.mint, o.wallet, o.admin, o.amount)];
  return run(o, o.admin, ixs, `faucet ${Number(o.amount) / 1e6} ${TEST_MINT.symbol} → ${o.wallet}`, 60_000);
}

/** Parses a faucet amount in whole or decimal dUSDC ("250", "12.5"); default 100. */
export function parseFaucetAmount(v: string | undefined): bigint {
  const s = (v ?? '100').trim();
  if (!/^\d{1,4}(\.\d{1,6})?$/.test(s)) throw new Error(`faucet amount "${s}": a number of ${TEST_MINT.symbol}, at most ${FAUCET_MAX_USD}`);
  const [w, f = ''] = s.split('.');
  const amount = BigInt(w) * USD + BigInt((f + '000000').slice(0, 6));
  if (amount <= 0n || amount > BigInt(FAUCET_MAX_USD) * USD) throw new Error(`faucet amount must be in (0, ${FAUCET_MAX_USD}] ${TEST_MINT.symbol}`);
  return amount;
}
