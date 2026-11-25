//! Vault accounts (champion.md §4.4, program 3).
//!
//! | account | seeds | role |
//! |---|---|---|
//! | `Vault` | `["vault"]` | reserve books, locks by asset/direction, caps, breakers, drawdown window, timelocks |
//! | VaultAuthority | `["vault_authority"]` | System-owned PDA with no data: owns the reserve ATA and pools, is the LP of every rung, pays LpPosition rent |
//! | reserve | ATA(VaultAuthority, USDC) | backs every open claim (I1: balance >= Σ open X) |
//! | `fee_pool` / `bounty_pool` / `captains_pool` | `["fee_pool"]` / `["bounty_pool"]` / `["captains_pool"]` | USDC token accounts owned by VaultAuthority |
//! | `RungInventory` | `["inventory", rung]` | per-rung seed, cover locked on the rung, LP lifecycle |

use anchor_lang::prelude::*;

pub use airbag_guard::caps::{CLASS_COVER, CLASS_LADDER, NUM_CLASSES};

pub const MAX_ASSETS: usize = 4;
/// Index `asset * 2 + direction`.
pub const ASSET_DIRS: usize = MAX_ASSETS * 2;

pub const INV_SEEDED: u8 = 1;
pub const INV_LOCKED: u8 = 2;

pub const BREAKER_PM_AMM_UPGRADED: u8 = 0;
pub const BREAKER_RETURN_SIGMA: u8 = 1;
pub const BREAKER_CONF_WIDE: u8 = 2;
pub const BREAKER_DRAWDOWN: u8 = 3;

/// Timelocked vault parameters.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Debug, PartialEq, Eq)]
pub struct VaultParams {
    /// The admin (Squads v4 vault), rotatable through the timelock (review O5).
    pub admin: Pubkey,
    /// rung-factory keeper: seeds, re-anchors, pulls residuals.
    pub keeper: Pubkey,
    /// Can cancel a queued withdrawal; cannot move funds.
    pub guardian: Pubkey,
    /// USDC token account receiving the treasury share of fees.
    pub treasury: Pubkey,
    pub timelock_s: i64,
    /// Per-claim cover caps by tier, base units ($100 / $250 / $500).
    pub tier_caps: [u64; 3],
    pub tier: u8,
    pub rung_cap_bps_of_reserve: u64,
    /// Per-rung cap as a multiple of the vault's OWN share of the pool value;
    /// 0 turns the cap off (capital model v2, FINDINGS_v2 §1.2).
    pub rung_cap_pool_multiple: u64,
    pub asset_dir_cap_bps: u64,
    /// Largest seed per rung. pm-AMM depth bound (reported privately; see the seed
    /// cap), so the launch default is $5,000.
    pub max_seed_per_rung: u64,
    /// "24 h drawdown > 10 % of NAV" breaker.
    pub drawdown_bps: u64,
    pub drawdown_window_s: i64,
    /// Share of the reserve each product class (`Rung::class`: 0 cover,
    /// 1 ladder) may lock, bps. FINDINGS_v2: cover <= 30 %, ladder <= 70 %
    /// bounds the worst historical weekend below 30 % of the reserve.
    pub class_cap_bps: [u64; NUM_CLASSES],
}

impl VaultParams {
    /// The launch default: capital model v2 "Recoverable-first"
    /// (research/montecarlo/FINDINGS_v2.md "Recommendation"): Starter tier caps
    /// ($100 per claim), 25 % of reserve per rung, NO 5 × pool-value cap,
    /// 60 % per asset-direction, at most $5,000 of seed per rung (pm-AMM depth
    /// bound, reported privately; see the seed cap), cover <= 30 % and ladder <= 70 % of the reserve.
    ///
    /// VERIFY_v2 §9: without the pool-value cap the 1-in-100 month at caps is
    /// $214–$353 worse at Starter/Lean sizes than with it; the reserve split,
    /// not the pool cap, is what bounds the weekend tail. Turn the cap back on
    /// (`rung_cap_pool_multiple = 5`) through the timelock if that trade is
    /// not wanted.
    pub fn recoverable_first(admin: Pubkey, keeper: Pubkey, guardian: Pubkey, treasury: Pubkey) -> Self {
        let caps = airbag_guard::caps::CapParams::RECOVERABLE_FIRST;
        VaultParams {
            admin,
            keeper,
            guardian,
            treasury,
            timelock_s: 72 * 3_600,
            tier_caps: [100_000_000, 250_000_000, 500_000_000],
            tier: 0,
            rung_cap_bps_of_reserve: caps.rung_cap_bps_of_reserve,
            rung_cap_pool_multiple: caps.rung_cap_pool_multiple,
            asset_dir_cap_bps: caps.asset_dir_cap_bps,
            max_seed_per_rung: 5_000_000_000,
            drawdown_bps: 1_000,
            drawdown_window_s: 86_400,
            class_cap_bps: caps.class_cap_bps,
        }
    }

