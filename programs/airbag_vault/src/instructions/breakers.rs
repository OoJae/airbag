//! `trip_breaker`: anyone may trip a breaker by proving its condition on-chain
//! (PLAN.md "Breakers"). A breaker stops NEW SALES only (`lock_reserve`);
//! payouts, expiries, sell-backs, settlement and collection keep working.
//!
//! | kind | proof | effect |
//! |---|---|---|
//! | 0 pm-AMM upgraded | pm-AMM ProgramData with a deploy slot != the pin | all sales halted until the multisig re-pins (every pm-AMM CPI is also refused by its own guard) |
//! | 1 return > 4σ | the crossing prints of two sampler-grid points exactly `breaker_grid_lag` apart (300 s by default), the later one fresh; `|ln(S2/S1)|/(σ√(Δt/yr)) > 4` with σ from VolState | asset halted for the cooldown |
//! | 2 conf > 0.25 % for 30 s | two Full prints >= 30 s apart (<= 360 s), the later one fresh, both with conf > 0.25 % | asset halted for the cooldown |
//! | 3 drawdown > 10 % NAV / 24 h | the vault's own window (payouts − loadings) | all sales halted for the cooldown |
//!
//! Pyth staleness (> 5 s) is not a breaker here: absence of data cannot be
//! proven on-chain, so every buy requires its own fresh print instead.

use crate::constants::*;
use crate::errors::VaultError;
use crate::events::BreakerTripped;
use crate::logic;
use crate::state::*;
use airbag_guard::onchain::{check_pin, read_print};
use airbag_guard::program_data::{self, ProgramPin};
use airbag_guard::pricing;
use airbag_guard::pyth;
use airbag_rungs::state::{Config as RungsConfig, VolState};
use anchor_lang::prelude::*;

#[derive(Accounts)]
pub struct TripBreaker<'info> {
    #[account(mut, seeds = [VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [CONFIG], bump = config.bump, seeds::program = airbag_rungs::ID)]
    pub config: Box<Account<'info, RungsConfig>>,
    pub vol: Option<Account<'info, VolState>>,
    /// CHECK: earlier Pyth print (re-validated).
    pub price_a: Option<UncheckedAccount<'info>>,
    /// CHECK: later Pyth print (re-validated).
    pub price_b: Option<UncheckedAccount<'info>>,
    /// CHECK: ProgramData of the receiver owning `price_a`.
    pub receiver_program_data_a: Option<UncheckedAccount<'info>>,
    /// CHECK: ProgramData of the receiver owning `price_b`.
    pub receiver_program_data_b: Option<UncheckedAccount<'info>>,
    /// CHECK: ProgramData of the Wormhole receiver behind `price_a`'s receiver (R1).
    pub wormhole_program_data_a: Option<UncheckedAccount<'info>>,
    /// CHECK: ProgramData of the Wormhole receiver behind `price_b`'s receiver (R1).
    pub wormhole_program_data_b: Option<UncheckedAccount<'info>>,
    /// CHECK: pm-AMM ProgramData (kind 0).
    pub pm_amm_program_data: Option<UncheckedAccount<'info>>,
}

pub fn handle_trip_breaker(ctx: Context<TripBreaker>, kind: u8) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let cooldown = ctx.accounts.config.params.policy.breaker_cooldown_s;
    match kind {
        BREAKER_PM_AMM_UPGRADED => {
            let pd = ctx.accounts.pm_amm_program_data.as_ref().ok_or(VaultError::MissingAccount)?;
            let pin = ProgramPin { slot: ctx.accounts.config.params.pm_amm_slot, ..ProgramPin::PM_AMM };
            require!(check_pin(pd, &pin).is_err(), VaultError::BreakerConditionNotMet);
            // only a real redeploy of the real ProgramData counts
            require_keys_eq!(pd.key(), Pubkey::new_from_array(pin.program_data), VaultError::BreakerConditionNotMet);
            let data = pd.try_borrow_data()?;
            let h = program_data::parse_header(&data)?;
            require!(h.slot != pin.slot, VaultError::BreakerConditionNotMet);
            let v = &mut ctx.accounts.vault;
            v.pm_amm_halted = true;
            v.last_breaker_kind = kind;
            v.last_breaker_at = now;
            emit!(BreakerTripped { kind, asset: u8::MAX, halted_until: i64::MAX, detail: h.slot });
        }
        BREAKER_RETURN_SIGMA | BREAKER_CONF_WIDE => {
            let (asset, detail) = price_condition(ctx.accounts, kind, now)?;
            let v = &mut ctx.accounts.vault;
            let until = now.saturating_add(cooldown);
            v.asset_halted_until[asset as usize] = v.asset_halted_until[asset as usize].max(until);
            v.last_breaker_kind = kind;
            v.last_breaker_at = now;
            emit!(BreakerTripped { kind, asset, halted_until: until, detail });
        }
        BREAKER_DRAWDOWN => {
            let v = &mut ctx.accounts.vault;
            let w = v.drawdown();
            require!(w.breached(v.params.drawdown_bps), VaultError::BreakerConditionNotMet);
            let until = now.saturating_add(cooldown);
            v.global_halted_until = v.global_halted_until.max(until);
            v.last_breaker_kind = kind;
            v.last_breaker_at = now;
            emit!(BreakerTripped { kind, asset: u8::MAX, halted_until: until, detail: w.loss() });
        }
        _ => return err!(VaultError::InvalidParams),
    }
    Ok(())
}

