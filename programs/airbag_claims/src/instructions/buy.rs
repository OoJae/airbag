//! `buy_claim`: a user-signed pm-AMM `UsdcToYes` swap through this program,
//! 2X YES moved into the rung escrow, the loading paid into the reserve, and
//! the cover locked in the vault, all in one instruction.
//!
//! Order (each step is its own function so SBF stack frames stay small):
//! 1. gates: sales not paused, pm-AMM pin, rung live, time left, event lock,
//!    fresh Full print, D* inside the 1–35 % band, pool inside the z-band of
//!    the anchor (stale-pool guard);
//! 2. attached cover (feature `phoenix`): Hawkeye read BEFORE the swap (the
//!    swap would overwrite return data);
//! 3. swap with `min_output = 2X`, output measured from the buyer's YES delta
//!    (the pm-AMM returns no data, INTERFACE.md §9);
//! 4. premium `π = X·[2·max(p̄, D*)·m·(1+λ) + 2p̄·f + e] + g` with
//!    `p̄ = ⌈swap_in / 2X⌉` (the curve input per ESCROWED token; any YES above 2X
//!    stays with the buyer, who pays the loading on it), the gate's D* as the
//!    loading's floor (F7: a fee-free self-sandwich cannot shrink it), `f = 1/49`
//!    and the timelocked tables; exactly `airbag_math::claim_quote_floored` with
//!    the same D*. The buy is refused if `π < amount_in`; slippage check;
//! 5. loading → reserve, 2X YES → escrow (both signed by the buyer);
//! 6. `airbag_vault::lock_reserve` (caps, I1) signed by the claims PDA;
//! 7. books (I2) and the claim account.
//!
//! TODO(sbf): measure the wrapper-CPI swap overhead (research's 611–625K CU is
//! unverified; the swap alone is 188–192K, +321–563K with a pending accrual)
//! and check the SBF stack with 30 accounts (the large ones are boxed).

use crate::constants::*;
use crate::errors::ClaimsError;
use crate::events::ClaimBought;
use crate::logic::{self, BuyArgs};
use crate::state::*;
use airbag_guard::claim::{escrow_tokens, ClaimMode, ClaimStatus};
use airbag_guard::onchain::{check_pm_amm_pin, read_market, with_view};
use airbag_guard::pricing;
use airbag_guard::pyth::check_fresh_print;
use airbag_guard::BarrierDirection;
use airbag_rungs::state::{Config as RungsConfig, Rung, Tables, VolState, RUNG_LIVE, TABLES_ACTIVE};
use airbag_vault::program::AirbagVault;
use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use pm_amm_cpi::{PmAmm, SwapDirection};

