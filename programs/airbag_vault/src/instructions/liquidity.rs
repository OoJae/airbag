//! The vault as sole LP and first arbitrageur of every rung.
//!
//! - `seed_rung` (keeper): the pm-AMM `deposit_liquidity` bootstrap, in the same
//!   transaction and clock second as `airbag_rungs::create_rung`; never again
//!   for that rung (a re-seed restarts at the seed price, INTERFACE.md §13.4.3).
//!   The seeded pool must sit inside the z-band of the oracle anchor D* (fresh
//!   Full print, fresh EWMA, active tables), exactly like a re-anchor (review
//!   P1-M2): a mis-seeded pool would hand its first outside trader up to the
//!   pool's whole curve value.
//! - `reanchor` (keeper): a fee-free YES↔NO swap toward the anchor D*; the
//!   result must land inside the z-band no farther from the anchor than it
//!   started, or be a partial same-side step strictly closer to it
//!   (`airbag_guard::pricing::check_reanchor`); anything else is rejected.
//! - `claim_residuals` (keeper): pull released residuals and excess into the
//!   vault's YES/NO inventory (re-anchoring stock).
//! - `final_lock` (anyone, from T − 5 min): withdraw all liquidity (or claim
//!   residuals if the market already resolved). Returns YES and NO, never USDC.
//! - `collect` (anyone): `claim_winnings` after resolution, `redeem_pair` before;
//!   the USDC lands in the reserve.
//!
//! Every pm-AMM CPI is refused unless its ProgramData deploy slot equals the pin.

use crate::constants::*;
use crate::errors::VaultError;
use crate::events::*;
use crate::logic;
use crate::state::*;
use airbag_guard::caps::{check_reserve_move, ReserveMove};
use airbag_guard::onchain::{check_pm_amm_pin, read_lp_position, read_market, with_view};
use airbag_guard::pricing;
use airbag_guard::pyth::check_fresh_print;
use airbag_guard::BarrierDirection;
use airbag_rungs::state::{Config as RungsConfig, Rung, Tables, VolState, RUNG_LIVE, TABLES_ACTIVE};
use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};
use pm_amm_cpi::{PmAmm, SwapDirection};

fn market_authority_key() -> Pubkey {
    Pubkey::find_program_address(&[MARKET_AUTHORITY], &airbag_rungs::ID).0
}

