//! Permissionless oracle cranks: the EWMA volatility sampler and the fixing's
//! checkpoints. Every value comes from a re-validated signed print; nothing is
//! taken from the caller but the slot index.

use crate::constants::*;
use crate::errors::RungsError;
use crate::events::*;
use crate::logic;
use crate::state::*;
use airbag_guard::fixing::{self, CheckpointStatus, ChallengeOutcome, FALLBACK_SLOT, TOTAL_SLOTS};
use airbag_guard::onchain::with_view;
use airbag_guard::pricing;
use airbag_guard::pyth::{self, check_checkpoint_at_or_after, check_print_uncapped};
use anchor_lang::prelude::*;

#[derive(Accounts)]
pub struct VolSample<'info> {
    #[account(seeds = [CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        seeds = [TABLES, &config.active_tables_version.to_le_bytes()],
        bump = tables.bump,
        constraint = tables.status == TABLES_ACTIVE @ RungsError::TablesNotStaged
    )]
    pub tables: Box<Account<'info, Tables>>,
    #[account(mut, seeds = [VOL, &vol.asset.to_le_bytes()], bump = vol.bump)]
    pub vol: Box<Account<'info, VolState>>,
    /// CHECK: Pyth PriceUpdateV2, re-validated (owner allowlist, Full, feed, freshness).
    pub price_update: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the receiver that owns `price_update` (pin check).
    pub receiver_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of that receiver's Wormhole receiver (pin check, R1).
    pub wormhole_program_data: UncheckedAccount<'info>,
}