#[derive(Accounts)]
#[instruction(args: BuyArgs)]
pub struct BuyClaim<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, seeds::program = airbag_rungs::ID)]
    pub config: Box<Account<'info, RungsConfig>>,
    #[account(
        constraint = tables.version == config.active_tables_version && tables.status == TABLES_ACTIVE @ ClaimsError::TablesNotActive
    )]
    pub tables: Box<Account<'info, Tables>>,
    #[account(constraint = vol.asset == rung.asset @ ClaimsError::AssetNotEnabled)]
    pub vol: Box<Account<'info, VolState>>,
    pub rung: Box<Account<'info, Rung>>,
    #[account(mut, seeds = [ESCROW, rung.key().as_ref()], bump = escrow.bump, has_one = rung)]
    pub escrow: Box<Account<'info, RungEscrow>>,
    #[account(
        init,
        payer = buyer,
        space = 8 + Claim::INIT_SPACE,
        seeds = [CLAIM, rung.key().as_ref(), buyer.key().as_ref(), &args.nonce.to_le_bytes()],
        bump
    )]
    pub claim: Box<Account<'info, Claim>>,
    /// CHECK: Pyth PriceUpdateV2 (re-validated: owner allowlist, Full, feed, freshness, conf).
    pub price_update: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the receiver that owns `price_update` (pin check).
    pub receiver_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of that receiver's Wormhole receiver (pin check, R1).
    pub wormhole_program_data: UncheckedAccount<'info>,
    /// CHECK: the rung's pm-AMM market.
    #[account(mut, address = rung.market)]
    pub market: UncheckedAccount<'info>,
    #[account(address = config.usdc_mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(mut, address = rung.yes_mint)]
    pub yes_mint: Box<Account<'info, Mint>>,
    #[account(mut, address = rung.no_mint)]
    pub no_mint: Box<Account<'info, Mint>>,
    /// CHECK: the market's collateral vault.
    #[account(mut, address = rung.pm_vault)]
    pub pm_vault: UncheckedAccount<'info>,
    #[account(mut, token::mint = config.usdc_mint, token::authority = buyer)]
    pub buyer_usdc: Box<Account<'info, TokenAccount>>,
    /// The swap needs the buyer's YES and NO accounts in every direction.
    #[account(init_if_needed, payer = buyer, associated_token::mint = yes_mint, associated_token::authority = buyer)]
    pub buyer_yes: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = buyer, associated_token::mint = no_mint, associated_token::authority = buyer)]
    pub buyer_no: Box<Account<'info, TokenAccount>>,
    /// CHECK: DAO USDC account (validated by the pm-AMM: owner 4qXy…, USDC mint).
    #[account(mut)]
    pub dao_usdc: UncheckedAccount<'info>,
    /// CHECK: creator-fee account ATA(MarketAuthority, USDC) (validated by the pm-AMM).
    #[account(mut)]
    pub creator_usdc: UncheckedAccount<'info>,
    #[account(mut, address = escrow.yes_account)]
    pub escrow_yes: Box<Account<'info, TokenAccount>>,
    /// CHECK: airbag_vault `Vault` (validated by the vault on CPI).
    #[account(mut)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: the vault reserve (the vault checks `address = vault.reserve`; a wrong
    /// account makes the lock CPI and therefore the whole buy fail).
    #[account(mut)]
    pub reserve: UncheckedAccount<'info>,
    /// CHECK: the rung's `RungInventory` (validated by the vault).
    #[account(mut)]
    pub inventory: UncheckedAccount<'info>,
    /// CHECK: this program's signer PDA for vault CPIs.
    #[account(seeds = [CLAIMS_AUTHORITY], bump)]
    pub claims_authority: UncheckedAccount<'info>,
    pub vault_program: Program<'info, AirbagVault>,
    pub pm_amm_program: Program<'info, PmAmm>,
    /// CHECK: pm-AMM ProgramData (slot guard).
    pub pm_amm_program_data: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

struct Gate {
    /// The gate's premium D* (I80F48, the bracket's largest smile; V2.20 with two entries
    /// `⌈max m·D* / M⌉`): the floor of the premium's loading (F7).
    dstar: airbag_math::I80F48,
    dstar_bps: u64,
    path_mult_e4: u16,
    event_bps: u16,
}

pub fn handle_buy_claim<'info>(ctx: Context<'info, BuyClaim<'info>>, args: BuyArgs) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let gate = gates(ctx.accounts, &args, now)?;
    let (trader, subaccount, liq_e8) = attached(&ctx, &args)?;
    let tokens = escrow_tokens(args.cover)?;
    let tokens_out = swap(ctx.accounts, args.amount_in, tokens)?;
    let t = &ctx.accounts.tables.params;
    let params = pricing::premium_params(gate.path_mult_e4, t.margin_bps, gate.event_bps, t.gas_usdc)?;
    // F7: the loading is priced on max(p̄, D*), never on the buyer's own fill alone
    let cost = pricing::buy_cost(args.cover, args.amount_in, tokens_out, gate.dstar, &params)?;
    require!(cost.total <= args.max_premium, ClaimsError::PremiumAboveMax);
    move_funds(ctx.accounts, cost.loading, tokens)?;
    lock(ctx.accounts, ctx.bumps.claims_authority, args.cover, cost.loading)?;

    // books (I2)
    let e = &mut ctx.accounts.escrow;
    let mut book = e.book();
    let opened = book.open(args.cover)?;
    require!(opened == tokens, ClaimsError::MathOverflow);
    e.set_book(book);
    e.total_claims = e.total_claims.saturating_add(1);
    ctx.accounts.escrow_yes.reload()?;
    ctx.accounts.escrow.book().check_balance(ctx.accounts.escrow_yes.amount)?;

    let claim_key = ctx.accounts.claim.key();
    let owner = ctx.accounts.buyer.key();
    let rung_key = ctx.accounts.rung.key();
    let c = &mut ctx.accounts.claim;
    c.owner = owner;
    c.rung = rung_key;
    c.nonce = args.nonce;
    c.cover = args.cover;
    c.t0 = now;
    c.escrowed = tokens;
    c.amount_in = args.amount_in;
    c.fee_in = cost.fee_in;
    c.tokens_out = tokens_out;
    c.p_bar_bits = cost.p_bar.to_bits();
    c.premium = cost.total;
    c.loading = cost.loading;
    c.dstar_bps = gate.dstar_bps;
    c.path_mult_e4 = gate.path_mult_e4;
    c.mode = args.mode;
    c.phoenix_trader = trader;
    c.phoenix_subaccount = subaccount;
    c.liq_price_e8 = liq_e8;
    c.status = ClaimStatus::Open as u8;
    c.terminal_at = 0;
    c.bump = ctx.bumps.claim;
    emit!(ClaimBought {
        claim: claim_key,
        owner,
        rung: rung_key,
        cover: args.cover,
        t0: now,
        amount_in: args.amount_in,
        fee_in: cost.fee_in,
        tokens_out,
        p_bar_bits: c.p_bar_bits,
        premium: cost.total,
        loading: cost.loading,
        dstar_bps: gate.dstar_bps,
        path_mult_e4: gate.path_mult_e4,
        mode: args.mode,
    });
    Ok(())
}