#[derive(Accounts)]
pub struct SeedRung<'info> {
    #[account(mut)]
    pub keeper: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT],
        bump = vault.bump,
        constraint = vault.params.keeper == keeper.key() @ VaultError::NotKeeper
    )]
    pub vault: Box<Account<'info, Vault>>,
    /// The LP signer; pays the LpPosition rent (1,900,080 lamports, refunded on full withdrawal).
    #[account(mut, seeds = [VAULT_AUTHORITY], bump = vault.authority_bump)]
    pub vault_authority: SystemAccount<'info>,
    #[account(mut, address = vault.reserve)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [CONFIG], bump = config.bump, seeds::program = airbag_rungs::ID)]
    pub config: Box<Account<'info, RungsConfig>>,
    /// The active tables (smile, max Δz) for the anchor check (P1-M2).
    #[account(
        constraint = tables.version == config.active_tables_version && tables.status == TABLES_ACTIVE @ VaultError::TablesNotActive
    )]
    pub tables: Box<Account<'info, Tables>>,
    /// The asset's EWMA sampler (must be fresh).
    #[account(constraint = vol.asset == rung.asset @ VaultError::AssetNotEnabled)]
    pub vol: Box<Account<'info, VolState>>,
    pub rung: Box<Account<'info, Rung>>,
    #[account(
        init,
        payer = keeper,
        space = 8 + RungInventory::INIT_SPACE,
        seeds = [INVENTORY, rung.key().as_ref()],
        bump
    )]
    pub inventory: Box<Account<'info, RungInventory>>,
    /// CHECK: a fresh Full Pyth print of the rung's asset (re-validated, as in
    /// `buy_claim` and `reanchor`).
    pub price_update: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the receiver that owns `price_update` (pin check).
    pub receiver_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of that receiver's Wormhole receiver (pin check, R1).
    pub wormhole_program_data: UncheckedAccount<'info>,
    /// CHECK: the rung's pm-AMM market.
    #[account(mut, address = rung.market)]
    pub market: UncheckedAccount<'info>,
    #[account(address = vault.usdc_mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    /// CHECK: the market's collateral vault.
    #[account(mut, address = rung.pm_vault)]
    pub pm_vault: UncheckedAccount<'info>,
    /// CHECK: pm-AMM LpPosition PDA `["lp", market, vault_authority]` (created by the CPI).
    #[account(mut)]
    pub lp_position: UncheckedAccount<'info>,
    pub pm_amm_program: Program<'info, PmAmm>,
    /// CHECK: pm-AMM ProgramData (slot guard).
    pub pm_amm_program_data: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_seed_rung(ctx: Context<SeedRung>, amount: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    check_pm_amm_pin(&a.pm_amm_program_data, a.config.params.pm_amm_slot)?;
    require!(a.rung.status == RUNG_LIVE, VaultError::RungNotLive);
    // P1-M2: the anchor comes from a print, so never on a suspect oracle (L7)
    require!(!a.config.outage_active(), VaultError::OracleOutage);
    let z_anchor = oracle_anchor_z(
        &a.config,
        &a.tables,
        &a.vol,
        &a.rung,
        &a.price_update.to_account_info(),
        &a.receiver_program_data.to_account_info(),
        &a.wormhole_program_data.to_account_info(),
        now,
        true,
    )?;
    require!(
        amount >= pm_amm_cpi::limits::MIN_DEPOSIT && amount <= a.vault.params.max_seed_per_rung,
        VaultError::SeedTooLarge
    );
    airbag_guard::caps::check_free(amount, a.reserve.amount, a.vault.locked_total)?;
    let m = read_market(&a.market)?;
    logic::check_first_deposit(&m, now, &market_authority_key().to_bytes()).map_err(|e| {
        msg!("seed_rung: {}", e);
        if m.start_ts != now {
            VaultError::NotSameSecondAsInit
        } else if m.total_lp_shares != 0 {
            VaultError::AlreadySeeded
        } else {
            VaultError::MarketAuthorityMismatch
        }
    })?;
    let (lp, _) = pm_amm_cpi::pda::lp_position(&a.market.key(), &a.vault_authority.key());
    require_keys_eq!(a.lp_position.key(), lp, VaultError::MarketMismatch);

    let reserve_before = a.reserve.amount;
    let bump = [a.vault.authority_bump];
    let seeds: &[&[u8]] = &[VAULT_AUTHORITY, &bump];
    pm_amm_cpi::cpi::deposit_liquidity(
        CpiContext::new_with_signer(
            pm_amm_cpi::ID,
            pm_amm_cpi::cpi::accounts::DepositLiquidity {
                signer: a.vault_authority.to_account_info(),
                market: a.market.to_account_info(),
                collateral_mint: a.collateral_mint.to_account_info(),
                vault: a.pm_vault.to_account_info(),
                user_collateral: a.reserve.to_account_info(),
                lp_position: a.lp_position.to_account_info(),
                system_program: a.system_program.to_account_info(),
                token_program: a.token_program.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )?;
    // R6: the deposit takes exactly `amount` from the reserve (and I1 holds).
    ctx.accounts.reserve.reload()?;
    check_reserve_move(reserve_before, ctx.accounts.reserve.amount, ReserveMove::Out(amount))?;
    airbag_guard::caps::check_reserve_covers(ctx.accounts.reserve.amount, ctx.accounts.vault.locked_total)?;
    // P1-M2: the seeded pool's own score must lie in the z-band of the anchor
    let z_pool = pricing::pool_z(&read_market(&ctx.accounts.market)?)?;
    let max_dz = pricing::e4_to_fixed(ctx.accounts.tables.params.max_dz_e4 as u64)?;
    pricing::check_pool_band(z_pool, z_anchor, max_dz).map_err(|_| error!(VaultError::SeedOutOfBand))?;
    let shares = read_lp_position(&ctx.accounts.lp_position)?.shares;
    let rung_key = ctx.accounts.rung.key();
    let market_key = ctx.accounts.market.key();
    let inv = &mut ctx.accounts.inventory;
    inv.rung = rung_key;
    inv.market = market_key;
    inv.asset = ctx.accounts.rung.asset;
    inv.direction = ctx.accounts.rung.direction;
    inv.seeded = amount;
    inv.seeded_at = now;
    inv.locked_cover = 0;
    inv.status = INV_SEEDED;
    inv.usdc_collected = 0;
    inv.reanchors = 0;
    inv.bump = ctx.bumps.inventory;
    // P1-L3: the per-rung cap counts only this share of the pool
    inv.lp_shares = shares;
    let v = &mut ctx.accounts.vault;
    v.total_seeded = v.total_seeded.saturating_add(amount);
    emit!(RungSeeded {
        rung: rung_key,
        market: market_key,
        amount,
        lp_shares_bits: shares,
        z_pool_bits: z_pool.to_bits(),
        z_anchor_bits: z_anchor.to_bits(),
    });
    Ok(())
}

#[derive(Accounts)]
pub struct Reanchor<'info> {
    pub keeper: Signer<'info>,
    #[account(seeds = [VAULT], bump = vault.bump, constraint = vault.params.keeper == keeper.key() @ VaultError::NotKeeper)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [VAULT_AUTHORITY], bump = vault.authority_bump)]
    pub vault_authority: SystemAccount<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, seeds::program = airbag_rungs::ID)]
    pub config: Box<Account<'info, RungsConfig>>,
    #[account(
        constraint = tables.version == config.active_tables_version && tables.status == TABLES_ACTIVE @ VaultError::TablesNotActive
    )]
    pub tables: Box<Account<'info, Tables>>,
    #[account(constraint = vol.asset == rung.asset @ VaultError::AssetNotEnabled)]
    pub vol: Box<Account<'info, VolState>>,
    pub rung: Box<Account<'info, Rung>>,
    #[account(mut, seeds = [INVENTORY, rung.key().as_ref()], bump = inventory.bump, has_one = rung)]
    pub inventory: Box<Account<'info, RungInventory>>,
    /// CHECK: Pyth PriceUpdateV2 (re-validated).
    pub price_update: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the receiver that owns `price_update`.
    pub receiver_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of that receiver's Wormhole receiver (pin check, R1).
    pub wormhole_program_data: UncheckedAccount<'info>,
    /// CHECK: the rung's market.
    #[account(mut, address = rung.market)]
    pub market: UncheckedAccount<'info>,
    #[account(address = vault.usdc_mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(mut, address = rung.yes_mint)]
    pub yes_mint: Box<Account<'info, Mint>>,
    #[account(mut, address = rung.no_mint)]
    pub no_mint: Box<Account<'info, Mint>>,
    /// CHECK: the market's collateral vault.
    #[account(mut, address = rung.pm_vault)]
    pub pm_vault: UncheckedAccount<'info>,
    #[account(mut, address = vault.reserve)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    #[account(mut, associated_token::mint = yes_mint, associated_token::authority = vault_authority)]
    pub vault_yes: Box<Account<'info, TokenAccount>>,
    #[account(mut, associated_token::mint = no_mint, associated_token::authority = vault_authority)]
    pub vault_no: Box<Account<'info, TokenAccount>>,
    /// CHECK: the pm-AMM DAO fee account (validated by the pm-AMM: owner 4qXy…, USDC mint).
    #[account(mut)]
    pub dao_usdc: UncheckedAccount<'info>,
    /// CHECK: creator-fee account, ATA(MarketAuthority, USDC) (validated by the pm-AMM:
    /// owner == market.authority; required even for fee-free directions).
    #[account(mut)]
    pub creator_usdc: UncheckedAccount<'info>,
    pub pm_amm_program: Program<'info, PmAmm>,
    /// CHECK: pm-AMM ProgramData (slot guard).
    pub pm_amm_program_data: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_reanchor(ctx: Context<Reanchor>, direction: u8, amount_in: u64, min_output: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    let cfg = &a.config;
    require!(!cfg.reanchor_paused, VaultError::ReanchorPaused);
    // The anchor comes from a print: never re-anchor on a suspect oracle (L7).
    require!(!cfg.outage_active(), VaultError::OracleOutage);
    check_pm_amm_pin(&a.pm_amm_program_data, cfg.params.pm_amm_slot)?;
    require!(a.rung.status == RUNG_LIVE && a.inventory.status == INV_SEEDED, VaultError::RungNotLive);
    require!(now.saturating_add(cfg.params.policy.final_lock_s) < a.rung.end_ts, VaultError::TooLate);
    let dir = match direction {
        DIR_YES_TO_NO => SwapDirection::YesToNo,
        DIR_NO_TO_YES => SwapDirection::NoToYes,
        _ => return err!(VaultError::InvalidDirection),
    };
    let z_anchor = anchor_z(a, now)?;
    let z_before = pricing::pool_z(&read_market(&a.market)?)?;
    let reserve_before = a.reserve.amount;

    let bump = [a.vault.authority_bump];
    let seeds: &[&[u8]] = &[VAULT_AUTHORITY, &bump];
    pm_amm_cpi::cpi::swap(
        CpiContext::new_with_signer(
            pm_amm_cpi::ID,
            pm_amm_cpi::cpi::accounts::Swap {
                signer: a.vault_authority.to_account_info(),
                market: a.market.to_account_info(),
                collateral_mint: a.collateral_mint.to_account_info(),
                yes_mint: a.yes_mint.to_account_info(),
                no_mint: a.no_mint.to_account_info(),
                vault: a.pm_vault.to_account_info(),
                user_collateral: a.reserve.to_account_info(),
                user_yes: a.vault_yes.to_account_info(),
                user_no: a.vault_no.to_account_info(),
                dao_usdc: a.dao_usdc.to_account_info(),
                creator_usdc: Some(a.creator_usdc.to_account_info()),
                token_program: a.token_program.to_account_info(),
            },
            &[seeds],
        ),
        dir,
        amount_in,
        min_output,
    )?;
    // R6: a YES↔NO swap is fee-free and moves no USDC; the reserve is only
    // passed because the pm-AMM requires a `user_collateral` account.
    ctx.accounts.reserve.reload()?;
    check_reserve_move(reserve_before, ctx.accounts.reserve.amount, ReserveMove::Unchanged)?;
    let z_after = pricing::pool_z(&read_market(&ctx.accounts.market)?)?;
    let max_dz = pricing::e4_to_fixed(ctx.accounts.tables.params.max_dz_e4 as u64)?;
    pricing::check_reanchor(z_before, z_after, z_anchor, max_dz)?;
    let rung_key = ctx.accounts.rung.key();
    let inv = &mut ctx.accounts.inventory;
    inv.reanchors = inv.reanchors.saturating_add(1);
    emit!(Reanchored {
        rung: rung_key,
        direction,
        amount_in,
        z_before_bits: z_before.to_bits(),
        z_after_bits: z_after.to_bits(),
        z_anchor_bits: z_anchor.to_bits(),
    });
    Ok(())
}