/// Anyone: feed the print that crosses the next grid point into the asset's
/// EWMA variance (P6/O1; `logic::vol_step`).
///
/// The grid is every `vol_min_interval_s` seconds of unix time. A sample is
/// the Full print whose `(prev_publish_time, publish_time]` contains the first
/// grid point after the last sample's: every grid point is sampled, in order,
/// and anyone may backfill a missed one. Exactly one print crosses each grid
/// point, so the cranker chooses neither the print nor which returns enter the
/// EWMA. Before this, any fresh print >= 60 s after the last sample was
/// accepted, and picking the one that lowered the variance most drove σ̂ to
/// about 0.72·σ (crates/airbag_math REVIEW.md P6, R13).
///
/// The keeper posts the exact-second print for each grid point (Hermes, via
/// `rec2HHDD post_update_atomic`); those posts stay in the ledger, so anyone
/// can re-post one to backfill. The first sample, and a re-base after a stall
/// longer than the EWMA half-life, need a fresh grid crossing (at most
/// `checkpoint_max_lag_s` late, within `vol_max_age_s`) and update nothing.
///
/// A due grid point whose only crossing print is too wide (conf above
/// `checkpoint_max_conf_bps`) or non-positive is a MISSING point (review
/// P1-M1, `logic::vol_action`): showing that print moves the sampler past it
/// with no update, and the next usable crossing print closes one return over
/// the whole span (raise-only beyond `vol_max_staleness_s`). Before, that
/// print was refused, no later print could be sampled in order, and the
/// sampler froze for the 6 h half-life.
pub fn handle_vol_sample(ctx: Context<VolSample>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let cfg = &ctx.accounts.config;
    // A suspect oracle must not feed the EWMA that prices every sale (L7).
    require!(!cfg.outage_active(), RungsError::OracleOutage);
    let p = cfg.params.policy;
    let asset = *cfg.asset(ctx.accounts.vol.asset).ok_or(RungsError::AssetNotEnabled)?;
    logic::check_print_pins(&cfg.params, &ctx.accounts.price_update, &ctx.accounts.receiver_program_data, &ctx.accounts.wormhole_program_data)?;
    let receivers = cfg.receivers();
    let u = with_view(&ctx.accounts.price_update, |v| check_print_uncapped(v, &receivers, &asset.pyth_feed_id, now, p.max_future_skew_s))?;
    let m = u.price_message;
    let usable = pyth::sample_usable(&m, p.checkpoint_max_conf_bps);
    let max_age = now.saturating_sub(p.vol_max_age_s);
    let fresh_crossing = m.publish_time >= max_age
        && logic::vol_grid_crossing(&m, p.vol_min_interval_s, p.checkpoint_max_lag_s).is_ok_and(|g| g >= max_age);
    let half_life = ctx.accounts.tables.params.ewma_half_life_s;
    let vol = &mut ctx.accounts.vol;
    let (step, grid_ts) = logic::vol_step(
        vol.samples,
        vol.last_grid_ts,
        m.prev_publish_time,
        m.publish_time,
        p.vol_min_interval_s,
        now,
        logic::vol_rebase_stall_s(half_life), // the half-life; on a devnet build at most 10 min (D2)
        fresh_crossing,
    )?;
    let span = m.publish_time.saturating_sub(vol.last_publish_time);
    let Some(action) = logic::vol_action(step, usable.is_ok(), span, p.vol_max_staleness_s) else {
        // a Start or Rebase print must itself be usable: its own error
        return Err(usable.unwrap_err().into());
    };
    let mut span_s = 0;
    if action == logic::VolStep::Skip {
        // P1-M1: a missing grid point; the reference print and σ̂ are untouched
        vol.last_grid_ts = grid_ts;
    } else {
        if matches!(action, logic::VolStep::Sample | logic::VolStep::CatchUp) {
            require!(span > 0, RungsError::SampleOutOfOrder);
            span_s = span;
            if m.exponent == vol.last_exponent {
                let z = pricing::return_sigmas(vol.last_price, m.price, span, vol.var_bits)?;
                vol.last_return_sigmas_e4 = pricing::to_bps(z);
                let next = pricing::ewma_update(vol.var_bits, vol.last_price, m.price, span, half_life)?;
                // a return over more than the merge bound may raise σ̂, never lower it
                vol.var_bits = if action == logic::VolStep::CatchUp { next.max(vol.var_bits) } else { next };
            }
            // A feed whose exponent changed only re-bases the reference print below
            // (no return across exponents). Refusing the sample instead, as before
            // the review, froze the EWMA forever: VolState cannot be re-initialised
            // (review finding L3).
        }
        vol.last_price = m.price;
        vol.last_exponent = m.exponent;
        vol.last_publish_time = m.publish_time;
        vol.last_grid_ts = grid_ts;
        vol.samples = vol.samples.saturating_add(1);
    }
    emit!(VolSampled {
        asset: vol.asset,
        grid_ts,
        publish_time: m.publish_time,
        price: m.price,
        var_bits: vol.var_bits,
        return_sigmas_e4: vol.last_return_sigmas_e4,
        rebased: matches!(action, logic::VolStep::Start | logic::VolStep::Rebase),
        step: action as u8,
        span_s,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct RecordCheckpoint<'info> {
    pub recorder: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [FIXING, &fixing.asset.to_le_bytes(), &fixing.end_ts.to_le_bytes()], bump = fixing.bump)]
    pub fixing: Box<Account<'info, Fixing>>,
    /// CHECK: Pyth PriceUpdateV2, re-validated.
    pub price_update: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the receiver that owns `price_update` (pin check).
    pub receiver_program_data: UncheckedAccount<'info>,
    /// CHECK: ProgramData of that receiver's Wormhole receiver (pin check, R1).
    pub wormhole_program_data: UncheckedAccount<'info>,
}

/// Validate a print for slot `slot` of a fixing with the adopted rule: the
/// earliest valid Full print with `t_k <= publish_time <= t_k + max_lag`.
///
/// `fresh`: a first record of an empty slot, which for the five regular
/// checkpoints closes when the fallback becomes due (R5); challenges pass
/// `false` and stay open.
fn slot_print(a: &RecordCheckpoint, slot: usize, now: i64, fresh: bool) -> Result<pyth::Checkpoint> {
    let cfg = &a.config;
    require!(!cfg.outage_active(), RungsError::OracleOutage);
    require!(slot < TOTAL_SLOTS, RungsError::CheckpointSlotInvalid);
    require!(!a.fixing.settled, RungsError::FixingSettled);
    let policy = cfg.params.policy.fixing();
    if fresh {
        fixing::fresh_record_allowed(slot, now, a.fixing.end_ts, &policy)?;
    } else {
        fixing::record_allowed(slot, now, a.fixing.end_ts, &policy)?;
    }
    let t_k = fixing::checkpoint_time(a.fixing.end_ts, &policy, slot)?;
    // Settlement of existing rungs never depends on the asset's `enabled` flag
    // (M1), and uses the feed frozen in the fixing at creation (P1-L1).
    let feed = a.fixing.pyth_feed_id;
    logic::check_print_pins(&cfg.params, &a.price_update, &a.receiver_program_data, &a.wormhole_program_data)?;
    let receivers = cfg.receivers();
    let max_lag = fixing::slot_max_lag(&policy, slot);
    with_view(&a.price_update, |v| {
        check_checkpoint_at_or_after(v, &feed, t_k, policy.max_conf_bps, max_lag, &receivers)
    })
}