fn gates(a: &BuyClaim, args: &BuyArgs, now: i64) -> Result<Gate> {
    let cfg = &a.config;
    let p = cfg.params.policy;
    require!(!cfg.sales_paused, ClaimsError::SalesPaused);
    // No sales on a suspect oracle: the gate reads a print, and a claim sold now
    // could not be proven until the outage ends (review L7).
    require!(!cfg.outage_active(), ClaimsError::OracleOutage);
    check_pm_amm_pin(&a.pm_amm_program_data, cfg.params.pm_amm_slot)?;
    require!(a.rung.status == RUNG_LIVE, ClaimsError::RungNotLive);
    require!(args.cover >= MIN_COVER, ClaimsError::CoverTooSmall);
    // The 1 % creator fee must land where forward_creator_fees can sweep it (L1).
    require_keys_eq!(
        a.creator_usdc.key(),
        logic::creator_fee_account(cfg.authority_bump, &cfg.usdc_mint)?,
        ClaimsError::CreatorFeeAccountMismatch
    );
    let mode = ClaimMode::from_u8(args.mode).ok_or(ClaimsError::InvalidMode)?;
    #[cfg(feature = "phoenix")] require!(mode != ClaimMode::CatchDeposit || args.attached, ClaimsError::FeatureDisabled); #[cfg(not(feature = "phoenix"))]
    require!(mode != ClaimMode::CatchDeposit, ClaimsError::FeatureDisabled);
    let t = &a.tables.params;
    let event_locked = airbag_rungs::logic::event_lock_active(t, a.rung.asset, now, p.event_lock_s);
    logic::check_sale_window(now, a.rung.end_ts, p.min_time_to_expiry_s, p.final_lock_s, event_locked)?;

    // new business needs the asset enabled; the gate prices on the rung's own
    // frozen feed, the one its claims will be proven with (P1-L1)
    cfg.asset(a.rung.asset).ok_or(ClaimsError::AssetNotEnabled)?;
    let feed = a.rung.terms.pyth_feed_id;
    airbag_rungs::logic::check_print_pins(&cfg.params, &a.price_update, &a.receiver_program_data, &a.wormhole_program_data)?;
    let receivers = cfg.receivers();
    let u = with_view(&a.price_update, |v| {
        // V2.13: the print window is capped at 8 s back and 2 s ahead of the chain clock
        let skew = airbag_rungs::logic::buy_future_skew_s(&p);
        // V2.19 S5: the staleness cap holds at the gate too, whatever config is queued
        let stale = airbag_rungs::logic::buy_max_staleness_s(&p);
        check_fresh_print(v, &receivers, &feed, now, stale, skew, p.buy_max_conf_bps)
    })?;
    let m = u.price_message;
    let tau = a.rung.end_ts - now;
    // format-v2 table keys (docs/TABLES.md V2.4): k = |ln(S/B)| / (σ̂·√(τ/year)), with
    // the print moved ±k_margin_lp_bps; ln(S/B) and √(τ/year) are shared with D*
    require!(a.vol.fresh(now, p.vol_max_staleness_s), ClaimsError::VolStale);
    let spot = pricing::price_to_fixed(m.price, m.exponent)?;
    let barrier = pricing::barrier_to_fixed(a.rung.barrier_e8)?;
    let (parts, keys, sigma_hat) = pricing::table_keys(spot, barrier, a.vol.var_bits, tau, t.k_margin_lp_bps)?;
    // V2.16: the class from the frozen end and creation times
    let class = airbag_rungs::logic::rung_class(a.rung.end_ts, a.rung.created_at);
    // the premium entry: the bracket's largest m and s (V2.5) at the frozen class and, for a
    // Monday-00:00 rung of class OTHER in its last 8 d, at the to-Monday class too (V2.19 S1);
    // with both, the premium is the dearer of the two entries' own (V2.20: M = the larger m,
    // floor ⌈max m·D* / M⌉)
    let (frozen, alt) =
        airbag_rungs::logic::premium_entries(t, a.rung.asset, class, a.rung.direction, a.rung.end_ts, tau, keys.k_lo_e4, keys.k_hi_e4)
            .ok_or(ClaimsError::AssetNotEnabled)?;
    let dir = BarrierDirection::from_u8(a.rung.direction).ok_or(ClaimsError::InvalidMode)?;
    let e = pricing::premium_entry(dir, &parts, a.vol.var_bits, sigma_hat, keys.k_lo_e4, frozen, alt)?;
    // V2.15: fail closed near where a larger smile lowers an up rung's D* (v̂·s² > 2k):
    // refuse at v̂·s_max² ≥ k_lo, a safety factor of 2 (the larger s of the entries, S1)
    require!(!e.refused, ClaimsError::SmileNotMonotone);
    // the sales band on every entry considered (S1)
    pricing::check_sales_band_entry(&e, p.min_dstar_bps, p.max_dstar_bps)?;
    let (dstar, path_mult_e4) = (e.dstar, e.path_mult_e4);

    // stale-pool guard: the pool must sit within max_dz (z units) of the anchor, whose
    // smile is the continuous anchor grid at the print's own k (V2.12)
    let s_anchor = airbag_rungs::logic::anchor_smile(t, a.rung.asset, class, a.rung.direction, tau, keys.k_e4)
        .ok_or(ClaimsError::AssetNotEnabled)?;
    let dstar_anchor = pricing::dstar_parts(dir, &parts, pricing::sigma_eff(a.vol.var_bits, s_anchor)?)?;
    let pool_z = pricing::pool_z(&read_market(&a.market)?)?;
    let max_dz = pricing::e4_to_fixed(t.max_dz_e4 as u64)?;
    pricing::check_pool_band(pool_z, pricing::anchor_z(dstar_anchor)?, max_dz)?;

    Ok(Gate {
        dstar,
        dstar_bps: pricing::to_bps(dstar),
        path_mult_e4,
        event_bps: airbag_rungs::logic::event_addon_bps(t, a.rung.asset, now, a.rung.end_ts),
    })
}