/// Gaussian score of the anchor D* = Φ(ln(B/S)/v + v/2) (down rung; mirrored
/// for up rungs) from a fresh Full print, the EWMA σ and the table smile.
fn anchor_z(a: &Reanchor, now: i64) -> Result<airbag_math::I80F48> {
    oracle_anchor_z(
        &a.config,
        &a.tables,
        &a.vol,
        &a.rung,
        &a.price_update.to_account_info(),
        &a.receiver_program_data.to_account_info(),
        &a.wormhole_program_data.to_account_info(),
        now,
        false,
    )
}

/// The oracle anchor's Gaussian score `Φ⁻¹(D*)` for a rung, with the buy
/// gate's inputs: a fresh Full print (<= `buy_max_staleness_s` (capped at 8 s) back, <= 2 s ahead, conf
/// <= `buy_max_conf_bps`, pinned receiver + Wormhole receiver), a fresh EWMA and the
/// active tables' anchor smile at the print's own k (docs/TABLES.md V2.12). Used by
/// `reanchor` and `seed_rung` (P1-M2). With `refuse_up_regime` (the seed) an up rung in
/// the buy gate's refused regime (V2.15) is not seeded; a re-anchor still runs there, so
/// a live pool keeps tracking the oracle.
#[allow(clippy::too_many_arguments)]
pub(crate) fn oracle_anchor_z(
    cfg: &RungsConfig,
    tables: &Tables,
    vol: &VolState,
    rung: &Rung,
    price_update: &AccountInfo,
    receiver_program_data: &AccountInfo,
    wormhole_program_data: &AccountInfo,
    now: i64,
    refuse_up_regime: bool,
) -> Result<airbag_math::I80F48> {
    let p = cfg.params.policy;
    // new business needs the asset enabled; the anchor uses the rung's own
    // frozen feed (P1-L1), set by `create_rung` before `seed_rung` runs
    cfg.asset(rung.asset).ok_or(VaultError::AssetNotEnabled)?;
    let feed = rung.terms.pyth_feed_id;
    airbag_rungs::logic::check_print_pins(&cfg.params, price_update, receiver_program_data, wormhole_program_data)?;
    let receivers = cfg.receivers();
    let u = with_view(price_update, |v| {
        let skew = airbag_rungs::logic::buy_future_skew_s(&p);
        // V2.19 S5: the staleness cap holds here too, whatever config is queued
        let stale = airbag_rungs::logic::buy_max_staleness_s(&p);
        check_fresh_print(v, &receivers, &feed, now, stale, skew, p.buy_max_conf_bps)
    })?;
    let m = u.price_message;
    let tau = rung.end_ts - now;
    // the buy gate's format-v2 keys and anchor (docs/TABLES.md V2.4, V2.12), so the
    // anchor here and the gate's pool band price from the same smile
    require!(vol.fresh(now, p.vol_max_staleness_s), VaultError::VolStale);
    let spot = pricing::price_to_fixed(m.price, m.exponent)?;
    let barrier = pricing::barrier_to_fixed(rung.barrier_e8)?;
    let t = &tables.params;
    let (parts, keys, sigma_hat) = pricing::table_keys(spot, barrier, vol.var_bits, tau, t.k_margin_lp_bps)?;
    let class = airbag_rungs::logic::rung_class(rung.end_ts, rung.created_at);
    let dir = BarrierDirection::from_u8(rung.direction).ok_or(VaultError::InvalidDirection)?;
    if refuse_up_regime {
        // the buy gate's refusal: the larger premium smile of the frozen class's entry and, for a
        // Monday-00:00 rung of class OTHER in its last 8 d, the to-Monday entry (V2.19 S1)
        let ((_, s_f), alt) =
            airbag_rungs::logic::premium_entries(t, rung.asset, class, rung.direction, rung.end_ts, tau, keys.k_lo_e4, keys.k_hi_e4)
                .ok_or(VaultError::AssetNotEnabled)?;
        let s_max = alt.map_or(s_f, |(_, s_a)| s_a.max(s_f));
        require!(!pricing::up_smile_refused(dir, &parts, sigma_hat, s_max, keys.k_lo_e4)?, VaultError::SmileNotMonotone);
    }
    let s_anchor = airbag_rungs::logic::anchor_smile(t, rung.asset, class, rung.direction, tau, keys.k_e4)
        .ok_or(VaultError::AssetNotEnabled)?;
    let d = pricing::dstar_parts(dir, &parts, pricing::sigma_eff(vol.var_bits, s_anchor)?)?;
    Ok(pricing::anchor_z(d)?)
}