/// Validate the two prints and the condition; returns (asset, detail).
fn price_condition(a: &TripBreaker, kind: u8, now: i64) -> Result<(u8, u64)> {
    let cfg = &a.config;
    let p = cfg.params.policy;
    let vol = a.vol.as_ref().ok_or(VaultError::MissingAccount)?;
    let asset = *cfg.asset(vol.asset).ok_or(VaultError::AssetNotEnabled)?;
    let (pa, pb) = (
        a.price_a.as_ref().ok_or(VaultError::MissingAccount)?,
        a.price_b.as_ref().ok_or(VaultError::MissingAccount)?,
    );
    let (da, db) = (
        a.receiver_program_data_a.as_ref().ok_or(VaultError::MissingAccount)?,
        a.receiver_program_data_b.as_ref().ok_or(VaultError::MissingAccount)?,
    );
    let (wa, wb) = (
        a.wormhole_program_data_a.as_ref().ok_or(VaultError::MissingAccount)?,
        a.wormhole_program_data_b.as_ref().ok_or(VaultError::MissingAccount)?,
    );
    airbag_rungs::logic::check_print_pins(&cfg.params, pa, da, wa)?;
    airbag_rungs::logic::check_print_pins(&cfg.params, pb, db, wb)?;
    let receivers = cfg.receivers();
    let ua = read_print(pa, &receivers)?.price_message;
    let ub = read_print(pb, &receivers)?.price_message;
    require!(ua.feed_id == asset.pyth_feed_id && ub.feed_id == asset.pyth_feed_id, VaultError::AssetNotEnabled);
    require!(ua.exponent == ub.exponent, VaultError::BreakerConditionNotMet);
    // the later print must be fresh: a breaker reacts to now, not to history
    require!(
        ub.publish_time >= now.saturating_sub(p.vol_max_age_s) && ub.publish_time <= now.saturating_add(p.max_future_skew_s),
        VaultError::BreakerConditionNotMet
    );
    let dt = ub.publish_time - ua.publish_time;
    if kind == BREAKER_RETURN_SIGMA {
        // O10: the pair is fixed by the later grid point. Both prints are the
        // crossing prints of sampler-grid points (as `vol_sample`, P6/O1) exactly
        // `breaker_grid_lag` apart, so a caller cannot pick, among many prints,
        // the pair with the largest move.
        let interval = p.vol_min_interval_s;
        let ga = pyth::grid_crossing(&ua, interval, p.checkpoint_max_lag_s)?;
        let gb = pyth::grid_crossing(&ub, interval, p.checkpoint_max_lag_s)?;
        let lag = airbag_rungs::logic::breaker_grid_lag(&p);
        require!(logic::breaker_pair_on_grid(ga, gb, lag), VaultError::BreakerConditionNotMet);
        require!(gb >= now.saturating_sub(p.vol_max_age_s), VaultError::BreakerConditionNotMet);
        require!(dt >= p.breaker_window_min_s && dt <= p.breaker_window_max_s, VaultError::BreakerConditionNotMet);
        let z = pricing::return_sigmas(ua.price, ub.price, dt, vol.var_bits)?;
        require!(logic::sigma_breach(z, p.sigma_breaker_e2), VaultError::BreakerConditionNotMet);
        Ok((vol.asset, pricing::to_bps(z)))
    } else {
        require!(dt >= p.conf_breaker_span_s && dt <= p.breaker_window_max_s, VaultError::BreakerConditionNotMet);
        require!(logic::conf_wide(&ua, p.conf_breaker_bps) && logic::conf_wide(&ub, p.conf_breaker_bps), VaultError::BreakerConditionNotMet);
        Ok((vol.asset, ub.conf))
    }
}