/// Attached cover: bind the buyer's Phoenix account and check the barrier sits
/// between its liquidation price and the mark, through Hawkeye, before the swap.
/// Remaining accounts: `[hawkeye, hawkeye_program_data, phoenix, global_config,
/// gti.., atb.., perp_asset_map, trader]`.
fn attached<'info>(ctx: &Context<'info, BuyClaim<'info>>, args: &BuyArgs) -> Result<(Pubkey, u8, i64)> {
    if !args.attached {
        return Ok((Pubkey::default(), 0, 0));
    }
    #[cfg(feature = "phoenix")]
    {
        use airbag_guard::phoenix;
        let rem = ctx.remaining_accounts;
        require!(rem.len() >= 7, ClaimsError::MissingAccount);
        let a = &ctx.accounts;
        let cfg = &a.config;
        let asset = *cfg.asset(a.rung.asset).ok_or(ClaimsError::AssetNotEnabled)?;
        airbag_guard::onchain::check_pin(&rem[1], &airbag_rungs::logic::to_pin(cfg.params.pins[airbag_rungs::state::PIN_HAWKEYE]))?;
        let trader = &rem[rem.len() - 1];
        let binding = {
            let data = trader.try_borrow_data()?;
            phoenix::bind_trader(&trader.owner.to_bytes(), &data, &a.buyer.key().to_bytes())?
        };
        let view = phoenix::cpi::view_liquidation_price(&rem[0], &rem[2..], asset.phoenix_asset_id)?;
        let dir = BarrierDirection::from_u8(a.rung.direction).ok_or(ClaimsError::InvalidMode)?;
        phoenix::check_attached(&view, dir, a.rung.barrier_e8, asset.phoenix_tick_e8)?;
        phoenix::cpi::cap_by_exposure(&rem[0], &rem[2..], asset.phoenix_asset_id, &view, args.cover)?;
        let liq = phoenix::ticks_to_e8(view.liquidation_price_ticks, asset.phoenix_tick_e8)?;
        Ok((trader.key(), binding.subaccount_index, liq))
    }
    #[cfg(not(feature = "phoenix"))]
    {
        let _ = ctx;
        err!(ClaimsError::FeatureDisabled)
    }
}