#[derive(Accounts)]
pub struct LpExit<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [VAULT_AUTHORITY], bump = vault.authority_bump)]
    pub vault_authority: SystemAccount<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, seeds::program = airbag_rungs::ID)]
    pub config: Box<Account<'info, RungsConfig>>,
    pub rung: Box<Account<'info, Rung>>,
    #[account(mut, seeds = [INVENTORY, rung.key().as_ref()], bump = inventory.bump, has_one = rung)]
    pub inventory: Box<Account<'info, RungInventory>>,
    /// CHECK: the rung's market.
    #[account(mut, address = rung.market)]
    pub market: UncheckedAccount<'info>,
    #[account(address = vault.usdc_mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(mut, address = rung.yes_mint)]
    pub yes_mint: Box<Account<'info, Mint>>,
    #[account(mut, address = rung.no_mint)]
    pub no_mint: Box<Account<'info, Mint>>,
    /// CHECK: pm-AMM LpPosition PDA of the vault authority (checked in the handler).
    #[account(mut)]
    pub lp_position: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = payer, associated_token::mint = yes_mint, associated_token::authority = vault_authority)]
    pub vault_yes: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = payer, associated_token::mint = no_mint, associated_token::authority = vault_authority)]
    pub vault_no: Box<Account<'info, TokenAccount>>,
    pub pm_amm_program: Program<'info, PmAmm>,
    /// CHECK: pm-AMM ProgramData (slot guard).
    pub pm_amm_program_data: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