fn record_from(cp: &pyth::Checkpoint, source: Pubkey, now: i64) -> Result<CheckpointRecord> {
    Ok(CheckpointRecord {
        status: CheckpointStatus::Recorded as u8,
        publish_time: cp.publish_time,
        prev_publish_time: cp.prev_publish_time,
        price: cp.price,
        conf: cp.conf,
        exponent: cp.exponent,
        posted_slot: cp.posted_slot,
        value_e18: pyth::value_e18(cp.price, cp.exponent)?,
        source,
        recorded_at: now,
    })
}

/// Anyone: record checkpoint `slot` (0..4 at T + {0,15,30,45,60} s; 5 is the
/// fallback slot, allowed after T + 72 h).
pub fn handle_record_checkpoint(ctx: Context<RecordCheckpoint>, slot: u8) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let s = slot as usize;
    let cp = slot_print(ctx.accounts, s, now, true)?;
    let source = ctx.accounts.price_update.key();
    let fixing_key = ctx.accounts.fixing.key();
    let f = &mut ctx.accounts.fixing;
    require!(f.checkpoints[s].status == CheckpointStatus::Empty as u8, RungsError::CheckpointAlreadyRecorded);
    f.checkpoints[s] = record_from(&cp, source, now)?;
    emit!(CheckpointRecorded {
        fixing: fixing_key,
        slot,
        publish_time: cp.publish_time,
        price: cp.price,
        exponent: cp.exponent,
        value_e18: f.checkpoints[s].value_e18,
        source,
        chainlink: false,
    });
    Ok(())
}

/// Anyone, during the slot's challenge window: replace the recorded print with
/// an earlier valid one, or void the slot by showing a different valid message
/// with the same publish time (equivocation).
pub fn handle_challenge_checkpoint(ctx: Context<RecordCheckpoint>, slot: u8) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let s = slot as usize;
    let challenger = slot_print(ctx.accounts, s, now, false)?;
    let policy = ctx.accounts.config.params.policy.fixing();
    let source = ctx.accounts.price_update.key();
    let fixing_key = ctx.accounts.fixing.key();
    let f = &mut ctx.accounts.fixing;
    let rec = f.checkpoints[s];
    require!(rec.status == CheckpointStatus::Recorded as u8, RungsError::CheckpointNotRecorded);
    // A record made before the last outage ended gets a full window after it (M2).
    let opened_at = rec.recorded_at.max(ctx.accounts.config.last_outage_end);
    require!(fixing::challenge_open(opened_at, now, &policy), RungsError::ChallengeWindowClosed);
    let t_k = fixing::checkpoint_time(f.end_ts, &policy, s)?;
    let outcome = fixing::challenge(&rec.as_pyth(t_k), &challenger)?;
    match outcome {
        ChallengeOutcome::Replace => f.checkpoints[s] = record_from(&challenger, source, now)?,
        ChallengeOutcome::Void => f.checkpoints[s].status = CheckpointStatus::Voided as u8,
    }
    emit!(CheckpointChallenged {
        fixing: fixing_key,
        slot,
        outcome: match outcome {
            ChallengeOutcome::Replace => 0,
            ChallengeOutcome::Void => 1,
        },
        publish_time: challenger.publish_time,
        source,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct RecordChainlinkCheckpoint<'info> {
    pub recorder: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [FIXING, &fixing.asset.to_le_bytes(), &fixing.end_ts.to_le_bytes()], bump = fixing.bump)]
    pub fixing: Box<Account<'info, Fixing>>,
    /// CHECK: Chainlink verifier program (pinned).
    pub verifier_program: UncheckedAccount<'info>,
    /// CHECK: verifier ProgramData (pin check).
    pub verifier_program_data: UncheckedAccount<'info>,
    /// CHECK: `["verifier"]` PDA of the verifier.
    pub verifier_account: UncheckedAccount<'info>,
    /// CHECK: verifier access controller.
    pub access_controller: UncheckedAccount<'info>,
    /// CHECK: config PDA `[report_context[0]]` under the verifier.
    pub config_account: UncheckedAccount<'info>,
    /// CHECK: this program's `["cl_user"]` PDA, the verify signer.
    #[account(seeds = [CHAINLINK_USER], bump)]
    pub cl_user: UncheckedAccount<'info>,
}