/// The user-signed CPI swap. Returns the YES it minted.
fn swap(a: &BuyClaim, amount_in: u64, min_output: u64) -> Result<u64> {
    let before = a.buyer_yes.amount;
    pm_amm_cpi::cpi::swap(
        CpiContext::new(
            pm_amm_cpi::ID,
            pm_amm_cpi::cpi::accounts::Swap {
                signer: a.buyer.to_account_info(),
                market: a.market.to_account_info(),
                collateral_mint: a.collateral_mint.to_account_info(),
                yes_mint: a.yes_mint.to_account_info(),
                no_mint: a.no_mint.to_account_info(),
                vault: a.pm_vault.to_account_info(),
                user_collateral: a.buyer_usdc.to_account_info(),
                user_yes: a.buyer_yes.to_account_info(),
                user_no: a.buyer_no.to_account_info(),
                dao_usdc: a.dao_usdc.to_account_info(),
                creator_usdc: Some(a.creator_usdc.to_account_info()),
                token_program: a.token_program.to_account_info(),
            },
        ),
        SwapDirection::UsdcToYes,
        amount_in,
        min_output,
    )?;
    let after = token::accessor::amount(&a.buyer_yes.to_account_info())?;
    let out = after.checked_sub(before).ok_or(ClaimsError::MathOverflow)?;
    require!(out >= min_output, ClaimsError::SwapOutputShort);
    Ok(out)
}

/// Loading → reserve and exactly 2X YES → escrow, both authorized by the buyer.
fn move_funds(a: &BuyClaim, loading: u64, tokens: u64) -> Result<()> {
    if loading > 0 {
        token::transfer(
            CpiContext::new(
                token::ID,
                Transfer {
                    from: a.buyer_usdc.to_account_info(),
                    to: a.reserve.to_account_info(),
                    authority: a.buyer.to_account_info(),
                },
            ),
            loading,
        )?;
    }
    token::transfer(
        CpiContext::new(
            token::ID,
            Transfer {
                from: a.buyer_yes.to_account_info(),
                to: a.escrow_yes.to_account_info(),
                authority: a.buyer.to_account_info(),
            },
        ),
        tokens,
    )
}

fn lock(a: &BuyClaim, bump: u8, cover: u64, loading: u64) -> Result<()> {
    let b = [bump];
    let seeds: &[&[u8]] = &[CLAIMS_AUTHORITY, &b];
    airbag_vault::cpi::lock_reserve(
        CpiContext::new_with_signer(
            airbag_vault::ID,
            airbag_vault::cpi::accounts::LockReserve {
                claims_authority: a.claims_authority.to_account_info(),
                vault: a.vault.to_account_info(),
                reserve: a.reserve.to_account_info(),
                rung: a.rung.to_account_info(),
                inventory: a.inventory.to_account_info(),
                market: a.market.to_account_info(),
            },
            &[seeds],
        ),
        cover,
        loading,
    )
}

// The `phoenix` hooks above (line 217, the Catch-mode rule; line 304, the exposure cap)
// replace comment lines in place, so the deploy build keeps every line number (Anchor's
// error macros embed them; the deploy ELF must stay byte-identical, docs/SBF_BUILD.md).