/// Keeper: pull residuals and excess into inventory (re-anchoring stock).
pub fn handle_claim_residuals(ctx: Context<LpExit>) -> Result<()> {
    require_keys_eq!(ctx.accounts.payer.key(), ctx.accounts.vault.params.keeper, VaultError::NotKeeper);
    require!(ctx.accounts.inventory.status == INV_SEEDED, VaultError::AlreadyLocked);
    lp_exit(ctx, false)
}

/// Anyone, from `T − final_lock_s`: take the vault's liquidity out of the pool.
pub fn handle_final_lock(ctx: Context<LpExit>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let lock_at = ctx.accounts.rung.end_ts.saturating_sub(ctx.accounts.config.params.policy.final_lock_s);
    require!(now >= lock_at, VaultError::FinalLockNotReached);
    require!(ctx.accounts.inventory.status == INV_SEEDED, VaultError::AlreadyLocked);
    lp_exit(ctx, true)
}

fn lp_exit(ctx: Context<LpExit>, final_lock: bool) -> Result<()> {
    let a = &ctx.accounts;
    check_pm_amm_pin(&a.pm_amm_program_data, a.config.params.pm_amm_slot)?;
    let (lp, _) = pm_amm_cpi::pda::lp_position(&a.market.key(), &a.vault_authority.key());
    require_keys_eq!(a.lp_position.key(), lp, VaultError::MarketMismatch);
    let m = read_market(&a.market)?;
    let (yes0, no0) = (a.vault_yes.amount, a.vault_no.amount);
    let bump = [a.vault.authority_bump];
    let seeds: &[&[u8]] = &[VAULT_AUTHORITY, &bump];
    if final_lock && !m.resolved {
        let shares = read_lp_position(&a.lp_position)?.shares;
        pm_amm_cpi::cpi::withdraw_liquidity(
            CpiContext::new_with_signer(
                pm_amm_cpi::ID,
                pm_amm_cpi::cpi::accounts::WithdrawLiquidity {
                    signer: a.vault_authority.to_account_info(),
                    market: a.market.to_account_info(),
                    collateral_mint: a.collateral_mint.to_account_info(),
                    yes_mint: a.yes_mint.to_account_info(),
                    no_mint: a.no_mint.to_account_info(),
                    lp_position: a.lp_position.to_account_info(),
                    user_yes: a.vault_yes.to_account_info(),
                    user_no: a.vault_no.to_account_info(),
                    token_program: a.token_program.to_account_info(),
                },
                &[seeds],
            ),
            shares,
        )?;
    } else {
        pm_amm_cpi::cpi::claim_lp_residuals(CpiContext::new_with_signer(
            pm_amm_cpi::ID,
            pm_amm_cpi::cpi::accounts::ClaimLpResiduals {
                signer: a.vault_authority.to_account_info(),
                market: a.market.to_account_info(),
                yes_mint: a.yes_mint.to_account_info(),
                no_mint: a.no_mint.to_account_info(),
                lp_position: a.lp_position.to_account_info(),
                user_yes: a.vault_yes.to_account_info(),
                user_no: a.vault_no.to_account_info(),
                token_program: a.token_program.to_account_info(),
            },
            &[seeds],
        ))?;
    }
    ctx.accounts.vault_yes.reload()?;
    ctx.accounts.vault_no.reload()?;
    let yes_delta = ctx.accounts.vault_yes.amount.saturating_sub(yes0);
    let no_delta = ctx.accounts.vault_no.amount.saturating_sub(no0);
    if final_lock {
        ctx.accounts.inventory.status = INV_LOCKED;
    }
    emit!(ResidualsClaimed { rung: ctx.accounts.rung.key(), yes_delta, no_delta, final_lock });
    Ok(())
}