    /// PLAN.md's original Starter tier ("Capital plan"): 5 × pool value per
    /// rung, $25K max seed, one shared reserve book. Kept for the VM suites,
    /// which seed $20K rungs to exercise pool depth; deploy with
    /// [`VaultParams::recoverable_first`].
    pub fn starter(admin: Pubkey, keeper: Pubkey, guardian: Pubkey, treasury: Pubkey) -> Self {
        VaultParams {
            admin,
            keeper,
            guardian,
            treasury,
            timelock_s: 72 * 3_600,
            tier_caps: [100_000_000, 250_000_000, 500_000_000],
            tier: 0,
            rung_cap_bps_of_reserve: 2_500,
            rung_cap_pool_multiple: 5,
            asset_dir_cap_bps: 6_000,
            max_seed_per_rung: 25_000_000_000,
            drawdown_bps: 1_000,
            drawdown_window_s: 86_400,
            class_cap_bps: [airbag_guard::caps::BPS_DENOM; NUM_CLASSES],
        }
    }

    pub fn caps(&self) -> airbag_guard::caps::CapParams {
        airbag_guard::caps::CapParams {
            tier_cap: self.tier_caps[(self.tier as usize).min(2)],
            rung_cap_bps_of_reserve: self.rung_cap_bps_of_reserve,
            rung_cap_pool_multiple: self.rung_cap_pool_multiple,
            asset_dir_cap_bps: self.asset_dir_cap_bps,
            class_cap_bps: self.class_cap_bps,
        }
    }
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    /// Always equal to `params.admin` (set on init and on every `apply_params`).
    pub admin: Pubkey,
    pub usdc_mint: Pubkey,
    pub reserve: Pubkey,
    pub fee_pool: Pubkey,
    pub bounty_pool: Pubkey,
    pub captains_pool: Pubkey,
    pub params: VaultParams,
    pub pending: VaultParams,
    pub pending_eta: i64,
    /// Σ open cover (I1: reserve balance >= this).
    pub locked_total: u64,
    pub locked_by_asset_dir: [u64; ASSET_DIRS],
    pub open_claims: u64,
    // breakers: new sales stop; payouts and exits never do
    pub asset_halted_until: [i64; MAX_ASSETS],
    pub global_halted_until: i64,
    pub pm_amm_halted: bool,
    pub last_breaker_kind: u8,
    pub last_breaker_at: i64,
    // drawdown window
    pub dd_start: i64,
    pub dd_start_nav: u64,
    pub dd_paid: u64,
    pub dd_premiums: u64,
    // lifetime books (reconciled by the indexer)
    pub total_premiums: u64,
    pub total_paid: u64,
    pub total_released: u64,
    pub total_seeded: u64,
    pub total_collected: u64,
    pub team_deposits: u64,
    pub team_withdrawals: u64,
    pub fees_swept: u64,
    pub bounties_paid: u64,
    // timelocked team withdrawal (free reserve only)
    pub withdrawal_amount: u64,
    pub withdrawal_eta: i64,
    pub withdrawal_destination: Pubkey,
    pub authority_bump: u8,
    pub bump: u8,
    /// Σ open cover per product class (`Rung::class`), capped by
    /// `params.class_cap_bps`.
    pub locked_by_class: [u64; NUM_CLASSES],
}

impl Vault {
    pub fn asset_dir_index(asset: u8, direction: u8) -> usize {
        (asset as usize).min(MAX_ASSETS - 1) * 2 + (direction as usize & 1)
    }

    pub fn sales_halted(&self, asset: u8, now: i64) -> bool {
        self.pm_amm_halted
            || now < self.global_halted_until
            || self.asset_halted_until.get(asset as usize).is_some_and(|&t| now < t)
    }

    pub fn drawdown(&self) -> airbag_guard::caps::DrawdownWindow {
        airbag_guard::caps::DrawdownWindow {
            start: self.dd_start,
            start_nav: self.dd_start_nav,
            paid: self.dd_paid,
            premiums: self.dd_premiums,
        }
    }

    pub fn set_drawdown(&mut self, w: airbag_guard::caps::DrawdownWindow) {
        self.dd_start = w.start;
        self.dd_start_nav = w.start_nav;
        self.dd_paid = w.paid;
        self.dd_premiums = w.premiums;
    }
}

#[account]
#[derive(InitSpace)]
pub struct RungInventory {
    pub rung: Pubkey,
    pub market: Pubkey,
    pub asset: u8,
    pub direction: u8,
    pub seeded: u64,
    pub seeded_at: i64,
    /// Σ open cover on this rung (per-rung cap).
    pub locked_cover: u64,
    pub status: u8,
    pub usdc_collected: u64,
    pub reanchors: u32,
    pub bump: u8,
    /// The vault's LP shares in the pool (I80F48 bits), from `seed_rung`. The
    /// per-rung pool-value cap counts only this share of the pool (review
    /// P1-L3): a third party's `deposit_liquidity` cannot lift it.
    pub lp_shares: u128,
}