/// Anyone: replace a VOIDED checkpoint with a verified Chainlink report
/// observed in `[t_k, t_k + max_lag]`, or, during that slot's challenge window,
/// replace a recorded Chainlink value with a strictly earlier observation (the
/// same earliest-print rule as the Pyth checkpoints; before the review the first
/// recorder could pick any report in the window and it was unchallengeable,
/// finding M7). Feature `chainlink` (UNCONFIRMED interface: see
/// airbag_guard::chainlink); without it the instruction fails.
pub fn handle_record_chainlink_checkpoint(ctx: Context<RecordChainlinkCheckpoint>, slot: u8, compressed_report: Vec<u8>) -> Result<()> {
    #[cfg(feature = "chainlink")]
    {
        use airbag_guard::chainlink;
        let now = Clock::get()?.unix_timestamp;
        let a = &ctx.accounts;
        let s = slot as usize;
        require!(s < fixing::NUM_CHECKPOINTS, RungsError::CheckpointSlotInvalid);
        require!(!a.fixing.settled, RungsError::FixingSettled);
        let rec = a.fixing.checkpoints[s];
        let replacing = rec.status == CheckpointStatus::Chainlink as u8;
        require!(rec.status == CheckpointStatus::Voided as u8 || replacing, RungsError::CheckpointNotRecorded);
        airbag_guard::onchain::check_pin(&a.verifier_program_data, &logic::to_pin(a.config.params.pins[PIN_CHAINLINK]))?;
        let policy = a.config.params.policy.fixing();
        let t_k = fixing::checkpoint_time(a.fixing.end_ts, &policy, s)?;
        let stream = a.fixing.chainlink_stream_id;
        let bump = [ctx.bumps.cl_user];
        let seeds: &[&[u8]] = &[CHAINLINK_USER, &bump];
        let report = chainlink::cpi::verify(
            &a.verifier_program.to_account_info(),
            &a.verifier_account.to_account_info(),
            &a.access_controller.to_account_info(),
            &a.cl_user.to_account_info(),
            &a.config_account.to_account_info(),
            compressed_report,
            seeds,
        )?;
        let value = chainlink::checkpoint_value(&report, &stream, t_k, policy.max_lag_s, policy.max_conf_bps)?;
        if replacing {
            let opened_at = rec.recorded_at.max(a.config.last_outage_end);
            require!(fixing::challenge_open(opened_at, now, &policy), RungsError::ChallengeWindowClosed);
            if (report.observations_ts as i64) >= rec.publish_time {
                return Err(airbag_guard::GuardError::NotAValidChallenge.into());
            }
        }
        let fixing_key = a.fixing.key();
        let source = a.config_account.key();
        let f = &mut ctx.accounts.fixing;
        f.checkpoints[s] = CheckpointRecord {
            status: CheckpointStatus::Chainlink as u8,
            publish_time: report.observations_ts as i64,
            prev_publish_time: 0,
            price: 0,
            conf: 0,
            exponent: -18,
            posted_slot: 0,
            value_e18: value,
            source,
            recorded_at: now,
        };
        emit!(CheckpointRecorded {
            fixing: fixing_key,
            slot,
            publish_time: report.observations_ts as i64,
            price: 0,
            exponent: -18,
            value_e18: value,
            source,
            chainlink: true,
        });
        let _ = FALLBACK_SLOT;
        Ok(())
    }
    #[cfg(not(feature = "chainlink"))]
    {
        let _ = (ctx, slot, compressed_report, FALLBACK_SLOT);
        err!(RungsError::FeatureDisabled)
    }
}