#[derive(Accounts)]
pub struct Collect<'info> {
    /// Pays for re-creating the vault's YES/NO ATAs when `claim_winnings`
    /// closed them (review O11); anyone.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [VAULT_AUTHORITY], bump = vault.authority_bump)]
    pub vault_authority: SystemAccount<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, seeds::program = airbag_rungs::ID)]
    pub config: Box<Account<'info, RungsConfig>>,
    pub rung: Box<Account<'info, Rung>>,
    #[account(mut, seeds = [INVENTORY, rung.key().as_ref()], bump = inventory.bump, has_one = rung)]
    pub inventory: Box<Account<'info, RungInventory>>,
    /// CHECK: the rung's market.
    #[account(address = rung.market)]
    pub market: UncheckedAccount<'info>,
    #[account(address = vault.usdc_mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(mut, address = rung.yes_mint)]
    pub yes_mint: Box<Account<'info, Mint>>,
    #[account(mut, address = rung.no_mint)]
    pub no_mint: Box<Account<'info, Mint>>,
    /// CHECK: the market's collateral vault.
    #[account(mut, address = rung.pm_vault)]
    pub pm_vault: UncheckedAccount<'info>,
    /// `init_if_needed` (review O11): `claim_winnings` closes both ATAs
    /// (INTERFACE.md §3), and later payouts or expiries recreate only YES, so a
    /// second `collect` used to need someone to create the NO ATA first.
    #[account(init_if_needed, payer = payer, associated_token::mint = yes_mint, associated_token::authority = vault_authority)]
    pub vault_yes: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = payer, associated_token::mint = no_mint, associated_token::authority = vault_authority)]
    pub vault_no: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = vault.reserve)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    pub pm_amm_program: Program<'info, PmAmm>,
    /// CHECK: pm-AMM ProgramData (slot guard).
    pub pm_amm_program_data: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

/// Anyone: convert inventory to USDC in the reserve. Before resolution only
/// after the final lock (R3: earlier, the YES and NO are re-anchoring stock).
/// After resolution,
/// `claim_winnings` burns all YES and NO and closes both accounts (they are
/// recreated idempotently by later payouts/expiries, and `collect` can run again).
pub fn handle_collect(ctx: Context<Collect>) -> Result<()> {
    let a = &ctx.accounts;
    check_pm_amm_pin(&a.pm_amm_program_data, a.config.params.pm_amm_slot)?;
    let m = read_market(&a.market)?;
    let path = logic::collect_path(m.resolved, a.inventory.status).ok_or(VaultError::FinalLockNotReached)?;
    let before = a.reserve.amount;
    let bump = [a.vault.authority_bump];
    let seeds: &[&[u8]] = &[VAULT_AUTHORITY, &bump];
    if path == logic::CollectPath::ClaimWinnings {
        require!(a.vault_yes.amount > 0 || a.vault_no.amount > 0, VaultError::NothingToCollect);
        pm_amm_cpi::cpi::claim_winnings(
            CpiContext::new_with_signer(
                pm_amm_cpi::ID,
                pm_amm_cpi::cpi::accounts::ClaimWinnings {
                    signer: a.vault_authority.to_account_info(),
                    market: a.market.to_account_info(),
                    collateral_mint: a.collateral_mint.to_account_info(),
                    yes_mint: a.yes_mint.to_account_info(),
                    no_mint: a.no_mint.to_account_info(),
                    vault: a.pm_vault.to_account_info(),
                    user_yes: a.vault_yes.to_account_info(),
                    user_no: a.vault_no.to_account_info(),
                    user_collateral: a.reserve.to_account_info(),
                    token_program: a.token_program.to_account_info(),
                },
                &[seeds],
            ),
            0, // ignored by the program: it burns everything (INTERFACE.md §3)
        )?;
    } else {
        let pairs = a.vault_yes.amount.min(a.vault_no.amount);
        require!(pairs > 0, VaultError::NothingToCollect);
        pm_amm_cpi::cpi::redeem_pair(
            CpiContext::new_with_signer(
                pm_amm_cpi::ID,
                pm_amm_cpi::cpi::accounts::RedeemPair {
                    signer: a.vault_authority.to_account_info(),
                    market: a.market.to_account_info(),
                    collateral_mint: a.collateral_mint.to_account_info(),
                    yes_mint: a.yes_mint.to_account_info(),
                    no_mint: a.no_mint.to_account_info(),
                    vault: a.pm_vault.to_account_info(),
                    user_yes: a.vault_yes.to_account_info(),
                    user_no: a.vault_no.to_account_info(),
                    user_collateral: a.reserve.to_account_info(),
                    token_program: a.token_program.to_account_info(),
                },
                &[seeds],
            ),
            pairs,
        )?;
    }
    ctx.accounts.reserve.reload()?;
    // R6: collecting only ever adds to the reserve.
    check_reserve_move(before, ctx.accounts.reserve.amount, ReserveMove::InOnly)?;
    let usdc = ctx.accounts.reserve.amount - before;
    let v = &mut ctx.accounts.vault;
    v.total_collected = v.total_collected.saturating_add(usdc);
    let inv = &mut ctx.accounts.inventory;
    inv.usdc_collected = inv.usdc_collected.saturating_add(usdc);
    emit!(Collected { rung: ctx.accounts.rung.key(), usdc, resolved: m.resolved });
    Ok(())
}
