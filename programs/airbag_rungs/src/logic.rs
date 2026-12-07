//! Pure helpers of the rungs program (host-tested). The claims and vault
//! programs call the table and event lookups from here so all three apply the
//! same timelocked numbers.

use crate::errors::RungsError;
use crate::state::*;
use airbag_guard::ids;
use airbag_guard::pricing::bucket_index;
use airbag_guard::program_data::ProgramPin;
use anchor_lang::prelude::*;

/// Arguments of `create_rung`. The market id is chosen at random off-chain
/// (48 bits; ids are a global namespace and can be squatted, INTERFACE.md §13.2.5).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct CreateRungArgs {
    pub asset: u8,
    pub direction: u8,
    pub barrier_e8: i64,
    pub end_ts: i64,
    pub market_id: u64,
    pub seed_price_bps: u16,
    pub name: String,
    /// Product class: 0 cover, 1 ladder (the vault's per-class reserve share).
    pub class: u8,
}

/// Every argument check of `create_rung` that does not need accounts.
pub fn validate_create(args: &CreateRungArgs, cfg: &ConfigParams, now: i64) -> core::result::Result<(), RungsError> {
    airbag_guard::caps::check_market_id(args.market_id).map_err(|_| RungsError::InvalidMarketId)?;
    cfg.assets.get(args.asset as usize).filter(|a| a.enabled).ok_or(RungsError::AssetNotEnabled)?;
    if airbag_guard::BarrierDirection::from_u8(args.direction).is_none() {
        return Err(RungsError::InvalidDirection);
    }
    if args.barrier_e8 <= 0 {
        return Err(RungsError::InvalidBarrier);
    }
    if !(pm_amm_cpi::limits::MIN_SEED_BPS..=pm_amm_cpi::limits::MAX_SEED_BPS).contains(&args.seed_price_bps) {
        return Err(RungsError::InvalidSeedPrice);
    }
    let min_duration = cfg.policy.min_rung_duration_s.max(pm_amm_cpi::limits::RECOMMENDED_MIN_DURATION_S);
    if args.end_ts < now.saturating_add(min_duration) {
        return Err(RungsError::InvalidDuration);
    }
    if args.name.is_empty() || args.name.len() > pm_amm_cpi::limits::MAX_NAME_LEN {
        return Err(RungsError::InvalidName);
    }
    if args.class as usize >= NUM_CLASSES {
        return Err(RungsError::InvalidClass);
    }
    Ok(())
}

/// May a new rung join an existing fixing (review P1-L7, P1-L1 follow-up)? The
/// fixing froze its Pyth feed and Chainlink stream when its first rung was created;
/// the new rung freezes the asset's CURRENT feeds into its `RungTerms`. If a
/// timelocked config changed the asset's feeds in between, the new rung's
/// claims would be proven on one feed while its pm-AMM market settles on
/// another, so `create_rung` refuses it (`FixingFeedMismatch`) and the factory
/// picks another end time (a new fixing, on the current feeds). A fixing that
/// does not exist yet (`end_ts == 0`) always matches.
pub fn fixing_feeds_match(fixing_end_ts: i64, fixing_pyth: &[u8; 32], fixing_chainlink: &[u8; 32], asset: &AssetConfig) -> bool {
    fixing_end_ts == 0 || (*fixing_pyth == asset.pyth_feed_id && *fixing_chainlink == asset.chainlink_stream_id)
}

/// Does a `set_pause` call lift a pause that is currently on? (Only those calls
/// must refuse durable-nonce transactions; a pre-signed pause is a legitimate
/// emergency button.)
pub fn pause_loosens(sales_now: bool, reanchor_now: bool, sales_new: bool, reanchor_new: bool) -> bool {
    (sales_now && !sales_new) || (reanchor_now && !reanchor_new)
}

/// A pin must name a real upgradeable program: its ProgramData address is the
/// loader PDA of the program (`find_program_address([program], BPFLoaderUpgradeable)`)
/// and its slot is set. Otherwise a pin could point at another program's
/// ProgramData whose slot never changes, and a redeploy of the real dependency
/// would go unnoticed (review finding L2).
pub fn pin_well_formed(pin: &PinParams) -> bool {
    use anchor_lang::solana_program::bpf_loader_upgradeable;
    pin.slot > 0
        && pin.program != Pubkey::default()
        && pin.program_data == Pubkey::find_program_address(&[pin.program.as_ref()], &bpf_loader_upgradeable::ID).0
}

/// Largest `conf_k_den` and `conf_k_num / conf_k_den` the touch rule accepts
/// (review O12): with them `pyth::is_through` stays far inside i128 for every
/// i64 price and u64 conf, so a misconfiguration can no longer make every proof
/// overflow and abort.
pub const MAX_CONF_K_DEN: i64 = 1_000_000;
/// k = num/den <= 1 (review P1-L1 tightened O12's 10): the touch test on
/// `price ± k·conf` never moves the trigger by more than one confidence width.
pub const MAX_CONF_K_RATIO: i64 = 1;

/// Bounds on the claim terms a config may give NEW rungs (review P1-L1). Open
/// claims keep their rung's frozen terms (`RungTerms`), so these only stop a
/// broken or hostile config from creating rungs whose claims cannot be paid.
pub const MAX_ARM_DELAY_S: i64 = 300;
pub const MIN_PROOF_GRACE_S: i64 = 3_600;
pub const MAX_PROOF_GRACE_S: i64 = 7 * 86_400;
/// Rule (a)'s conf cap may not be tightened below PLAN's 0.25 % nor loosened
/// above 2 %; rule (b)'s lies between it and 5 %.
pub const MIN_SINGLE_CONF_BPS: u64 = 25;
pub const MAX_SINGLE_CONF_BPS: u64 = 200;
pub const MAX_PAIR_CONF_BPS: u64 = 500;
pub const MAX_PAIR_SEP_S: i64 = 60;
/// The rule-(a) budget of an enabled asset is at least the largest tier cap
/// ($500), so a single claim of any tier can be paid on one print.
pub const MIN_SIZE_THRESHOLD: u64 = 500_000_000;

/// The 4σ breaker's return horizon on the sampler grid (review O10): the grid
/// multiple nearest below the middle of `[breaker_window_min_s,
/// breaker_window_max_s]` (300 s with the defaults 240–360 and a 60 s grid).
/// Both prints of a breaker proof must be grid crossings exactly this far apart,
/// so the pair is a function of the later grid point and cannot be chosen.
pub fn breaker_grid_lag(pol: &PolicyParams) -> i64 {
    if pol.vol_min_interval_s <= 0 {
        return 0;
    }
    let mid = pol.breaker_window_min_s.saturating_add(pol.breaker_window_max_s) / 2;
    mid.div_euclid(pol.vol_min_interval_s).saturating_mul(pol.vol_min_interval_s)
}

/// What a `vol_sample` crank does (P6/O1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VolStep {
    /// First sample: sets the reference print, no variance update.
    Start,
    /// The next grid point in sequence: a variance update.
    Sample,
    /// After a stall longer than the EWMA half-life: re-base on a fresh grid
    /// print without a variance update.
    Rebase,
    /// The due grid point's only crossing print is too wide (or non-positive)
    /// to sample: the grid point is missing, the sampler moves past it with no
    /// update (review P1-M1, [`vol_action`]).
    Skip,
    /// A usable sample closing a return longer than the merge bound: the EWMA
    /// may only rise ([`vol_action`]).
    CatchUp,
}

/// Decide a `vol_sample` crank for a print `(prev_publish_time, publish_time]`.
/// Returns the step and the grid point the sampler moves to: the latest grid
/// point at or before `publish_time`.
///
/// Every grid point is sampled, in order: the only print that updates the
/// variance is the one that crosses the first grid point after the last
/// sample's (`prev_publish_time < next <= publish_time`), and anyone may
/// backfill it, however old. Pythnet publishes one aggregate per second, each
/// naming the previous one (spikes/oracles/NOTES.md §0.7), so exactly one print
/// crosses `next`: the cranker chooses neither the print nor which returns
/// enter the EWMA (no skipping, no merging). If the feed had a gap, that same
/// print also crosses the grid points after `next`, and the sampler moves to
/// the latest one; that is deterministic too, and it keeps a Pythnet gap from
/// stalling the sampler.
///
/// Why not "the latest grid point, skipping missed ones": skipping merges two
/// returns into one, and a cranker who sees even a few seconds of the next
/// interval can skip exactly when the two returns have opposite signs. With
/// no honest keeper that drove σ̂ to 0.88·σ with 5 s of look-ahead and 0.74·σ
/// with 30 s (host simulation, 8 × 4 days of 1 s GBM at σ = 70 %, h = 6 h;
/// `in_order_sampling_defeats_the_skip_attack` reproduces 0.76); in-order
/// sampling stays at 1.00·σ.
///
/// - `samples == 0`: a fresh grid crossing (`fresh_crossing`, computed by the
///   caller with `pyth::grid_crossing` and the freshness bound) starts the
///   sequence, without a variance update.
/// - After a stall longer than `stall_s` (the EWMA half-life) past the next due
///   grid point, a fresh grid crossing re-bases without a variance update. It
///   is the only escape if a crossing print cannot be obtained at all; using it
///   adversarially needs the keeper down for a whole half-life, and in the same
///   simulation (keeper down 7 h a day, the adversary re-basing whenever the
///   dropped block had above-estimate variance) σ̂ stayed at 0.997·σ. Sales stop
///   on `vol_max_staleness_s` (30 min) long before.
#[allow(clippy::too_many_arguments)]
pub fn vol_step(
    samples: u64,
    last_grid_ts: i64,
    prev_publish_time: i64,
    publish_time: i64,
    interval_s: i64,
    now: i64,
    stall_s: i64,
    fresh_crossing: bool,
) -> core::result::Result<(VolStep, i64), RungsError> {
    if interval_s <= 0 {
        return Err(RungsError::InvalidParams);
    }
    let latest = publish_time.div_euclid(interval_s).checked_mul(interval_s).ok_or(RungsError::InvalidParams)?;
    if samples == 0 {
        return if fresh_crossing { Ok((VolStep::Start, latest)) } else { Err(RungsError::SampleOutOfOrder) };
    }
    let next = airbag_guard::pyth::next_grid_point(last_grid_ts, interval_s).map_err(|_| RungsError::InvalidParams)?;
    if vol_grid_hit(prev_publish_time, next, publish_time) {
        return Ok((VolStep::Sample, latest));
    }
    if fresh_crossing && latest > next && now.saturating_sub(next) > stall_s {
        return Ok((VolStep::Rebase, latest));
    }
    Err(RungsError::SampleOutOfOrder)
}

/// What `vol_sample` does with the print `vol_step` admitted, given whether
/// that print can enter the EWMA (positive price, conf within the cap) and the
/// span of the return it would close (review P1-M1).
///
/// - A `Sample` whose print is unusable becomes `Skip`: the grid point is
///   treated as MISSING. The sampler advances past it (and past every grid
///   point the print spans) without touching the reference print or the
///   variance; the next usable crossing print closes ONE return over the whole
///   span. The cranker still has no choice: the skip is decided by the unique
///   crossing print's own conf and price, and the in-order rule (`vol_step`)
///   is unchanged, so the cherry-pick attack stays closed
///   (`in_order_sampling_defeats_the_skip_attack`). Before this, one wide
///   crossing print froze the sampler for the 6 h half-life and the re-base
///   then dropped every return of the window (σ̂ biased low after a crash).
/// - A usable `Sample` whose return spans more than `max_merge_s`
///   (`vol_max_staleness_s`, 30 min) is a `CatchUp`: it updates the EWMA only
///   if that RAISES σ̂. One squared return over a long gap is a noisy variance
///   estimate; it may still carry the crash, never hide it. Sales were stopped
///   (`VolStale`) for the whole gap anyway.
/// - `Start` and `Rebase` need a usable print (`None`: the caller returns the
///   print's own error).
pub fn vol_action(step: VolStep, usable: bool, span_s: i64, max_merge_s: i64) -> Option<VolStep> {
    match (step, usable) {
        (VolStep::Sample, false) => Some(VolStep::Skip),
        (VolStep::Sample, true) if span_s > max_merge_s => Some(VolStep::CatchUp),
        (VolStep::Sample, true) => Some(VolStep::Sample),
        (VolStep::Start | VolStep::Rebase, true) => Some(step),
        _ => None,
    }
}

/// sha256 of staged bytes (the hash `initialize_config`, `propose_config` and
/// `update_tables` take, review P1-H1). The syscall on SBF; `sha2` on the host.
pub fn stage_hash(bytes: &[u8]) -> [u8; 32] {
    solana_sha256_hasher::hash(bytes).to_bytes()
}

/// Consume a finished staging session (review P1-H1): the stage must hold a
/// complete object of `kind` written by `writer` whose sha256 is
/// `expected_hash`. Returns the bytes and clears the session.
pub fn take_stage(stage: &mut Stage, kind: u8, writer: &Pubkey, expected_hash: &[u8; 32]) -> core::result::Result<Vec<u8>, RungsError> {
    let len = stage_len(kind).ok_or(RungsError::StageInvalid)?;
    if stage.kind != kind || stage.bytes.len() != len {
        return Err(RungsError::StageInvalid);
    }
    if stage.writer != *writer {
        return Err(RungsError::StageNotAuthorized);
    }
    if stage_hash(&stage.bytes) != *expected_hash {
        return Err(RungsError::StageHashMismatch);
    }
    stage.writer = Pubkey::default();
    Ok(core::mem::take(&mut stage.bytes))
}

/// Decode staged `ConfigParams` bytes INTO `dst` (an account field on the
/// heap), one field at a time in Borsh order. Decoding the whole 1,237-byte
/// struct by value put two copies of it on the 4 KB SBF stack frame (3.8 KB
/// deep, docs/SBF_BUILD.md §6); field by field the largest temporary is the
/// 432-byte pin array. Refuses trailing or missing bytes.
/// `decode_config_matches_borsh` pins it to the derived decoder.
#[inline(never)]
pub fn decode_config_into(dst: &mut ConfigParams, bytes: &[u8]) -> core::result::Result<(), RungsError> {
    let r = &mut &bytes[..];
    let bad = |_| RungsError::StageInvalid;
    dst.admin = Pubkey::deserialize(r).map_err(bad)?;
    dst.guardian = Pubkey::deserialize(r).map_err(bad)?;
    dst.rung_factory = Pubkey::deserialize(r).map_err(bad)?;
    dst.timelock_s = i64::deserialize(r).map_err(bad)?;
    dst.repin_delay_s = i64::deserialize(r).map_err(bad)?;
    dst.pm_amm_slot = u64::deserialize(r).map_err(bad)?;
    dst.receivers = <[Pubkey; 2]>::deserialize(r).map_err(bad)?;
    for p in dst.pins.iter_mut() {
        *p = PinParams::deserialize(r).map_err(bad)?;
    }
    for a in dst.assets.iter_mut() {
        *a = AssetConfig::deserialize(r).map_err(bad)?;
    }
    dst.policy = PolicyParams::deserialize(r).map_err(bad)?;
    if !r.is_empty() {
        return Err(RungsError::StageInvalid);
    }
    Ok(())
}

/// Apply one `stage_write` chunk (review P1-H1). A write at offset 0 opens a
/// new zero-filled session for `writer`; later chunks must come from the same
/// writer, inside the object, at most [`STAGE_CHUNK_MAX`] bytes each.
pub fn stage_chunk(stage: &mut Stage, kind: u8, writer: &Pubkey, offset: u16, data: &[u8]) -> core::result::Result<(), RungsError> {
    let len = stage_len(kind).ok_or(RungsError::StageInvalid)?;
    let start = offset as usize;
    let end = start.checked_add(data.len()).ok_or(RungsError::StageInvalid)?;
    if data.is_empty() || data.len() > STAGE_CHUNK_MAX || end > len {
        return Err(RungsError::StageInvalid);
    }
    if offset == 0 {
        stage.kind = kind;
        stage.writer = *writer;
        stage.bytes = vec![0u8; len];
    } else if stage.writer != *writer || stage.kind != kind || stage.bytes.len() != len {
        return Err(RungsError::StageNotAuthorized);
    }
    stage.bytes[start..end].copy_from_slice(data);
    Ok(())
}

/// Sanity limits on a proposed config (the timelock gives everyone 72 h to
/// read it; these stop obviously broken values).
pub fn validate_config(p: &ConfigParams) -> core::result::Result<(), RungsError> {
    let pol = &p.policy;
    let breaker_lag = breaker_grid_lag(pol);
    let ok = p.admin != Pubkey::default()
        && p.timelock_s >= MIN_TIMELOCK_S
        // O2: the pin-only queue is never slower than the config queue and never
        // shorter than its floor
        && p.repin_delay_s >= MIN_REPIN_DELAY_S
        && p.repin_delay_s <= p.timelock_s
        && p.receivers.iter().all(|r| *r != Pubkey::default())
        // the receiver allowlist and the receiver pins describe the same programs
        && p.receivers[0] == p.pins[PIN_PYTH_CORE].program
        && p.receivers[1] == p.pins[PIN_PYTH_PRO].program
        && p.pins.iter().all(pin_well_formed)
        && claim_terms_bounded(p)
        && pol.max_future_skew_s >= 0
        && pol.conf_k_num >= 0
        && pol.conf_k_den > 0
        // O12: bounded, so `is_through` cannot overflow on any print
        && pol.conf_k_den <= MAX_CONF_K_DEN
        && pol.conf_k_num <= pol.conf_k_den.saturating_mul(MAX_CONF_K_RATIO)
        && pol.checkpoint_offsets_s.windows(2).all(|w| w[0] < w[1])
        && pol.checkpoint_offsets_s[0] >= 0
        && pol.checkpoint_max_lag_s >= 0
        && pol.checkpoint_max_conf_bps > 0
        && pol.challenge_window_s > 0
        && pol.fallback_after_s > pol.checkpoint_offsets_s[4] + pol.challenge_window_s
        && (1..=5).contains(&pol.min_fallback_checkpoints)
        && pol.buy_max_staleness_s >= 0
        // V2.13: the buy print window is capped (the k margin is sized for it)
        && pol.buy_max_staleness_s <= MAX_BUY_STALENESS_S
        && pol.min_dstar_bps <= pol.max_dstar_bps
        // V2.19 (S6): below D* 50 %, where a larger smile raises a down rung's D* (V2.15)
        && pol.max_dstar_bps <= MAX_DSTAR_BPS
        && pol.final_lock_s >= 0
        && pol.min_time_to_expiry_s >= pol.final_lock_s
        && pol.vol_min_interval_s > 0
        // P6/O1: at most one grid point is eligible at any time (a crank must land
        // within vol_max_age_s of its grid point), and a crossing print's lag
        // never reaches the next grid point
        && pol.vol_max_age_s >= 0
        && pol.vol_max_age_s < pol.vol_min_interval_s
        && pol.checkpoint_max_lag_s < pol.vol_min_interval_s
        && pol.vol_max_staleness_s > 0
        && pol.breaker_window_min_s > 0
        && pol.breaker_window_max_s >= pol.breaker_window_min_s
        // O10: the breaker's grid lag lies inside its window
        && breaker_lag >= pol.breaker_window_min_s
        && breaker_lag <= pol.breaker_window_max_s
        && pol.breaker_cooldown_s >= 0;
    if ok {
        Ok(())
    } else {
        Err(RungsError::InvalidParams)
    }
}

/// The claim terms (P1-L1) and the arm delay against the clock skew (P1-L6):
/// - `arm_delay_s` is STRICTLY greater than `max_future_skew_s`: a print dated
///   up to `max_future_skew_s` ahead of the chain clock is accepted, so with
///   equality a buyer whose clock lags Pyth could arm a claim on a print that
///   already happened;
/// - every enabled asset has a feed and a rule-(a) budget of at least the
///   largest tier cap.
pub fn claim_terms_bounded(p: &ConfigParams) -> bool {
    let pol = &p.policy;
    pol.arm_delay_s > pol.max_future_skew_s
        && pol.arm_delay_s <= MAX_ARM_DELAY_S
        && (MIN_PROOF_GRACE_S..=MAX_PROOF_GRACE_S).contains(&pol.proof_grace_s)
        && (MIN_SINGLE_CONF_BPS..=MAX_SINGLE_CONF_BPS).contains(&pol.max_conf_bps_single)
        && pol.max_conf_bps_pair >= pol.max_conf_bps_single
        && pol.max_conf_bps_pair <= MAX_PAIR_CONF_BPS
        && pol.pair_min_sep_s >= 1
        && pol.pair_max_sep_s >= pol.pair_min_sep_s
        && pol.pair_max_sep_s <= MAX_PAIR_SEP_S
        && p.assets.iter().filter(|a| a.enabled).all(|a| a.pyth_feed_id != [0u8; 32] && a.size_threshold >= MIN_SIZE_THRESHOLD)
}

/// Format-v2 table bounds (docs/TABLES.md "Format v2", V2.6 and V2.12–V2.16; every bound and why).
pub fn validate_tables(t: &TablesParams) -> core::result::Result<(), RungsError> {
    let incr = |b: &[u64]| b.windows(2).all(|w| w[0] < w[1]);
    // rules 12 and 13: each node strictly inside its own bucket (and strictly increasing)
    let k_nodes_ok = (0..NK).all(|j| (if j == 0 { 0 } else { t.k_bounds_e4[j - 1] }) < t.k_nodes_e4[j] && t.k_nodes_e4[j] <= t.k_bounds_e4[j]);
    let h_nodes_ok = (0..NH).all(|j| (if j == 0 { 0 } else { t.horizon_bounds_s[j - 1] }) < t.h_nodes_s[j] as u64 && t.h_nodes_s[j] as u64 <= t.horizon_bounds_s[j]);
    let ok = t.ewma_half_life_s > 0
        && t.horizon_bounds_s[0] > 0
        && incr(&t.horizon_bounds_s)
        && t.k_bounds_e4[0] > 0
        && t.k_bounds_e4.windows(2).all(|w| w[0] < w[1])
        && t.k_bounds_e4[NK - 1] == u16::MAX
        && t.path_mult_e4.iter().flatten().flatten().flatten().flatten().all(|&m| m >= 10_000)
        && t.smile_e4.iter().flatten().flatten().flatten().flatten().all(|&s| s > 0)
        && smile_is_smooth(&t.smile_e4)
        && t.anchor_smile_e4.iter().flatten().flatten().flatten().flatten().all(|&s| s > 0)
        && smile_is_smooth(&t.anchor_smile_e4)
        && m_steps_bounded(t)
        && k_nodes_ok
        && h_nodes_ok
        && t.max_dz_e4 > 0
        && t.bucket_margin_bps <= MAX_BUCKET_MARGIN_BPS
        && (MIN_K_MARGIN_LP_BPS..=MAX_K_MARGIN_LP_BPS).contains(&t.k_margin_lp_bps);
    if ok {
        Ok(())
    } else {
        Err(RungsError::InvalidParams)
    }
}

/// Largest bucket-boundary margin a table may set (50 % of the boundary).
pub const MAX_BUCKET_MARGIN_BPS: u16 = 5_000;
/// The k-axis margin bounds, bps of log-price (rule 10, V2.13, V2.19 S2): at least the eligible
/// prints' range over the capped buy window at σ 1.5/yr. Publish times are whole seconds in
/// `[now − 8, now + 2]`, so the prints span 11 s: P(range > 27 bps) = 0.51 % (≤ V2.13's 0.62 %
/// target; 25 bps gave 1.1 %). At most 10 % of log-price.
pub const MIN_K_MARGIN_LP_BPS: u16 = 27;
pub const MAX_K_MARGIN_LP_BPS: u16 = 1_000;
/// Largest smile step between neighbouring k buckets, × 1e4 (≤ 25 %, V2.6 rule 6).
pub const MAX_SMILE_STEP_K_E4: u32 = 12_500;
/// Largest smile step between neighbouring horizon buckets, × 1e4 (≤ 2×, rule 7).
pub const MAX_SMILE_STEP_H_E4: u32 = 20_000;
/// Largest path-multiplier step between neighbouring k buckets, × 1e4 (≤ 1.5×, rule 16, V2.14).
pub const MAX_M_STEP_K_E4: u32 = 15_000;

type Grid = [[[[[u16; NK]; NH]; NDIR]; NCLASS]; MAX_ASSETS];

fn close(a: u16, b: u16, step: u32) -> bool {
    10_000 * (a.max(b) as u32) <= step * (a.min(b) as u32)
}

/// Rule 16 (V2.14): `10_000·max(m_b, m_b+1) ≤ 15_000·min` along k, every row.
fn m_steps_bounded(t: &TablesParams) -> bool {
    t.path_mult_e4.iter().flatten().flatten().flatten().all(|row| row.windows(2).all(|w| close(w[0], w[1], MAX_M_STEP_K_E4)))
}

/// V2.6 rules 6 and 7 (and rule 11 on the anchor grid): `10_000·max ≤ step·min` for every
/// pair of neighbouring smile cells along k (step 1.25) and along the horizon (step 2).
fn smile_is_smooth(g: &Grid) -> bool {
    g.iter().flatten().flatten().all(|by_h| {
        by_h.iter().all(|row| row.windows(2).all(|w| close(w[0], w[1], MAX_SMILE_STEP_K_E4)))
            && (0..NK).all(|k| by_h.windows(2).all(|w| close(w[0][k], w[1][k], MAX_SMILE_STEP_H_E4)))
    })
}

/// The buckets a value is priced from: its own bucket, plus a neighbour whose
/// shared boundary `b` lies within `margin_bps` of `b` (ceil) of the value.
/// Returns the inclusive bucket range `(lo, hi)`. Used for the horizon axis.
pub fn bucket_range(value: u64, upper_bounds: &[u64], margin_bps: u16) -> (usize, usize) {
    let i = bucket_index(value, upper_bounds);
    let margin = |b: u64| ((b as u128 * margin_bps as u128).div_ceil(10_000)) as u64;
    let lo = if i > 0 && value.saturating_sub(upper_bounds[i - 1]) <= margin(upper_bounds[i - 1]) { i - 1 } else { i };
    let hi = if i + 1 < upper_bounds.len() && upper_bounds[i].saturating_sub(value) <= margin(upper_bounds[i]) { i + 1 } else { i };
    (lo, hi)
}

/// The k bucket of a key: the first `i` with `k_e4 <= k_bounds_e4[i]`, else the
/// last bucket (V2.5).
pub fn k_bucket(k_e4: u64, k_bounds_e4: &[u16; NK]) -> usize {
    k_bounds_e4.iter().position(|&b| k_e4 <= b as u64).unwrap_or(NK - 1)
}

/// The tables class of a rung, from its frozen `end_ts` and `created_at` (V2.3, V2.16):
/// to-Monday iff it ends Monday 00:00 UTC (1970-01-01 was a Thursday, so Monday 00:00 is
/// day 4 of every 7-day epoch week) and its window is at most 8 d, else other.
pub fn rung_class(end_ts: i64, created_at: i64) -> u8 {
    if end_ts.rem_euclid(604_800) == 345_600 && end_ts.saturating_sub(created_at) <= CLASS_WINDOW_MAX_S {
        CLASS_TO_MONDAY
    } else {
        CLASS_OTHER
    }
}

/// The ETA `update_tables` records (docs/TABLES.md V2.18, V2.19 S3): while no version is
/// active, `now + min(timelock_s, FIRST_TABLES_DELAY_S)` (nothing can be seeded or sold before
/// the first activation, so the full timelock protects nobody, but `activate_tables` is
/// permissionless: the hour lets `cancel_tables` withdraw a mistaken first version; a
/// zero-timelock devnet stays immediate), else `now + timelock_s`.
pub fn tables_eta(active_version: u16, now: i64, timelock_s: i64) -> airbag_guard::error::GuardResult<i64> {
    if active_version == 0 {
        airbag_guard::caps::timelock_eta(now, timelock_s.min(FIRST_TABLES_DELAY_S))
    } else {
        airbag_guard::caps::timelock_eta(now, timelock_s)
    }
}

/// The ETA `activate_tables` checks (V2.18): the recorded one for the first activation; once a
/// version is active, at least `staged_at + timelock_s`, so a version staged while none was
/// active (immediate ETA) cannot later replace an active one without the timelock.
pub fn tables_activation_eta(active_version: u16, activates_at: i64, staged_at: i64, timelock_s: i64) -> airbag_guard::error::GuardResult<i64> {
    if active_version == 0 {
        Ok(activates_at)
    } else {
        Ok(activates_at.max(airbag_guard::caps::timelock_eta(staged_at, timelock_s)?))
    }
}

/// The future skew a buy, a seed or a re-anchor accepts (V2.13): the config's, capped at 2 s.
pub fn buy_future_skew_s(p: &PolicyParams) -> i64 {
    p.max_future_skew_s.min(BUY_MAX_FUTURE_SKEW_S)
}

/// The staleness a buy, a seed or a re-anchor accepts (V2.13, V2.19 S5): the config's, capped at
/// `MAX_BUY_STALENESS_S` at the gate too, so a config queued before an upgrade that lowers the
/// cap cannot widen the print window the k margin is sized for.
pub fn buy_max_staleness_s(p: &PolicyParams) -> i64 {
    p.buy_max_staleness_s.min(MAX_BUY_STALENESS_S)
}

/// docs/TABLES.md V2.19 (S1): the second class the PREMIUM of a rung considers. A rung ending
/// Monday 00:00 UTC whose frozen class is OTHER (created more than 8 d before its end) is, for
/// its last `CLASS_WINDOW_MAX_S` (+ the horizon axis's `bucket_margin_bps` of it, ceil), in a
/// to-Monday window: its premium then also prices the to-Monday entry and takes the dearer
/// (`airbag_guard::pricing::premium_entry`). A to-Monday rung has no second class. The pool
/// anchor keeps the frozen class.
pub fn premium_alt_class(class: u8, end_ts: i64, tau_s: i64, bucket_margin_bps: u16) -> Option<u8> {
    let margin = ((CLASS_WINDOW_MAX_S as u128) * (bucket_margin_bps as u128)).div_ceil(10_000) as i64;
    (class == CLASS_OTHER && end_ts.rem_euclid(604_800) == 345_600 && tau_s <= CLASS_WINDOW_MAX_S.saturating_add(margin)).then_some(CLASS_TO_MONDAY)
}

/// The premium's table entries (V2.5, V2.19 S1): `table_entry` at the frozen class and, when
/// [`premium_alt_class`] applies, at the to-Monday class (same τ and k keys). `None` when the
/// table has no entry.
#[allow(clippy::too_many_arguments, clippy::type_complexity)]
pub fn premium_entries(
    t: &TablesParams,
    asset: u8,
    class: u8,
    direction: u8,
    end_ts: i64,
    tau_s: i64,
    k_lo_e4: u64,
    k_hi_e4: u64,
) -> Option<((u16, u16), Option<(u16, u16)>)> {
    let frozen = table_entry(t, asset, class, direction, tau_s, k_lo_e4, k_hi_e4)?;
    let alt = match premium_alt_class(class, end_ts, tau_s, t.bucket_margin_bps) {
        Some(c) => Some(table_entry(t, asset, c, direction, tau_s, k_lo_e4, k_hi_e4)?),
        None => None,
    };
    Some((frozen, alt))
}

/// The pool anchor's smile (docs/TABLES.md V2.12): the anchor grid of (asset, class,
/// direction) interpolated bilinearly in (τ, k_e4) between `h_nodes_s` × `k_nodes_e4`, flat
/// beyond the end nodes, in integers, rounded half up. `k_e4` is the print's own key (no
/// bracket); a saturated key takes the last node.
pub fn anchor_smile(t: &TablesParams, asset: u8, class: u8, direction: u8, tau_s: i64, k_e4: u64) -> Option<u16> {
    let (a, c, dir) = (asset as usize, class as usize, direction as usize);
    if a >= MAX_ASSETS || c >= NCLASS || dir >= NDIR {
        return None;
    }
    fn axis(x: u64, pts: &[u64]) -> (usize, u128, u128) {
        let last = pts.len() - 1;
        if x <= pts[0] {
            return (0, 0, 1);
        }
        if x >= pts[last] {
            return (last, 0, 1);
        }
        let j = pts.iter().rposition(|&p| p <= x).unwrap_or(0);
        ((j), (x - pts[j]) as u128, (pts[j + 1] - pts[j]) as u128)
    }
    let hp: [u64; NH] = core::array::from_fn(|i| t.h_nodes_s[i] as u64);
    let kp: [u64; NK] = core::array::from_fn(|i| t.k_nodes_e4[i] as u64);
    let (hj, hn, hd) = axis(tau_s.max(0) as u64, &hp);
    let (kj, kn, kd) = axis(k_e4, &kp);
    let (h1, k1) = ((hj + 1).min(NH - 1), (kj + 1).min(NK - 1));
    let g = &t.anchor_smile_e4[a][c][dir];
    let v = |h: usize, k: usize| g[h][k] as u128;
    let num = v(hj, kj) * (kd - kn) * (hd - hn) + v(hj, k1) * kn * (hd - hn) + v(h1, kj) * (kd - kn) * hn + v(h1, k1) * kn * hn;
    let den = kd * hd;
    Some(((num + den / 2) / den) as u16)
}

/// Table entry `(m, s)` for (asset, class, direction, time to expiry, k keys):
/// the LARGEST path multiplier and the largest smile over the horizon buckets
/// within `bucket_margin_bps` of τ and the k buckets of `[k_lo_e4, k_hi_e4]`
/// (docs/TABLES.md V2.5; review P1-L4).
///
/// This is the PREMIUM entry: `buy_claim` prices its floor D* and its sales band with
/// this s; the pool anchor (`seed_rung`, `reanchor`, the stale-pool band) uses
/// `anchor_smile` instead (V2.12).
///
/// Buckets are step functions, and the buyer chooses both the second of the
/// buy (τ) and the print (any Full print in the 11 s buy window, V2.19 S2, so k). Next to a boundary,
/// a single-bucket lookup lets them land in the cheaper bucket for an
/// economically identical claim. The horizon axis takes the neighbour within
/// `bucket_margin_bps` of a boundary; the k axis takes every bucket between
/// the keys with the print moved `k_margin_lp_bps` of log-price toward and
/// away from the barrier (`k_lo_e4`, `k_hi_e4`, from
/// `airbag_guard::pricing::table_keys`), which the prints of the capped buy window
/// span only at a stress σ (V2.13). A larger smile only raises D* below 50 % (the
/// 1–35 % sales band) except for up rungs with v̂·s² > 2k, which the gate refuses
/// (V2.15), so taking the maximum is conservative for the loading.
pub fn table_entry(
    t: &TablesParams,
    asset: u8,
    class: u8,
    direction: u8,
    tau_s: i64,
    k_lo_e4: u64,
    k_hi_e4: u64,
) -> Option<(u16, u16)> {
    let (a, c, dir) = (asset as usize, class as usize, direction as usize);
    if a >= MAX_ASSETS || c >= NCLASS || dir >= NDIR {
        return None;
    }
    let (h0, h1) = bucket_range(tau_s.max(0) as u64, &t.horizon_bounds_s, t.bucket_margin_bps);
    let (b0, b1) = (k_bucket(k_lo_e4.min(k_hi_e4), &t.k_bounds_e4), k_bucket(k_hi_e4.max(k_lo_e4), &t.k_bounds_e4));
    let (mut m, mut s) = (0u16, 0u16);
    for h in h0..=h1 {
        for b in b0..=b1 {
            m = m.max(t.path_mult_e4[a][c][dir][h][b]);
            s = s.max(t.smile_e4[a][c][dir][h][b]);
        }
    }
    Some((m, s))
}

/// Sales are locked within `lock_s` of a scheduled event for the asset.
pub fn event_lock_active(t: &TablesParams, asset: u8, now: i64, lock_s: i64) -> bool {
    // i128: an extreme table timestamp must not overflow (and abort every buy).
    t.events
        .iter()
        .any(|e| e.ts != 0 && applies(e, asset) && ((now as i128) - (e.ts as i128)).abs() <= lock_s as i128)
}

/// Event add-on e (bps of cover) for a claim bought at `now` on a window ending
/// at `t_end`: the largest add-on of the asset's events inside `[now, t_end]`.
pub fn event_addon_bps(t: &TablesParams, asset: u8, now: i64, t_end: i64) -> u16 {
    t.events
        .iter()
        .filter(|e| e.ts != 0 && applies(e, asset) && e.ts >= now && e.ts <= t_end)
        .map(|e| e.addon_bps)
        .max()
        .unwrap_or(0)
}

fn applies(e: &EventWindow, asset: u8) -> bool {
    asset < 8 && e.asset_mask & (1u8 << asset) != 0
}

/// The pin for the receiver that owns a price account.
pub fn receiver_pin(cfg: &ConfigParams, owner: &Pubkey) -> Option<ProgramPin> {
    print_pins(cfg, owner).map(|(receiver, _)| receiver)
}

/// Every program a `PriceUpdateV2` owned by `owner` depends on: the receiver
/// that wrote it and the Wormhole receiver that receiver verifies VAAs and
/// guardian signatures with (Core receiver → Wormhole Core, Pro-compatible
/// receiver → Wormhole Pro; each receiver's `["config"]` PDA names its own
/// Wormhole receiver, spikes/oracles/NOTES.md §1.1).
pub fn print_pins(cfg: &ConfigParams, owner: &Pubkey) -> Option<(ProgramPin, ProgramPin)> {
    [(PIN_PYTH_CORE, PIN_WORMHOLE_CORE), (PIN_PYTH_PRO, PIN_WORMHOLE_PRO)]
        .iter()
        .find(|(r, _)| cfg.pins[*r].program == *owner)
        .map(|&(r, w)| (to_pin(cfg.pins[r]), to_pin(cfg.pins[w])))
}

pub fn to_pin(p: PinParams) -> ProgramPin {
    ProgramPin { program: p.program.to_bytes(), program_data: p.program_data.to_bytes(), slot: p.slot }
}

/// Check, for one print, the receiver that owns `price_update` AND the Wormhole
/// receiver behind it against their pinned builds. A redeployed Wormhole
/// receiver can mark any VAA verified (or rewrite the guardian set), and the
/// unchanged receiver would then post a forged print as `Full`; checking only
/// the receiver left that path open until someone flagged the redeploy (review
/// finding R1, docs/REVIEW-programs.md).
pub fn check_print_pins(
    cfg: &ConfigParams,
    price_update: &AccountInfo,
    receiver_program_data: &AccountInfo,
    wormhole_program_data: &AccountInfo,
) -> Result<()> {
    let (receiver, wormhole) = print_pins(cfg, price_update.owner).ok_or(RungsError::ReceiverNotPinned)?;
    airbag_guard::onchain::check_pin(receiver_program_data, &receiver)?;
    airbag_guard::onchain::check_pin(wormhole_program_data, &wormhole)?;
    Ok(())
}

/// May `apply_config` end an oracle outage? Only when every Pyth-path pin of
/// the config being applied (both receivers and both Wormhole receivers)
/// matches the live ProgramData shown for it, in pin order. Before this,
/// applying ANY queued config ended the outage, even one proposed before the
/// redeploy that re-pinned nothing: expiries then resumed while proofs through
/// the changed stack still failed their pin check (review finding R2).
/// `observed` holds `(ProgramData address, owner, data)` per outage pin.
pub fn outage_repinned(pins: &[PinParams; NUM_PINS], observed: &[([u8; 32], [u8; 32], &[u8])]) -> bool {
    let n = PIN_WORMHOLE_PRO + 1;
    observed.len() >= n
        && observed.iter().take(n).enumerate().all(|(i, (address, owner, data))| {
            is_outage_pin(i) && airbag_guard::program_data::check_pinned(owner, address, data, &to_pin(pins[i])).is_ok()
        })
}

/// The pins a config being applied will hold: the proposed ones, except that a
/// pin is never moved back to an OLDER deploy slot of the same program and
/// ProgramData. A ProgramData's deploy slot only grows (every redeploy writes
/// the current slot), so an older slot can never match the live build again;
/// without this, a config queued before a `apply_repin` would undo the re-pin
/// when it applied and restart the outage (review O2).
pub fn merge_pins(current: &[PinParams; NUM_PINS], proposed: &[PinParams; NUM_PINS]) -> [PinParams; NUM_PINS] {
    let mut out = *proposed;
    for (o, c) in out.iter_mut().zip(current.iter()) {
        if o.program == c.program && o.program_data == c.program_data && o.slot < c.slot {
            o.slot = c.slot;
        }
    }
    out
}

/// Validate a `propose_repin` (review O2): `mask` names the pins to move, one
/// ProgramData account per set bit in ascending pin order is shown, each is the
/// pinned ProgramData (loader-owned) and its CURRENT deploy slot is the proposed
/// slot, strictly newer than the pinned one. The queue can therefore only
/// re-allowlist a build that is already live, of a program that is already
/// trusted. `observed` holds `(ProgramData address, owner, data)`. Returns the
/// ProgramData address per pin (default for unset bits).
pub fn check_repin(
    pins: &[PinParams; NUM_PINS],
    mask: u8,
    slots: &[u64; NUM_PINS],
    observed: &[([u8; 32], [u8; 32], &[u8])],
) -> core::result::Result<[Pubkey; NUM_PINS], RungsError> {
    if mask == 0 || (mask as usize) >> NUM_PINS != 0 {
        return Err(RungsError::RepinInvalid);
    }
    let set: Vec<usize> = (0..NUM_PINS).filter(|i| mask & (1u8 << i) != 0).collect();
    if observed.len() != set.len() {
        return Err(RungsError::RepinInvalid);
    }
    let mut out = [Pubkey::default(); NUM_PINS];
    for (&i, (address, owner, data)) in set.iter().zip(observed.iter()) {
        let pin = pins[i];
        if *address != pin.program_data.to_bytes() || *owner != ids::BPF_LOADER_UPGRADEABLE_ID {
            return Err(RungsError::PinAccountMismatch);
        }
        let live = airbag_guard::program_data::parse_header(data).map_err(|_| RungsError::RepinInvalid)?;
        if slots[i] <= pin.slot || live.slot != slots[i] {
            return Err(RungsError::RepinInvalid);
        }
        out[i] = pin.program_data;
    }
    Ok(out)
}

/// Apply a queued re-pin to `pins` (review O2). Refused as stale when a pin
/// it names now points at another ProgramData, or already holds this or a
/// newer slot (a config applied in between moved it).
pub fn apply_repin(pins: &mut [PinParams; NUM_PINS], mask: u8, slots: &[u64; NUM_PINS], program_data: &[Pubkey; NUM_PINS]) -> core::result::Result<(), RungsError> {
    let mut next = *pins;
    for i in (0..NUM_PINS).filter(|i| mask & (1u8 << i) != 0) {
        if next[i].program_data != program_data[i] || slots[i] <= next[i].slot {
            return Err(RungsError::RepinStale);
        }
        next[i].slot = slots[i];
    }
    *pins = next;
    Ok(())
}

/// Who may call `set_pause` with these values: the guardian and the admin may
/// pause, but only the admin may lift a pause that is on (PLAN.md "Pause
/// guardian: can pause sales and re-anchoring only"; `initialize_config` leaves
/// sales paused until the admin opens them). Before this, the guardian could
/// also resume sales the admin had stopped (review finding R4).
pub fn set_pause_allowed(is_admin: bool, is_guardian: bool, loosens: bool) -> bool {
    is_admin || (is_guardian && !loosens)
}

/// Mainnet defaults: receivers, pins and assets exactly as read by the spikes
/// (airbag_guard::ids). Size threshold $1,000; Phoenix tick values per NOTES.md §2.2.
pub fn default_config_params(admin: Pubkey, guardian: Pubkey, rung_factory: Pubkey) -> ConfigParams {
    let pk = |k: &[u8; 32]| Pubkey::new_from_array(*k);
    let pin = |p: ProgramPin| PinParams { program: pk(&p.program), program_data: pk(&p.program_data), slot: p.slot };
    let asset = |feed: [u8; 32], stream: [u8; 32], phoenix_id: u32, tick: u64| AssetConfig {
        enabled: true,
        pyth_feed_id: feed,
        chainlink_stream_id: stream,
        size_threshold: 1_000_000_000,
        phoenix_asset_id: phoenix_id,
        phoenix_tick_e8: tick,
    };
    ConfigParams {
        admin,
        guardian,
        rung_factory,
        timelock_s: 72 * 3_600,
        repin_delay_s: 24 * 3_600,
        pm_amm_slot: ids::PM_AMM_DEPLOY_SLOT,
        receivers: [pk(&ids::PYTH_RECEIVER_CORE), pk(&ids::PYTH_RECEIVER_PRO)],
        pins: [
            pin(ProgramPin::PYTH_RECEIVER_CORE),
            pin(ProgramPin::PYTH_RECEIVER_PRO),
            pin(ProgramPin::PYTH_WORMHOLE_CORE),
            pin(ProgramPin::PYTH_WORMHOLE_PRO),
            pin(ProgramPin::CHAINLINK_VERIFIER),
            pin(ProgramPin::HAWKEYE),
        ],
        assets: [
            // index = asset id: 0 SOL, 1 BTC, 2 ETH (Phoenix ids), 3 unused
            asset(ids::FEED_SOL_USD, ids::CL_STREAM_SOL_USD, 0, 1_000_000),
            asset(ids::FEED_BTC_USD, ids::CL_STREAM_BTC_USD, 1, 100_000_000),
            asset(ids::FEED_ETH_USD, ids::CL_STREAM_ETH_USD, 2, 10_000_000),
            AssetConfig::default(),
        ],
        policy: PolicyParams::DEFAULT,
    }
}

/// Neutral tables (m = 1, s = 1, anchor s = 1, λ = 10 %, g = $0.10, max Δz = 0.10,
/// horizon margin 10 % of each boundary, k margin 25 bps of log-price; format v2, the
/// launch k nodes and a horizon node inside each of these horizon buckets). Real
/// values come from the calibration (tables/launch-v2.json, docs/TABLES.md) and
/// go through `update_tables`.
pub fn neutral_tables() -> TablesParams {
    TablesParams {
        ewma_half_life_s: 6 * 3_600,
        horizon_bounds_s: [3_600, 86_400, 7 * 86_400, 400 * 86_400],
        k_bounds_e4: [5_000, 7_500, 10_000, 12_500, 15_000, 17_500, 20_000, u16::MAX],
        path_mult_e4: Box::new([[[[[10_000; NK]; NH]; NDIR]; NCLASS]; MAX_ASSETS]),
        smile_e4: Box::new([[[[[10_000; NK]; NH]; NDIR]; NCLASS]; MAX_ASSETS]),
        margin_bps: 1_000,
        gas_usdc: 100_000,
        max_dz_e4: 1_000,
        events: [EventWindow::default(); MAX_EVENTS],
        bucket_margin_bps: 1_000,
        k_margin_lp_bps: MIN_K_MARGIN_LP_BPS,
        k_nodes_e4: [3_600, 6_170, 8_690, 11_200, 13_710, 16_220, 18_730, 21_670],
        h_nodes_s: [1_800, 43_200, 4 * 86_400, 30 * 86_400],
        anchor_smile_e4: Box::new([[[[[10_000; NK]; NH]; NDIR]; NCLASS]; MAX_ASSETS]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args() -> CreateRungArgs {
        CreateRungArgs {
            asset: 1,
            direction: 0,
            barrier_e8: 5_800_000_000_000,
            end_ts: 2_000_000,
            market_id: 0x0000_9a3f_11c2_7e55,
            seed_price_bps: 500,
            name: "AIRBAG BTC<=58000 W48".into(),
            class: CLASS_COVER,
        }
    }

    #[test]
    fn id_matches_guard_constant() {
        assert_eq!(crate::ID.to_bytes(), ids::AIRBAG_RUNGS_ID);
    }

    #[test]
    fn create_args_validation() {
        let cfg = default_config_params(Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        let now = 2_000_000 - 7_200;
        assert!(validate_create(&args(), &cfg, now).is_ok());
        let bad = |f: fn(&mut CreateRungArgs)| {
            let mut a = args();
            f(&mut a);
            validate_create(&a, &cfg, now).map_err(|e| e as u32)
        };
        assert_eq!(bad(|a| a.market_id = 0), Err(RungsError::InvalidMarketId as u32));
        assert_eq!(bad(|a| a.market_id = 1 << 48), Err(RungsError::InvalidMarketId as u32));
        assert!(validate_create(&CreateRungArgs { market_id: (1 << 48) - 1, ..args() }, &cfg, now).is_ok(), "largest 48-bit id");
        assert_eq!(bad(|a| a.asset = 3), Err(RungsError::AssetNotEnabled as u32));
        assert_eq!(bad(|a| a.asset = 9), Err(RungsError::AssetNotEnabled as u32));
        assert!(validate_create(&CreateRungArgs { class: CLASS_LADDER, ..args() }, &cfg, now).is_ok());
        assert_eq!(bad(|a| a.class = 2), Err(RungsError::InvalidClass as u32));
        assert_eq!(bad(|a| a.direction = 2), Err(RungsError::InvalidDirection as u32));
        assert_eq!(bad(|a| a.barrier_e8 = 0), Err(RungsError::InvalidBarrier as u32));
        assert_eq!(bad(|a| a.seed_price_bps = 99), Err(RungsError::InvalidSeedPrice as u32));
        assert_eq!(bad(|a| a.seed_price_bps = 9_901), Err(RungsError::InvalidSeedPrice as u32));
        assert_eq!(bad(|a| a.end_ts = 2_000_000 - 7_200 + 3_599), Err(RungsError::InvalidDuration as u32));
        assert_eq!(bad(|a| a.name = String::new()), Err(RungsError::InvalidName as u32));
        assert_eq!(bad(|a| a.name = "x".repeat(65)), Err(RungsError::InvalidName as u32));
    }

    #[test]
    fn a_new_rung_joins_a_fixing_only_on_its_frozen_feeds() {
        let cfg = default_config_params(Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        let btc = cfg.assets[1];
        let (feed, stream) = (btc.pyth_feed_id, btc.chainlink_stream_id);
        assert!(fixing_feeds_match(0, &[0; 32], &[0; 32], &btc), "a new fixing takes the current feeds");
        assert!(fixing_feeds_match(2_000_000, &feed, &stream, &btc), "same feeds: the rung may join");
        let mut moved = btc;
        moved.pyth_feed_id = [0x42; 32];
        assert!(!fixing_feeds_match(2_000_000, &feed, &stream, &moved), "the Pyth feed changed since the fixing was created");
        let mut moved = btc;
        moved.chainlink_stream_id = [0x42; 32];
        assert!(!fixing_feeds_match(2_000_000, &feed, &stream, &moved), "the Chainlink stream changed");
        assert_eq!(RungsError::FixingFeedMismatch as u32, RungsError::InvalidClass as u32 + 1, "appended");
    }

    #[test]
    fn defaults_are_valid_and_cite_the_spikes() {
        let cfg = default_config_params(Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        assert!(validate_config(&cfg).is_ok());
        assert!(validate_tables(&neutral_tables()).is_ok());
        assert_eq!(cfg.pm_amm_slot, 457_158_853);
        assert_eq!(cfg.pins[PIN_PYTH_CORE].slot, 327_047_637);
        assert_eq!(cfg.pins[PIN_PYTH_PRO].slot, 417_825_260);
        assert_eq!(cfg.pins[PIN_CHAINLINK].slot, 306_675_177);
        assert_eq!(cfg.pins[PIN_HAWKEYE].slot, 466_314_629);
        let p = cfg.policy;
        assert_eq!((p.arm_delay_s, p.proof_grace_s, p.max_conf_bps_single, p.max_conf_bps_pair), (30, 3_600, 25, 200));
        assert_eq!(p.checkpoint_offsets_s, [0, 15, 30, 45, 60]);
        assert_eq!((p.min_dstar_bps, p.max_dstar_bps, p.min_time_to_expiry_s, p.final_lock_s), (100, 3_500, 600, 300));
        let mut broken = cfg;
        broken.policy.pair_max_sep_s = 0;
        assert_eq!(validate_config(&broken).map_err(|e| e as u32), Err(RungsError::InvalidParams as u32));
        // V2.19 S6: the band's top stays at or below D* 50 %
        let band = |max: u64| {
            let mut c = cfg;
            c.policy.max_dstar_bps = max;
            validate_config(&c).is_ok()
        };
        assert!(band(MAX_DSTAR_BPS) && band(3_500));
        assert!(!band(MAX_DSTAR_BPS + 1) && !band(10_000));
        assert_eq!(MAX_DSTAR_BPS, 5_000);
        // L2: every default pin's ProgramData is the loader PDA of its program
        // (this re-derives the six ProgramData addresses the spikes read from RPC)
        for (i, pin) in cfg.pins.iter().enumerate() {
            assert!(pin_well_formed(pin), "pin {i}: {:?}", pin.program);
        }
        // a pin pointing at another program's ProgramData is refused
        let mut swapped = cfg;
        swapped.pins[PIN_HAWKEYE].program_data = cfg.pins[PIN_CHAINLINK].program_data;
        assert!(validate_config(&swapped).is_err());
        // the receiver allowlist must match the receiver pins
        let mut stray = cfg;
        stray.receivers[1] = Pubkey::new_from_array(ids::PYTH_PUSH_ORACLE_PRO);
        assert!(validate_config(&stray).is_err());
        let mut t = neutral_tables();
        t.path_mult_e4[1][0][1][2][3] = 9_999; // m < 1 (BTC, other, up)
        assert_eq!(validate_tables(&t).map_err(|e| e as u32), Err(RungsError::InvalidParams as u32));
    }

    /// docs/TABLES.md V2.6: every `validate_tables` bound, at the bound (accepted)
    /// and one past it (refused).
    #[test]
    fn validate_tables_v2_bounds() {
        let ok = |t: &TablesParams| validate_tables(t).is_ok();
        let base = neutral_tables();
        assert!(ok(&base));
        let with = |f: &dyn Fn(&mut TablesParams)| {
            let mut t = neutral_tables();
            f(&mut t);
            t
        };
        // 1 half-life > 0
        assert!(ok(&with(&|t| t.ewma_half_life_s = 1)));
        assert!(!ok(&with(&|t| t.ewma_half_life_s = 0)));
        // 2 horizon bounds: strictly increasing, the first > 0 (nodes moved along, rule 13)
        let hb = |b: [u64; NH]| {
            with(&move |t| {
                t.horizon_bounds_s = b;
                t.h_nodes_s = [1, 2, 3, 4];
            })
        };
        assert!(ok(&hb([1, 2, 3, 4])));
        assert!(!ok(&hb([0, 2, 3, 4])));
        assert!(!ok(&hb([1, 2, 2, 4])));
        // 3 k bounds: strictly increasing, the first > 0, the last the sentinel 65,535 (V2.16)
        let kb = |b: [u16; NK]| {
            with(&move |t| {
                t.k_bounds_e4 = b;
                t.k_nodes_e4 = [1, 2, 3, 4, 5, 6, 7, 8];
            })
        };
        assert!(ok(&kb([1, 2, 3, 4, 5, 6, 7, u16::MAX])));
        assert!(!ok(&kb([0, 2, 3, 4, 5, 6, 7, u16::MAX])));
        assert!(!ok(&kb([1, 2, 3, 4, 5, 7, 7, u16::MAX])));
        assert!(!ok(&kb([1, 2, 3, 4, 5, 6, 8, 7])));
        assert!(!ok(&kb([1, 2, 3, 4, 5, 6, 7, u16::MAX - 1])), "no sentinel");
        assert!(!ok(&with(&|t| t.k_bounds_e4[NK - 1] = 40_000)), "no sentinel");
        // 4 m >= 1 in every cell, the unused asset and both classes included
        assert!(ok(&with(&|t| t.path_mult_e4[3][1][1][3][7] = 10_000)));
        assert!(!ok(&with(&|t| t.path_mult_e4[3][1][1][3][7] = 9_999)));
        assert!(!ok(&with(&|t| t.path_mult_e4[0][1][0][0][0] = 9_999)));
        // 5 s >= 1
        let flat = |v: u16| [[[[[v; NK]; NH]; NDIR]; NCLASS]; MAX_ASSETS];
        assert!(ok(&with(&|t| *t.smile_e4 = flat(1))));
        assert!(!ok(&with(&|t| *t.smile_e4 = flat(0))));
        // 6 k smoothness: 10_000·max <= 12_500·min between neighbouring k buckets
        assert!(ok(&with(&|t| t.smile_e4[2][1][0][1][4] = 12_500)));
        assert!(!ok(&with(&|t| t.smile_e4[2][1][0][1][4] = 12_501)));
        assert!(ok(&with(&|t| t.smile_e4[2][1][0][1][7] = 8_000)), "10_000 / 8_000 = 1.25");
        assert!(!ok(&with(&|t| t.smile_e4[2][1][0][1][7] = 7_999)));
        let row = [10_000, 12_500, 15_625, 19_531, 24_413, 30_516, 38_145, 47_681];
        assert!(ok(&with(&|t| {
            for h in 0..NH {
                t.smile_e4[1][0][1][h] = row;
            }
        })), "a 1.25-per-step ladder along k");
        // 7 horizon smoothness: 10_000·max <= 20_000·min between neighbouring horizons
        // (whole k rows, so the k rule holds)
        assert!(ok(&with(&|t| t.smile_e4[0][0][1][3] = [20_000; NK])));
        assert!(!ok(&with(&|t| t.smile_e4[0][0][1][3] = [20_001; NK])));
        assert!(ok(&with(&|t| t.smile_e4[0][0][1][0] = [5_000; NK])));
        assert!(!ok(&with(&|t| t.smile_e4[0][0][1][0] = [4_999; NK])));
        assert!(!ok(&with(&|t| t.smile_e4[3][1][1][2] = [20_001; NK])), "the unused asset too");
        // 8 max Δz > 0
        assert!(ok(&with(&|t| t.max_dz_e4 = 1)));
        assert!(!ok(&with(&|t| t.max_dz_e4 = 0)));
        // 9 horizon margin <= 50 %
        assert!(ok(&with(&|t| t.bucket_margin_bps = MAX_BUCKET_MARGIN_BPS)));
        assert!(!ok(&with(&|t| t.bucket_margin_bps = MAX_BUCKET_MARGIN_BPS + 1)));
        // 10 25 <= k margin <= 1_000 bps of log-price (V2.13)
        assert!(ok(&with(&|t| t.k_margin_lp_bps = 27)));
        assert!(ok(&with(&|t| t.k_margin_lp_bps = 1_000)));
        assert!(!ok(&with(&|t| t.k_margin_lp_bps = 26)));
        assert!(!ok(&with(&|t| t.k_margin_lp_bps = 25)));
        assert!(!ok(&with(&|t| t.k_margin_lp_bps = 1_001)));
        assert_eq!((MIN_K_MARGIN_LP_BPS, MAX_K_MARGIN_LP_BPS), (27, 1_000));
        // 11 the anchor grid: s >= 1 and the smile smoothness of rules 6 and 7 (V2.12)
        assert!(ok(&with(&|t| *t.anchor_smile_e4 = flat(1))));
        assert!(!ok(&with(&|t| *t.anchor_smile_e4 = flat(0))));
        assert!(ok(&with(&|t| t.anchor_smile_e4[3][1][1][2][4] = 12_500)), "the unused asset too");
        assert!(!ok(&with(&|t| t.anchor_smile_e4[3][1][1][2][4] = 12_501)));
        assert!(ok(&with(&|t| t.anchor_smile_e4[0][0][1][3] = [20_000; NK])));
        assert!(!ok(&with(&|t| t.anchor_smile_e4[0][0][1][3] = [20_001; NK])));
        // 12 k nodes: each strictly above its bucket's lower bound and at most its upper bound
        let k_lo = base.k_bounds_e4;
        assert!(ok(&with(&|t| t.k_nodes_e4[0] = 1)));
        assert!(!ok(&with(&|t| t.k_nodes_e4[0] = 0)));
        assert!(ok(&with(&|t| t.k_nodes_e4[3] = k_lo[3])));
        assert!(!ok(&with(&|t| t.k_nodes_e4[3] = k_lo[3] + 1)));
        assert!(ok(&with(&|t| t.k_nodes_e4[3] = k_lo[2] + 1)));
        assert!(!ok(&with(&|t| t.k_nodes_e4[3] = k_lo[2])));
        assert!(ok(&with(&|t| t.k_nodes_e4[NK - 1] = u16::MAX)));
        // 13 horizon nodes: the same rule on the horizon buckets
        let h_b = base.horizon_bounds_s;
        assert!(ok(&with(&|t| t.h_nodes_s[0] = 1)));
        assert!(!ok(&with(&|t| t.h_nodes_s[0] = 0)));
        assert!(ok(&with(&|t| t.h_nodes_s[2] = h_b[2] as u32)));
        assert!(!ok(&with(&|t| t.h_nodes_s[2] = h_b[2] as u32 + 1)));
        assert!(ok(&with(&|t| t.h_nodes_s[2] = h_b[1] as u32 + 1)));
        assert!(!ok(&with(&|t| t.h_nodes_s[2] = h_b[1] as u32)));
        // 16 m steps along k: 10_000·max <= 15_000·min (V2.14); m >= 1 stays rule 4
        assert!(ok(&with(&|t| t.path_mult_e4[1][1][0][2][5] = 15_000)));
        assert!(!ok(&with(&|t| t.path_mult_e4[1][1][0][2][5] = 15_001)));
        assert!(ok(&with(&|t| t.path_mult_e4[3][0][1][0][7] = 15_000)), "the last bucket, the unused asset");
        assert!(!ok(&with(&|t| t.path_mult_e4[3][0][1][0][7] = 15_001)));
        assert!(ok(&with(&|t| t.path_mult_e4[0][0][0][0] = [10_000, 15_000, 22_500, 33_750, 50_625, 50_625, 50_625, 50_625])));
        assert!(ok(&with(&|t| t.path_mult_e4[0][0][0][1] = [60_000; NK])), "no step rule along the horizon");
        assert_eq!(MAX_M_STEP_K_E4, 15_000);
    }

    /// tables/launch-v2.json as `TablesParams` (the Codama field names of V2.1).
    fn launch_v2() -> (TablesParams, Vec<u8>) {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tables/launch-v2.json");
        let doc: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let p = &doc["params"];
        let n = |v: &serde_json::Value| v.as_u64().unwrap();
        let mut t = neutral_tables();
        t.ewma_half_life_s = p["ewmaHalfLifeS"].as_i64().unwrap();
        for i in 0..NH {
            t.horizon_bounds_s[i] = n(&p["horizonBoundsS"][i]);
        }
        for i in 0..NK {
            t.k_bounds_e4[i] = n(&p["kBoundsE4"][i]) as u16;
        }
        for a in 0..MAX_ASSETS {
            for c in 0..NCLASS {
                for d in 0..NDIR {
                    for h in 0..NH {
                        for k in 0..NK {
                            t.path_mult_e4[a][c][d][h][k] = n(&p["pathMultE4"][a][c][d][h][k]) as u16;
                            t.smile_e4[a][c][d][h][k] = n(&p["smileE4"][a][c][d][h][k]) as u16;
                        }
                    }
                }
            }
        }
        t.margin_bps = n(&p["marginBps"]) as u16;
        t.gas_usdc = n(&p["gasUsdc"]);
        t.max_dz_e4 = n(&p["maxDzE4"]) as u16;
        for (i, e) in p["events"].as_array().unwrap().iter().enumerate() {
            t.events[i] = EventWindow { ts: e["ts"].as_i64().unwrap(), asset_mask: n(&e["assetMask"]) as u8, addon_bps: n(&e["addonBps"]) as u16 };
        }
        t.bucket_margin_bps = n(&p["bucketMarginBps"]) as u16;
        t.k_margin_lp_bps = n(&p["kMarginLpBps"]) as u16;
        for i in 0..NK {
            t.k_nodes_e4[i] = n(&p["kNodesE4"][i]) as u16;
        }
        for i in 0..NH {
            t.h_nodes_s[i] = n(&p["hNodesS"][i]) as u32;
        }
        for a in 0..MAX_ASSETS {
            for c in 0..NCLASS {
                for d in 0..NDIR {
                    for h in 0..NH {
                        for k in 0..NK {
                            t.anchor_smile_e4[a][c][d][h][k] = n(&p["anchorSmileE4"][a][c][d][h][k]) as u16;
                        }
                    }
                }
            }
        }
        let hash = doc["provenance"]["params_borsh_sha256"].as_str().unwrap().to_string();
        (t, hash.into_bytes())
    }

    /// docs/TABLES.md V2.8: the lookup half of the golden vectors (class, horizon and
    /// k ranges, entry) from launch-v2, with the k keys of the case; the Borsh bytes
    /// hash to the provenance's `params_borsh_sha256`. The keys, σ_eff, D* and anchor z
    /// are checked bit for bit in `airbag_guard` (`pricing::tests::golden_v2_keys_and_dstar`).
    #[test]
    fn golden_v2_lookup() {
        let (t, hash_hex) = launch_v2();
        assert!(validate_tables(&t).is_ok());
        let mut bytes = Vec::new();
        t.serialize(&mut bytes).unwrap();
        assert_eq!(bytes.len(), TablesParams::INIT_SPACE);
        let hex: String = stage_hash(&bytes).iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex.as_bytes(), &hash_hex[..], "launch-v2 params hash");
        // V2.2: [0][0][0][0][1] is the u16 at offset 58; [1][0][0][0][0] at 56 + 256
        assert_eq!(u16::from_le_bytes([bytes[58], bytes[59]]), t.path_mult_e4[0][0][0][0][1]);
        assert_eq!(u16::from_le_bytes([bytes[312], bytes[313]]), t.path_mult_e4[1][0][0][0][0]);
        assert_eq!(u16::from_le_bytes([bytes[1_080], bytes[1_081]]), t.smile_e4[0][0][0][0][0]);
        assert_eq!(u16::from_le_bytes([bytes[2_206], bytes[2_207]]), t.k_margin_lp_bps);
        // V2.12: the k nodes at 2,208, the horizon nodes at 2,224, the anchor grid at 2,240
        assert_eq!(u16::from_le_bytes([bytes[2_208], bytes[2_209]]), t.k_nodes_e4[0]);
        assert_eq!(u32::from_le_bytes([bytes[2_224], bytes[2_225], bytes[2_226], bytes[2_227]]), t.h_nodes_s[0]);
        assert_eq!(u16::from_le_bytes([bytes[2_240], bytes[2_241]]), t.anchor_smile_e4[0][0][0][0][0]);
        assert_eq!(u16::from_le_bytes([bytes[3_262], bytes[3_263]]), t.anchor_smile_e4[3][1][1][3][7]);
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tables/launch-v2.golden.json");
        let doc: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let num = |v: &serde_json::Value| -> i64 {
            match v {
                serde_json::Value::String(s) => s.parse().unwrap(),
                other => other.as_i64().unwrap(),
            }
        };
        let cases = doc["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 19);
        for c in cases {
            let (i, e) = (&c["inputs"], &c["expected"]);
            let name = c["name"].as_str().unwrap();
            let (asset, dir) = (num(&i["asset"]) as u8, num(&i["direction"]) as u8);
            let end_ts = num(&i["end_ts"]);
            let tau = end_ts - num(&i["now"]);
            let class = rung_class(end_ts, num(&i["created_at"]));
            assert_eq!(class as i64, num(&e["class"]), "{name}: class");
            let (lo, hi) = (num(&e["k_lo_e4"]) as u64, num(&e["k_hi_e4"]) as u64);
            let hr = bucket_range(tau as u64, &t.horizon_bounds_s, t.bucket_margin_bps);
            assert_eq!([hr.0 as i64, hr.1 as i64], [num(&e["horizon_range"][0]), num(&e["horizon_range"][1])], "{name}: horizon range");
            let kr = (k_bucket(lo, &t.k_bounds_e4), k_bucket(hi, &t.k_bounds_e4));
            assert_eq!([kr.0 as i64, kr.1 as i64], [num(&e["k_range"][0]), num(&e["k_range"][1])], "{name}: k range");
            let (m, s) = table_entry(&t, asset, class, dir, tau, lo, hi).unwrap();
            assert_eq!((m as i64, s as i64), (num(&e["m_e4"]), num(&e["s_e4"])), "{name}: entry");
            // V2.19 S1: the to-Monday entry a Monday-ending OTHER rung's premium also considers
            let (f, alt) = premium_entries(&t, asset, class, dir, end_ts, tau, lo, hi).unwrap();
            assert_eq!(f, (m, s));
            assert_eq!(premium_alt_class(class, end_ts, tau, t.bucket_margin_bps).map(|c| c as i64), e["premium_alt_class"].as_i64(), "{name}: alt class");
            assert_eq!(alt.map(|a| (a.0 as i64, a.1 as i64)), e["alt_m_e4"].as_i64().map(|m| (m, e["alt_s_e4"].as_i64().unwrap())), "{name}: alt entry");
            // V2.12: the anchor's smile at the print's own k
            let sa = anchor_smile(&t, asset, class, dir, tau, num(&e["k_e4"]) as u64).unwrap();
            assert_eq!(sa as i64, num(&e["s_anchor_e4"]), "{name}: anchor smile");
        }
    }

    /// V2.3 and V2.16: the class is to-Monday exactly at Monday 00:00 UTC, for a window
    /// (end − creation) of at most 8 d.
    #[test]
    fn rung_class_is_monday_midnight() {
        let day = 86_400i64;
        // 2026-11-30, 2026-12-28 and 2027-01-04 00:00 UTC are Mondays; a Friday-evening creation
        for monday in [1_795_996_800i64, 1_798_416_000, 1_799_020_800] {
            let fri = monday - 2 * day - 4 * 3_600;
            assert_eq!(rung_class(monday, fri), CLASS_TO_MONDAY, "{monday}");
            assert_eq!(rung_class(monday - 1, fri), CLASS_OTHER);
            assert_eq!(rung_class(monday + 1, fri), CLASS_OTHER);
            assert_eq!(rung_class(monday + day, fri), CLASS_OTHER, "Tuesday");
            assert_eq!(rung_class(monday + 7 * day, monday + 4 * day), CLASS_TO_MONDAY, "a week later");
            // the window: at most 691,200 s (8 d), from the frozen creation time
            assert_eq!(CLASS_WINDOW_MAX_S, 8 * day);
            assert_eq!(rung_class(monday, monday - 8 * day), CLASS_TO_MONDAY, "exactly 8 d");
            assert_eq!(rung_class(monday, monday - 8 * day - 1), CLASS_OTHER, "8 d + 1 s");
            assert_eq!(rung_class(monday + 7 * day, fri), CLASS_OTHER, "a ladder rung created 9+ d before");
            assert_eq!(rung_class(monday, monday), CLASS_TO_MONDAY, "a zero window");
            assert_eq!(rung_class(monday, monday + 10), CLASS_TO_MONDAY, "creation after the end (refused elsewhere)");
        }
        // the year-end Friday 2027-01-01 00:00 UTC
        assert_eq!(rung_class(1_798_761_600, 1_798_761_600 - day), CLASS_OTHER);
        // 1970-01-05 was the first Monday after the epoch (a Thursday); before it too
        assert_eq!(rung_class(345_600, 0), CLASS_TO_MONDAY);
        assert_eq!(rung_class(345_600 - 604_800, 345_600 - 604_800 - day), CLASS_TO_MONDAY);
        assert_eq!(rung_class(0, -day), CLASS_OTHER);
        // no overflow at the extremes
        assert_eq!(rung_class(345_600, i64::MIN), CLASS_OTHER);
        assert_eq!(rung_class(i64::MAX, 0), CLASS_OTHER);
    }

    /// V2.18, V2.19 S3: the first tables version waits min(timelock, 1 h) (immediate at a zero
    /// timelock); every later one, and any version staged before the first activation but
    /// activated after it, waits the timelock.
    #[test]
    fn first_tables_activate_at_once_later_ones_wait() {
        let (t0, lock) = (1_000_000i64, 72 * 3_600i64);
        assert_eq!(FIRST_TABLES_DELAY_S, 3_600);
        assert_eq!(tables_eta(0, t0, lock).unwrap(), t0 + 3_600);
        assert_eq!(tables_eta(0, t0, 0).unwrap(), t0, "devnet (timelock 0) stays immediate");
        assert_eq!(tables_eta(0, t0, 600).unwrap(), t0 + 600);
        assert!(tables_eta(0, t0, -1).is_err());
        assert_eq!(tables_eta(1, t0, lock).unwrap(), t0 + lock);
        assert!(tables_eta(1, t0, -1).is_err());
        // the first activation: the recorded ETA
        assert_eq!(tables_activation_eta(0, t0 + 3_600, t0, lock).unwrap(), t0 + 3_600);
        // v2 staged while nothing was active (short ETA), activated after v1: staged_at + lock (S4)
        assert_eq!(tables_activation_eta(1, t0 + 3_600, t0, lock).unwrap(), t0 + lock);
        assert_eq!(tables_activation_eta(1, t0, t0, lock).unwrap(), t0 + lock);
        // a normally staged later version: its own ETA (= staged_at + lock)
        assert_eq!(tables_activation_eta(1, t0 + lock, t0, lock).unwrap(), t0 + lock);
        // a later, longer timelock does not shorten a recorded ETA; a shorter one does not lengthen it past it
        assert_eq!(tables_activation_eta(1, t0 + lock, t0, 2 * lock).unwrap(), t0 + 2 * lock);
        assert_eq!(tables_activation_eta(1, t0 + lock, t0, 0).unwrap(), t0 + lock);
    }

    /// V2.19 S1: a Monday-00:00 rung of class OTHER also prices the to-Monday entry in its
    /// last 8 d (+ the horizon margin); a to-Monday rung, another end, or an earlier time do not.
    #[test]
    fn premium_alt_class_for_monday_ends_in_their_last_days() {
        let day = 86_400i64;
        let monday = 1_796_601_600i64; // 2026-12-07 00:00 UTC
        assert_eq!(monday.rem_euclid(604_800), 345_600);
        let w = CLASS_WINDOW_MAX_S + CLASS_WINDOW_MAX_S / 10; // 10 % margin, exact here
        assert_eq!(premium_alt_class(CLASS_OTHER, monday, w, 1_000), Some(CLASS_TO_MONDAY));
        assert_eq!(premium_alt_class(CLASS_OTHER, monday, w + 1, 1_000), None);
        assert_eq!(premium_alt_class(CLASS_OTHER, monday, 2 * 3_600, 1_000), Some(CLASS_TO_MONDAY));
        assert_eq!(premium_alt_class(CLASS_OTHER, monday, CLASS_WINDOW_MAX_S, 0), Some(CLASS_TO_MONDAY));
        assert_eq!(premium_alt_class(CLASS_OTHER, monday, CLASS_WINDOW_MAX_S + 1, 0), None);
        // div_ceil: 691,200 × 1 bps = 69.12 → 70 s
        assert_eq!(premium_alt_class(CLASS_OTHER, monday, CLASS_WINDOW_MAX_S + 70, 1), Some(CLASS_TO_MONDAY));
        assert_eq!(premium_alt_class(CLASS_OTHER, monday, CLASS_WINDOW_MAX_S + 71, 1), None);
        assert_eq!(premium_alt_class(CLASS_TO_MONDAY, monday, day, 1_000), None, "already to-Monday");
        assert_eq!(premium_alt_class(CLASS_OTHER, monday + 1, day, 1_000), None, "not Monday 00:00");
        assert_eq!(premium_alt_class(CLASS_OTHER, monday - day * 3, day, 1_000), None, "a Friday end");
        // the entries: the to-Monday one only when the rule applies
        let mut t = neutral_tables();
        t.path_mult_e4[1][1][0] = [[20_100; NK]; NH];
        let (f, alt) = premium_entries(&t, 1, CLASS_OTHER, 0, monday, 2 * 3_600, 11_000, 11_500).unwrap();
        assert_eq!(f, table_entry(&t, 1, CLASS_OTHER, 0, 2 * 3_600, 11_000, 11_500).unwrap());
        assert_eq!(alt, Some((20_100, table_entry(&t, 1, CLASS_TO_MONDAY, 0, 2 * 3_600, 11_000, 11_500).unwrap().1)));
        assert_eq!(premium_entries(&t, 1, CLASS_TO_MONDAY, 0, monday, 2 * 3_600, 11_000, 11_500).unwrap().1, None);
        assert_eq!(premium_entries(&t, 1, CLASS_OTHER, 0, monday + 1, 2 * 3_600, 11_000, 11_500).unwrap().1, None);
        assert!(premium_entries(&t, 4, CLASS_OTHER, 0, monday, 2 * 3_600, 11_000, 11_500).is_none());
    }

    /// V2.19 S5: the gate caps the staleness even when the config does not.
    #[test]
    fn buy_staleness_is_capped_at_the_gate() {
        let mut p = PolicyParams::DEFAULT;
        assert_eq!(buy_max_staleness_s(&p), 8);
        p.buy_max_staleness_s = 60;
        assert_eq!(buy_max_staleness_s(&p), MAX_BUY_STALENESS_S);
        p.buy_max_staleness_s = 5;
        assert_eq!(buy_max_staleness_s(&p), 5);
    }

    /// V2.12: the anchor smile is bilinear between the nodes, flat beyond them, integer,
    /// rounded half up, and exact at the nodes.
    #[test]
    fn anchor_smile_interpolates_between_nodes() {
        let mut t = neutral_tables();
        t.k_nodes_e4 = [3_600, 6_170, 8_690, 11_200, 13_710, 16_220, 18_730, 21_670];
        t.h_nodes_s = [1_800, 43_200, 345_600, 2_592_000];
        for (h, row) in t.anchor_smile_e4[1][0][1].iter_mut().enumerate() {
            for (k, v) in row.iter_mut().enumerate() {
                *v = 9_000 + 100 * k as u16 + 1_000 * h as u16;
            }
        }
        let a = |tau: i64, k: u64| anchor_smile(&t, 1, 0, 1, tau, k).unwrap();
        // at the nodes
        for h in 0..NH {
            for k in 0..NK {
                assert_eq!(a(t.h_nodes_s[h] as i64, t.k_nodes_e4[k] as u64), 9_000 + 100 * k as u16 + 1_000 * h as u16);
            }
        }
        // flat beyond the end nodes (both axes, a saturated key, a negative τ)
        assert_eq!(a(0, 0), 9_000);
        assert_eq!(a(-5, 1), 9_000);
        assert_eq!(a(1_800, u64::MAX), 9_700);
        assert_eq!(a(i64::MAX, u64::MAX), 12_700);
        // halfway in k: (9_000 + 9_100) / 2
        assert_eq!(a(1_800, (3_600 + 6_170) / 2), 9_050);
        // a third of the way: 9_000 + 100·(857/2570) = 9_033.3 -> 9_033
        assert_eq!(a(1_800, 3_600 + 857), 9_033);
        // rounding half up: neighbours 1 apart, exactly halfway -> 9_000.5 -> 9_001
        let mut u = t.clone();
        u.anchor_smile_e4[1][0][1][0][1] = 9_001;
        assert_eq!(anchor_smile(&u, 1, 0, 1, 1_800, 3_600 + 1_285), Some(9_001));
        assert_eq!(anchor_smile(&u, 1, 0, 1, 1_800, 3_600 + 1_284), Some(9_000));
        // a point inside both axes: τ halfway between 43,200 and 345,600 and k halfway between
        // nodes 2 and 3 -> 9_000 + 250 + 1_500 = 10_750
        assert_eq!(a((43_200 + 345_600) / 2, (8_690 + 11_200) / 2 + 1), 10_750);
        // other cells of the grid are untouched by this (asset, class, direction)
        assert_eq!(anchor_smile(&t, 1, 0, 0, 43_200, 8_690), Some(10_000));
        assert_eq!(anchor_smile(&t, 4, 0, 0, 43_200, 8_690), None);
        assert_eq!(anchor_smile(&t, 0, 2, 0, 43_200, 8_690), None);
        assert_eq!(anchor_smile(&t, 0, 0, 2, 43_200, 8_690), None);
        // bounded by the grid: never above the largest or below the smallest corner
        for tau in [1_801i64, 9_999, 100_000, 1_000_000] {
            for k in [3_601u64, 7_000, 12_345, 20_000] {
                let v = a(tau, k);
                assert!((9_000..=12_700).contains(&v), "{tau} {k} {v}");
            }
        }
    }

    #[test]
    fn table_and_event_lookups() {
        let mut t = neutral_tables();
        let (other, monday) = (CLASS_OTHER, CLASS_TO_MONDAY);
        t.path_mult_e4[1][0][0][2][1] = 14_000; // BTC other down, 1–7 days, k 0.5–0.75
        t.path_mult_e4[1][0][1][2][1] = 10_500; // BTC other up, same bucket (M3: priced separately)
        t.path_mult_e4[1][1][0][2][1] = 19_000; // BTC to-Monday down, same bucket
        t.smile_e4[1][1][0][2][1] = 8_500;
        assert_eq!(table_entry(&t, 1, other, 0, 2 * 86_400, 6_000, 6_100), Some((14_000, 10_000)));
        assert_eq!(table_entry(&t, 1, other, 1, 2 * 86_400, 6_000, 6_100), Some((10_500, 10_000)));
        assert_eq!(table_entry(&t, 1, monday, 0, 2 * 86_400, 6_000, 6_100), Some((19_000, 8_500)), "the class axis");
        assert_eq!(table_entry(&t, 1, other, 0, 2 * 86_400, 8_000, 8_100), Some((10_000, 10_000)));
        // V2.5: the k range [k_lo, k_hi] spans a boundary → the dearer entry of both
        // buckets, m and s maximised independently
        t.smile_e4[1][0][0][2][2] = 11_000;
        assert_eq!(table_entry(&t, 1, other, 0, 2 * 86_400, 7_450, 7_550), Some((14_000, 11_000)));
        assert_eq!(table_entry(&t, 1, other, 0, 2 * 86_400, 7_500, 7_500), Some((14_000, 10_000)), "the bound is in its own bucket");
        assert_eq!(table_entry(&t, 1, other, 0, 2 * 86_400, 7_501, 7_600), Some((10_000, 11_000)), "past the bound by more than the margin");
        assert_eq!(table_entry(&t, 1, other, 0, 2 * 86_400, 7_600, 7_450), Some((14_000, 11_000)), "order-insensitive");
        // keys above the sentinel fall in the last bucket
        t.path_mult_e4[1][0][0][2][7] = 30_000;
        assert_eq!(table_entry(&t, 1, other, 0, 2 * 86_400, u64::MAX, u64::MAX), Some((30_000, 10_000)));
        assert_eq!(table_entry(&t, 1, other, 0, 2 * 86_400, 65_535, 1 << 40), Some((30_000, 10_000)));
        assert_eq!(k_bucket(0, &t.k_bounds_e4), 0);
        assert_eq!(k_bucket(5_000, &t.k_bounds_e4), 0);
        assert_eq!(k_bucket(5_001, &t.k_bounds_e4), 1);
        assert_eq!(k_bucket(20_001, &t.k_bounds_e4), 7);
        // the horizon axis keeps its rule: 1 h–1 d is dearer than 1–7 d
        t.path_mult_e4[1][0][0][1][1] = 16_000;
        t.smile_e4[1][0][0][1][1] = 11_000;
        let k = (6_000, 6_100);
        assert_eq!(table_entry(&t, 1, other, 0, 86_400 + 3_600, k.0, k.1), Some((16_000, 11_000)), "the second after the boundary");
        assert_eq!(table_entry(&t, 1, other, 0, 86_400 + 8_640, k.0, k.1), Some((16_000, 11_000)));
        assert_eq!(table_entry(&t, 1, other, 0, 86_400 + 8_641, k.0, k.1), Some((14_000, 10_000)));
        assert_eq!(table_entry(&t, 1, other, 0, 86_400 - 5_000, k.0, k.1), Some((16_000, 11_000)), "the dearer bucket keeps its own entry");
        // margin 0: the plain step lookup
        let mut t0 = t.clone();
        t0.bucket_margin_bps = 0;
        assert_eq!(table_entry(&t0, 1, other, 0, 86_400 + 1, k.0, k.1), Some((14_000, 10_000)));
        assert_eq!(bucket_range(5, &[10, 20, 30], 0), (0, 0));
        assert_eq!(bucket_range(11, &[10, 20, 30], 1_000), (0, 1));
        assert_eq!(bucket_range(18, &[10, 20, 30], 1_000), (1, 2));
        assert_eq!(bucket_range(99, &[10, 20, 30], 5_000), (2, 2), "above the last bound");
        assert_eq!(table_entry(&t, 4, other, 0, 1, 1, 1), None);
        assert_eq!(table_entry(&t, 1, 2, 0, 1, 1, 1), None, "no third class");
        assert_eq!(table_entry(&t, 1, other, 2, 1, 1, 1), None, "no third direction");
        t.events[0] = EventWindow { ts: 10_000, asset_mask: 0b010, addon_bps: 50 };
        t.events[1] = EventWindow { ts: 20_000, asset_mask: 0b011, addon_bps: 80 };
        assert!(event_lock_active(&t, 1, 10_300, 300));
        assert!(!event_lock_active(&t, 1, 10_301, 300));
        assert!(!event_lock_active(&t, 0, 10_000, 300), "event 0 is BTC-only");
        assert_eq!(event_addon_bps(&t, 1, 5_000, 30_000), 80);
        assert_eq!(event_addon_bps(&t, 1, 5_000, 15_000), 50);
        assert_eq!(event_addon_bps(&t, 2, 5_000, 30_000), 0);
        // an extreme timestamp in the table must not overflow (it would abort every buy)
        t.events[2] = EventWindow { ts: i64::MIN, asset_mask: 0xff, addon_bps: 1 };
        assert!(!event_lock_active(&t, 0, i64::MAX, 300));
    }

    #[test]
    fn stale_or_unsampled_vol_blocks_pricing() {
        let mut v = VolState {
            asset: 0,
            var_bits: 1,
            last_price: 0,
            last_exponent: 0,
            last_publish_time: 0,
            samples: 0,
            last_return_sigmas_e4: 0,
            bump: 0,
            last_grid_ts: 0,
        };
        let max = PolicyParams::DEFAULT.vol_max_staleness_s;
        assert!(!v.fresh(10_000, max), "never sampled: no sales on the seed σ alone");
        v.samples = 3;
        v.last_publish_time = 10_000;
        assert!(v.fresh(10_000 + max, max));
        assert!(!v.fresh(10_001 + max, max));
        let mut cfg = default_config_params(Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        cfg.policy.vol_max_staleness_s = 0;
        assert!(validate_config(&cfg).is_err());
    }

    #[test]
    fn only_lifting_a_pause_needs_a_fresh_transaction() {
        // (sales now, reanchor now) -> (sales new, reanchor new)
        assert!(!pause_loosens(false, false, true, true), "pausing may be pre-signed");
        assert!(!pause_loosens(true, true, true, true));
        assert!(pause_loosens(true, false, false, false), "resuming sales");
        assert!(pause_loosens(false, true, false, false), "resuming re-anchoring");
        assert!(pause_loosens(true, true, true, false));
    }

    #[test]
    fn only_pyth_dependencies_can_start_an_outage() {
        assert!(is_outage_pin(PIN_PYTH_CORE) && is_outage_pin(PIN_PYTH_PRO));
        assert!(is_outage_pin(PIN_WORMHOLE_CORE) && is_outage_pin(PIN_WORMHOLE_PRO));
        assert!(!is_outage_pin(PIN_CHAINLINK), "a Chainlink redeploy must not stop Pyth payouts");
        assert!(!is_outage_pin(PIN_HAWKEYE), "a Hawkeye redeploy only degrades attached mode");
    }

    #[test]
    fn receiver_pins_resolve_by_owner() {
        let cfg = default_config_params(Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        let core = Pubkey::new_from_array(ids::PYTH_RECEIVER_CORE);
        let pro = Pubkey::new_from_array(ids::PYTH_RECEIVER_PRO);
        assert_eq!(receiver_pin(&cfg, &core).unwrap().slot, 327_047_637);
        assert_eq!(receiver_pin(&cfg, &pro).unwrap().slot, 417_825_260);
        assert!(receiver_pin(&cfg, &Pubkey::new_from_array(ids::PYTH_PUSH_ORACLE_CORE)).is_none());
    }

    /// R1: a print is checked against its receiver AND the Wormhole receiver
    /// that receiver verifies with (NOTES.md §1.1: each receiver config names
    /// its own Wormhole receiver).
    #[test]
    fn print_pins_pair_each_receiver_with_its_wormhole_receiver() {
        let cfg = default_config_params(Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        let core = Pubkey::new_from_array(ids::PYTH_RECEIVER_CORE);
        let pro = Pubkey::new_from_array(ids::PYTH_RECEIVER_PRO);
        let (r, w) = print_pins(&cfg, &core).unwrap();
        assert_eq!((r.program, w.program), (ids::PYTH_RECEIVER_CORE, ids::PYTH_WORMHOLE_CORE));
        assert_eq!(w.slot, 441_901_675, "Wormhole Core, redeployed by the 2026-08-26 router migration");
        let (r, w) = print_pins(&cfg, &pro).unwrap();
        assert_eq!((r.program, w.program), (ids::PYTH_RECEIVER_PRO, ids::PYTH_WORMHOLE_PRO));
        assert_eq!(w.slot, 417_825_233);
        assert!(print_pins(&cfg, &Pubkey::new_from_array(ids::PYTH_WORMHOLE_CORE)).is_none(), "a Wormhole receiver is not a print owner");
    }

    /// R2: an outage ends only when the applied config pins every live
    /// Pyth-path build.
    #[test]
    fn an_outage_ends_only_on_a_matching_repin() {
        use airbag_guard::program_data::{encode_header, ProgramDataHeader};
        type Observed = Vec<([u8; 32], [u8; 32], Vec<u8>)>;
        let cfg = default_config_params(Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        let loader = ids::BPF_LOADER_UPGRADEABLE_ID;
        let image = |slot: u64| encode_header(&ProgramDataHeader { slot, upgrade_authority: None }).to_vec();
        let live: Observed = (0..4).map(|i| (cfg.pins[i].program_data.to_bytes(), loader, image(cfg.pins[i].slot))).collect();
        let check = |v: &Observed| {
            let r: Vec<([u8; 32], [u8; 32], &[u8])> = v.iter().map(|(a, o, d)| (*a, *o, d.as_slice())).collect();
            outage_repinned(&cfg.pins, &r)
        };
        assert!(check(&live), "all four pins match the live builds");
        // Wormhole Core redeployed again and the applied config did not re-pin it
        let mut moved = live.clone();
        moved[PIN_WORMHOLE_CORE].2 = image(cfg.pins[PIN_WORMHOLE_CORE].slot + 1);
        assert!(!check(&moved));
        // accounts missing, out of order, or not owned by the loader
        assert!(!check(&live[..3].to_vec()));
        let mut swapped = live.clone();
        swapped.swap(0, 1);
        assert!(!check(&swapped));
        let mut forged = live.clone();
        forged[2].1 = [9; 32];
        assert!(!check(&forged));
    }

    /// O5: the admin is part of the timelocked params (rotatable through the
    /// 72 h queue) and can never be the default key.
    #[test]
    fn admin_is_a_timelocked_param() {
        let admin = Pubkey::new_unique();
        let cfg = default_config_params(admin, Pubkey::new_unique(), Pubkey::new_unique());
        assert_eq!(cfg.admin, admin);
        assert!(validate_config(&cfg).is_ok());
        assert!(validate_config(&ConfigParams { admin: Pubkey::default(), ..cfg }).is_err());
        let rotated = ConfigParams { admin: Pubkey::new_unique(), ..cfg };
        assert!(validate_config(&rotated).is_ok(), "a new Squads vault is a valid proposal");
    }

    /// O3: the config timelock has a compile-time floor of 72 h on mainnet
    /// builds (relaxed to 0 only by the `devnet` feature); O2: the re-pin delay
    /// has a 24 h floor and never exceeds the timelock.
    #[test]
    fn timelock_and_repin_delay_floors() {
        let cfg = default_config_params(Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        assert_eq!((cfg.timelock_s, cfg.repin_delay_s), (72 * 3_600, 24 * 3_600));
        let with = |timelock_s: i64, repin_delay_s: i64| validate_config(&ConfigParams { timelock_s, repin_delay_s, ..cfg }).is_ok();
        if cfg!(feature = "devnet") {
            assert_eq!((MIN_TIMELOCK_S, MIN_REPIN_DELAY_S), (0, 0));
            assert!(with(0, 0), "devnet builds may use instant changes");
        } else {
            assert_eq!((MIN_TIMELOCK_S, MIN_REPIN_DELAY_S), (72 * 3_600, 24 * 3_600));
            assert!(!with(0, 0), "a zero timelock is refused on mainnet builds");
            assert!(!with(72 * 3_600 - 1, 24 * 3_600), "one second under the 72 h floor");
            assert!(!with(72 * 3_600, 24 * 3_600 - 1), "one second under the 24 h re-pin floor");
        }
        assert!(with(72 * 3_600, 24 * 3_600));
        assert!(with(96 * 3_600, 24 * 3_600));
        assert!(!with(72 * 3_600, 72 * 3_600 + 1), "the re-pin queue is never slower than the config queue");
        assert!(!with(-1, 0));
    }

    /// O12: bounded confidence parameters, so `is_through` cannot overflow.
    #[test]
    fn confidence_parameters_are_bounded() {
        let cfg = default_config_params(Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        let with = |num: i64, den: i64| {
            let mut c = cfg;
            c.policy.conf_k_num = num;
            c.policy.conf_k_den = den;
            validate_config(&c).is_ok()
        };
        assert!(with(0, 1));
        assert!(with(1, 1));
        assert!(!with(2, 1), "P1-L1: k <= 1");
        assert!(with(MAX_CONF_K_DEN, MAX_CONF_K_DEN));
        assert!(!with(1, MAX_CONF_K_DEN + 1));
        assert!(!with(i64::MAX, i64::MAX), "the extreme value the review flagged");
        // at the bounds the touch comparison stays in range for extreme prints
        use airbag_guard::pyth::{is_through, PriceFeedMessage};
        let mut pol = cfg.policy;
        pol.conf_k_num = MAX_CONF_K_RATIO * MAX_CONF_K_DEN;
        pol.conf_k_den = MAX_CONF_K_DEN;
        let m = PriceFeedMessage {
            feed_id: [0; 32],
            price: i64::MAX,
            conf: u64::MAX,
            exponent: -8,
            publish_time: 0,
            prev_publish_time: -1,
            ema_price: 0,
            ema_conf: 0,
        };
        assert!(is_through(&m, airbag_guard::BarrierDirection::Down, i64::MAX, &pol.oracle()).is_ok());
        assert!(is_through(&m, airbag_guard::BarrierDirection::Up, 1, &pol.oracle()).is_ok());
    }

    /// P6/O1 and O10: the sampler grid admits one grid point at a time, and
    /// the 4σ breaker's pair is a fixed grid lag (300 s with the defaults).
    #[test]
    fn sampler_grid_and_breaker_lag() {
        let cfg = default_config_params(Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        let p = cfg.policy;
        assert_eq!((p.vol_min_interval_s, p.vol_max_age_s, p.checkpoint_max_lag_s), (60, 30, 10));
        assert_eq!(breaker_grid_lag(&p), 300, "PLAN.md: |5-min return| > 4σ");
        let stall = 6 * 3_600;
        // (prev, publish] of a 1 Hz print published at `t`
        let vs = |n: u64, last: i64, prev: i64, publish: i64, now: i64, fresh: bool| {
            vol_step(n, last, prev, publish, 60, now, stall, fresh).map_err(|e| e as u32)
        };
        let ooo = Err(RungsError::SampleOutOfOrder as u32);
        // first sample: any fresh grid crossing starts the sequence
        assert_eq!(vs(0, 0, 1_019, 1_020, 1_025, true), Ok((VolStep::Start, 1_020)));
        assert_eq!(vs(0, 0, 1_019, 1_020, 2_000, false), ooo);
        // then every grid point, in order, fresh or backfilled
        assert_eq!(vs(5, 1_020, 1_079, 1_080, 1_085, true), Ok((VolStep::Sample, 1_080)));
        assert_eq!(vs(5, 1_020, 1_079, 1_080, 9_999, false), Ok((VolStep::Sample, 1_080)), "backfill");
        // no other print of that minute, no skipping (that would merge two returns,
        // the look-ahead attack), no repeats
        // (D1: a devnet build takes a print up to 10 s after the grid point as its sample)
        let late = if cfg!(feature = "devnet") { Ok((VolStep::Sample, 1_080)) } else { ooo };
        assert_eq!(vs(5, 1_020, 1_080, 1_081, 1_085, true), late, "a later print of the same minute");
        assert_eq!(vs(5, 1_020, 1_139, 1_140, 1_145, true), ooo, "skipping 1,080");
        assert_eq!(vs(5, 1_020, 1_019, 1_020, 1_025, true), ooo, "1,020 again");
        // a Pythnet gap: the one print that crosses 1,080 (published 25 s late, also
        // crossing 1,140 and 1,200) moves the sampler to 1,200 with no choice involved
        assert_eq!(vs(5, 1_020, 1_070, 1_205, 1_210, true), Ok((VolStep::Sample, 1_200)));
        // a stall longer than the half-life: re-base on a fresh grid crossing only
        let later = 1_080 + stall + 60;
        assert_eq!(vs(5, 1_020, later - 1, later, later + 5, true), Ok((VolStep::Rebase, later)));
        assert_eq!(vs(5, 1_020, later - 1, later, later + 5, false), ooo);
        assert_eq!(vs(5, 1_020, 1_080 + stall - 1, 1_080 + stall, 1_080 + stall, true), ooo, "not yet stalled");
        assert!(vol_step(5, 1_020, 1_079, 1_080, 0, 1_085, stall, true).is_err(), "no grid");
        let with = |f: fn(&mut PolicyParams)| {
            let mut c = cfg;
            f(&mut c.policy);
            validate_config(&c).is_ok()
        };
        assert!(!with(|p| p.vol_max_age_s = 60), "two grid points would be eligible at once");
        assert!(!with(|p| p.checkpoint_max_lag_s = 60), "a crossing lag must stay below the interval");
        assert!(!with(|p| p.vol_min_interval_s = 600), "the breaker lag (0) must fall inside its window");
        assert!(with(|p| {
            p.breaker_window_min_s = 300;
            p.breaker_window_max_s = 300;
        }));
        assert!(!with(|p| {
            p.breaker_window_min_s = 250;
            p.breaker_window_max_s = 290;
        }), "no grid multiple inside the window");
    }

    /// P1-L1 and P1-L6: bounded claim terms, and the arm delay strictly above
    /// the accepted clock skew.
    #[test]
    fn claim_terms_and_clock_skew_are_bounded() {
        let cfg = default_config_params(Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        assert_eq!((cfg.policy.arm_delay_s, cfg.policy.max_future_skew_s), (30, 10), "P1-L6 default: skew 10 s < arm 30 s");
        let with = |f: &dyn Fn(&mut ConfigParams)| {
            let mut c = cfg;
            f(&mut c);
            validate_config(&c).is_ok()
        };
        assert!(!with(&|c| c.policy.max_future_skew_s = 30), "arm delay == skew (the old default) is refused");
        assert!(with(&|c| c.policy.max_future_skew_s = 29));
        assert!(!with(&|c| c.policy.arm_delay_s = MAX_ARM_DELAY_S + 1), "an arm delay that outlives short windows");
        assert!(with(&|c| c.policy.arm_delay_s = MAX_ARM_DELAY_S));
        assert!(!with(&|c| c.policy.proof_grace_s = MIN_PROOF_GRACE_S - 1), "grace below 1 h");
        assert!(!with(&|c| c.policy.proof_grace_s = 0));
        assert!(!with(&|c| c.policy.proof_grace_s = MAX_PROOF_GRACE_S + 1));
        assert!(!with(&|c| c.policy.max_conf_bps_single = 24), "rule (a) tightened below 0.25 %");
        assert!(!with(&|c| c.policy.max_conf_bps_single = 201));
        assert!(!with(&|c| c.policy.max_conf_bps_pair = 501));
        assert!(!with(&|c| c.policy.pair_max_sep_s = 61));
        assert!(!with(&|c| c.assets[1].size_threshold = MIN_SIZE_THRESHOLD - 1), "a rule-(a) budget below the $500 tier");
        assert!(!with(&|c| c.assets[1].pyth_feed_id = [0; 32]));
        assert!(with(&|c| c.assets[3].size_threshold = 0), "disabled assets are not checked");
        // the terms a rung freezes are the config's at creation
        let t = RungTerms::new(&cfg.policy, &cfg.assets[1]);
        assert_eq!((t.arm_delay_s, t.proof_grace_s, t.size_threshold, t.pyth_feed_id), (30, 3_600, 1_000_000_000, ids::FEED_BTC_USD));
        assert_eq!(t.oracle(), cfg.policy.oracle());
    }

    /// P1-M1: a due grid point whose only crossing print is unusable is a
    /// missing point (Skip), the next usable crossing closes one merged return,
    /// and only Sample steps can become skips: Start/Rebase need a usable print.
    #[test]
    fn unusable_grid_prints_are_skipped_not_frozen() {
        assert_eq!(vol_action(VolStep::Sample, false, 60, 1_800), Some(VolStep::Skip));
        assert_eq!(vol_action(VolStep::Sample, true, 120, 1_800), Some(VolStep::Sample));
        assert_eq!(vol_action(VolStep::Sample, true, 1_800, 1_800), Some(VolStep::Sample));
        assert_eq!(vol_action(VolStep::Sample, true, 1_801, 1_800), Some(VolStep::CatchUp));
        assert_eq!(vol_action(VolStep::Start, false, 0, 1_800), None);
        assert_eq!(vol_action(VolStep::Rebase, false, 0, 1_800), None);
        assert_eq!(vol_action(VolStep::Start, true, 0, 1_800), Some(VolStep::Start));
        // the in-order rule is untouched: after a skip of 1,080 the due point is
        // 1,140, and a later point still cannot be sampled first
        let stall = 6 * 3_600;
        assert_eq!(vol_step(5, 1_080, 1_139, 1_140, 60, 1_145, stall, true).map_err(|e| e as u32), Ok((VolStep::Sample, 1_140)));
        assert_eq!(vol_step(5, 1_080, 1_199, 1_200, 60, 1_205, stall, true).map_err(|e| e as u32), Err(RungsError::SampleOutOfOrder as u32));
    }

    /// P1-M1 on a simulated path: 4 days of 1 s GBM at σ = 70 %; every grid
    /// point's crossing print is wide with probability 5 % (in runs, as wide
    /// conf clusters). The skip rule keeps σ̂ unbiased (merged returns carry the
    /// skipped intervals) and never stalls; the old rule froze for 6 h at the
    /// first wide print.
    #[test]
    fn wide_prints_keep_the_sampler_running_and_unbiased() {
        use airbag_guard::pricing::{ewma_update, var_bits_from_sigma_bps};
        let (sigma, h, interval) = (0.70f64, 6 * 3_600i64, 60i64);
        let secs = 4 * 86_400usize;
        let mut st = 0x9e37_79b9_7f4a_7c15u64;
        let mut unif = || {
            st ^= st << 13;
            st ^= st >> 7;
            st ^= st << 17;
            ((st >> 11) as f64 + 0.5) / (1u64 << 53) as f64
        };
        let mut ln = vec![0.0f64; secs + 1];
        for t in 1..=secs {
            let z = (-2.0 * unif().ln()).sqrt() * (2.0 * std::f64::consts::PI * unif()).cos();
            ln[t] = ln[t - 1] + z * sigma / 31_536_000f64.sqrt();
        }
        let px = |t: usize| (10_000_000_000.0 * ln[t].exp()) as i64;
        let sig = |v: u128| (airbag_math::I80F48::from_bits(v as i128).to_num::<f64>()).sqrt();
        let (mut var, mut last_grid, mut last_pub) = (var_bits_from_sigma_bps(7_000).unwrap(), 0i64, 0i64);
        let (mut acc, mut w, mut skipped, mut wide_run) = (0.0f64, 0.0f64, 0u32, 0u32);
        let mut g = interval;
        while (g as usize) < secs {
            if wide_run == 0 && unif() < 0.01 {
                wide_run = 1 + (unif() * 9.0) as u32; // a run of 1–9 wide grid points
            }
            let usable = wide_run == 0;
            wide_run = wide_run.saturating_sub(1);
            let (step, grid) = vol_step(1, last_grid, g - 1, g, interval, g + 1, h, true).unwrap();
            assert_eq!((step, grid), (VolStep::Sample, g), "always the next grid point: no stall");
            match vol_action(step, usable, g - last_pub, 1_800).unwrap() {
                VolStep::Skip => skipped += 1,
                a => {
                    let next = ewma_update(var, px(last_pub as usize), px(g as usize), g - last_pub, h).unwrap();
                    var = if a == VolStep::CatchUp { next.max(var) } else { next };
                    if last_pub > 86_400 {
                        acc += sig(var).powi(2) * (g - last_pub) as f64;
                        w += (g - last_pub) as f64;
                    }
                    last_pub = g;
                }
            }
            last_grid = grid;
            g += interval;
        }
        let ratio = (acc / w).sqrt() / sigma;
        println!("σ̂/σ with {skipped} skipped grid points: {ratio:.3}");
        assert!(skipped > 100, "{skipped}");
        assert!((ratio - 1.0).abs() < 0.08, "{ratio}");
    }

    /// P1-H1: chunked staging, a session per writer, hash-bound consumption.
    #[test]
    fn staged_writes_are_chunked_and_hash_bound() {
        let ser = |v: &dyn Fn(&mut Vec<u8>)| {
            let mut b = Vec::new();
            v(&mut b);
            b
        };
        let code = |r: core::result::Result<(), RungsError>| r.map_err(|e| e as u32);
        let take = |st: &mut Stage, kind: u8, w: &Pubkey, h: &[u8; 32]| take_stage(st, kind, w, h).map(|_| ()).map_err(|e| e as u32);
        let admin = Pubkey::new_unique();
        let cfg = default_config_params(admin, Pubkey::new_unique(), Pubkey::new_unique());
        let bytes = ser(&|b| cfg.serialize(b).unwrap());
        assert_eq!(bytes.len(), ConfigParams::INIT_SPACE, "fixed-size Borsh");
        assert_eq!(stage_len(STAGE_KIND_CONFIG), Some(bytes.len()));
        assert!(bytes.len() > 1_232, "the reason for staging: more than a packet");
        let mut st = Stage { kind: 0, writer: Pubkey::default(), bytes: vec![], bump: 0 };
        // chunks must start at offset 0, stay inside the object and below the cap
        assert_eq!(code(stage_chunk(&mut st, STAGE_KIND_CONFIG, &admin, 620, &bytes[620..])), Err(RungsError::StageNotAuthorized as u32));
        assert_eq!(code(stage_chunk(&mut st, STAGE_KIND_CONFIG, &admin, 0, &bytes[..STAGE_CHUNK_MAX + 1])), Err(RungsError::StageInvalid as u32));
        assert_eq!(code(stage_chunk(&mut st, 7, &admin, 0, &bytes[..10])), Err(RungsError::StageInvalid as u32));
        stage_chunk(&mut st, STAGE_KIND_CONFIG, &admin, 0, &bytes[..620]).unwrap();
        assert_eq!(code(stage_chunk(&mut st, STAGE_KIND_CONFIG, &admin, 1_000, &bytes[..300])), Err(RungsError::StageInvalid as u32), "past the end");
        let other = Pubkey::new_unique();
        assert_eq!(code(stage_chunk(&mut st, STAGE_KIND_CONFIG, &other, 620, &bytes[620..])), Err(RungsError::StageNotAuthorized as u32));
        let h = stage_hash(&bytes);
        // incomplete: the hash does not match
        assert_eq!(take(&mut st, STAGE_KIND_CONFIG, &admin, &h), Err(RungsError::StageHashMismatch as u32));
        stage_chunk(&mut st, STAGE_KIND_CONFIG, &admin, 620, &bytes[620..]).unwrap();
        assert_eq!(take(&mut st, STAGE_KIND_TABLES, &admin, &h), Err(RungsError::StageInvalid as u32), "wrong kind");
        assert_eq!(take(&mut st, STAGE_KIND_CONFIG, &other, &h), Err(RungsError::StageNotAuthorized as u32));
        let got = take_stage(&mut st, STAGE_KIND_CONFIG, &admin, &h).unwrap();
        assert_eq!(ConfigParams::try_from_slice(&got).unwrap(), cfg);
        assert_eq!(take(&mut st, STAGE_KIND_CONFIG, &admin, &h), Err(RungsError::StageInvalid as u32), "consumed once");
        // the field-by-field decoder equals the derived one, and refuses bad lengths
        let mut dst = default_config_params(Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        let mut other = cfg;
        other.policy.arm_delay_s = 77;
        other.assets[2].size_threshold = 123;
        other.pins[5].slot = 9;
        let ob = ser(&|b| other.serialize(b).unwrap());
        decode_config_into(&mut dst, &ob).unwrap();
        assert_eq!(dst, other);
        assert_eq!(dst, ConfigParams::try_from_slice(&ob).unwrap());
        assert_eq!(decode_config_into(&mut dst, &ob[..ob.len() - 1]).map_err(|e| e as u32), Err(RungsError::StageInvalid as u32));
        let mut long = ob.clone();
        long.push(0);
        assert_eq!(decode_config_into(&mut dst, &long).map_err(|e| e as u32), Err(RungsError::StageInvalid as u32));
        // a new session at offset 0 zero-fills: stale bytes never mix in
        stage_chunk(&mut st, STAGE_KIND_CONFIG, &admin, 0, &[1, 2, 3]).unwrap();
        assert!(st.bytes[3..].iter().all(|&b| b == 0));
        // the config fits two chunks, the format-v2 tables six (3,264 B, V2.12)
        let tables = neutral_tables();
        let t = ser(&|b| tables.serialize(b).unwrap());
        assert_eq!(Some(t.len()), stage_len(STAGE_KIND_TABLES));
        assert_eq!(t.len(), 3_264);
        assert!(t.len() > 5 * STAGE_CHUNK_MAX && t.len() <= 6 * STAGE_CHUNK_MAX, "six chunks");
        assert!(bytes.len() <= 2 * STAGE_CHUNK_MAX, "two chunks");
        // the sha256 is the standard one
        assert_eq!(stage_hash(b"abc")[..4], [0xba, 0x78, 0x16, 0xbf]);
    }

    /// P6/O1 regression (port of crates/airbag_math `tests/review2.rs` R13 to
    /// the program rule): a cranker that skips a grid point whenever the next
    /// interval (seen 30 s ahead) moves against the last return biases σ̂ low
    /// when skipping is allowed; `vol_step` refuses every skip, so the only
    /// EWMA it can produce is the honest one. 1 s GBM at σ = 70 %, h = 6 h,
    /// 4 days, the first day as burn-in.
    #[test]
    fn in_order_sampling_defeats_the_skip_attack() {
        use airbag_guard::pricing::{ewma_update, var_bits_from_sigma_bps};
        let (sigma, h, interval, look) = (0.70f64, 6 * 3_600i64, 60i64, 30usize);
        let secs = 4 * 86_400usize;
        let mut st = 0x2545_f491_4f6c_dd1du64;
        let mut unif = || {
            st ^= st << 13;
            st ^= st >> 7;
            st ^= st << 17;
            ((st >> 11) as f64 + 0.5) / (1u64 << 53) as f64
        };
        let mut ln = vec![0.0f64; secs + 1];
        for t in 1..=secs {
            let z = (-2.0 * unif().ln()).sqrt() * (2.0 * std::f64::consts::PI * unif()).cos();
            ln[t] = ln[t - 1] + z * sigma / 31_536_000f64.sqrt();
        }
        let px = |t: usize| (10_000_000_000.0 * ln[t].exp()) as i64;
        let var0 = var_bits_from_sigma_bps(7_000).unwrap();
        let sig = |v: u128| (airbag_math::I80F48::from_bits(v as i128).to_num::<f64>()).sqrt();
        // run a sampler; `skip(last, g)` says whether the cranker wants to skip g
        let run = |enforce: bool, skip: &dyn Fn(usize, usize) -> bool| -> (f64, u32) {
            let (mut last, mut var, mut refused) = (0usize, var0, 0u32);
            let (mut acc, mut w) = (0.0f64, 0.0f64);
            let mut g = interval as usize;
            while g + look <= secs {
                if skip(last, g) {
                    if enforce {
                        // the program refuses the later grid point's print; the cranker must take g
                        let later = (g + interval as usize) as i64;
                        assert!(vol_step(1, last as i64, later - 1, later, interval, later + 1, h, true).is_err());
                        refused += 1;
                    } else {
                        g += interval as usize;
                        continue;
                    }
                }
                if enforce {
                    let step = vol_step(1, last as i64, g as i64 - 1, g as i64, interval, g as i64 + 1, h, true);
                    assert!(matches!(step, Ok((VolStep::Sample, t)) if t == g as i64));
                }
                if last > 86_400 {
                    acc += sig(var).powi(2) * (g - last) as f64;
                    w += (g - last) as f64;
                }
                var = ewma_update(var, px(last), px(g), (g - last) as i64, h).unwrap();
                last = g;
                g += interval as usize;
            }
            ((acc / w).sqrt() / sigma, refused)
        };
        let attack = |last: usize, g: usize| (ln[g] - ln[last]) * (ln[g + look] - ln[g]) < 0.0;
        let (honest, _) = run(true, &|_, _| false);
        let (skipping, _) = run(false, &attack);
        let (enforced, refused) = run(true, &attack);
        println!("σ̂/σ: honest {honest:.3}, skip attack if allowed {skipping:.3}, under vol_step {enforced:.3} ({refused} skips refused)");
        assert!((honest - 1.0).abs() < 0.08, "{honest}");
        assert!(skipping < 0.85, "the attack works when skipping is allowed: {skipping}");
        assert_eq!(enforced, honest, "in-order sampling leaves the attacker no influence");
        assert!(refused > 1_000);
    }

    /// O2: the pin-only queue re-allowlists the live, newer build of an already
    /// pinned program, and nothing else.
    #[test]
    fn repins_move_only_to_the_live_newer_build() {
        use airbag_guard::program_data::{encode_header, ProgramDataHeader};
        let cfg = default_config_params(Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        let loader = ids::BPF_LOADER_UPGRADEABLE_ID;
        let image = |slot: u64| encode_header(&ProgramDataHeader { slot, upgrade_authority: None }).to_vec();
        let core_pd = cfg.pins[PIN_PYTH_CORE].program_data.to_bytes();
        let wh_pd = cfg.pins[PIN_WORMHOLE_CORE].program_data.to_bytes();
        let new_core = cfg.pins[PIN_PYTH_CORE].slot + 1_000;
        let new_wh = cfg.pins[PIN_WORMHOLE_CORE].slot + 7;
        let mask = (1u8 << PIN_PYTH_CORE) | (1u8 << PIN_WORMHOLE_CORE);
        let mut slots = [0u64; NUM_PINS];
        slots[PIN_PYTH_CORE] = new_core;
        slots[PIN_WORMHOLE_CORE] = new_wh;
        let (ic, iw) = (image(new_core), image(new_wh));
        let ok: Vec<([u8; 32], [u8; 32], &[u8])> = vec![(core_pd, loader, &ic), (wh_pd, loader, &iw)];
        let pds = check_repin(&cfg.pins, mask, &slots, &ok).unwrap();
        assert_eq!(pds[PIN_PYTH_CORE], cfg.pins[PIN_PYTH_CORE].program_data);
        assert_eq!(pds[PIN_PYTH_PRO], Pubkey::default());
        let err = |m: u8, s: &[u64; NUM_PINS], o: &[([u8; 32], [u8; 32], &[u8])]| check_repin(&cfg.pins, m, s, o).map(|_| ()).map_err(|e| e as u32);
        // nothing to do, or a bit past the pin table
        assert_eq!(err(0, &slots, &[]), Err(RungsError::RepinInvalid as u32));
        assert_eq!(err(1 << NUM_PINS, &slots, &[]), Err(RungsError::RepinInvalid as u32));
        // accounts missing, swapped, or not loader-owned
        assert_eq!(err(mask, &slots, &ok[..1]), Err(RungsError::RepinInvalid as u32));
        let swapped: Vec<_> = vec![ok[1], ok[0]];
        assert_eq!(err(mask, &slots, &swapped), Err(RungsError::PinAccountMismatch as u32));
        let forged: Vec<([u8; 32], [u8; 32], &[u8])> = vec![(core_pd, [9; 32], &ic), ok[1]];
        assert_eq!(err(mask, &slots, &forged), Err(RungsError::PinAccountMismatch as u32));
        // a future build (the live slot is not the proposed one) or an older one
        let mut future = slots;
        future[PIN_PYTH_CORE] = new_core + 1;
        assert_eq!(err(mask, &future, &ok), Err(RungsError::RepinInvalid as u32));
        let old = image(cfg.pins[PIN_PYTH_CORE].slot);
        let mut back = slots;
        back[PIN_PYTH_CORE] = cfg.pins[PIN_PYTH_CORE].slot;
        let ob: Vec<([u8; 32], [u8; 32], &[u8])> = vec![(core_pd, loader, &old), ok[1]];
        assert_eq!(err(mask, &back, &ob), Err(RungsError::RepinInvalid as u32));
        // apply: only the masked slots move, nothing else changes
        let mut pins = cfg.pins;
        apply_repin(&mut pins, mask, &slots, &pds).unwrap();
        assert_eq!((pins[PIN_PYTH_CORE].slot, pins[PIN_WORMHOLE_CORE].slot), (new_core, new_wh));
        for i in [PIN_PYTH_PRO, PIN_WORMHOLE_PRO, PIN_CHAINLINK, PIN_HAWKEYE] {
            assert_eq!(pins[i], cfg.pins[i]);
        }
        assert_eq!(pins[PIN_PYTH_CORE].program, cfg.pins[PIN_PYTH_CORE].program);
        // applying twice, or after the pin moved to another ProgramData, is stale
        assert_eq!(apply_repin(&mut pins.clone(), mask, &slots, &pds).map_err(|e| e as u32), Err(RungsError::RepinStale as u32));
        let mut moved = cfg.pins;
        moved[PIN_PYTH_CORE].program_data = Pubkey::new_unique();
        assert_eq!(apply_repin(&mut moved, mask, &slots, &pds).map_err(|e| e as u32), Err(RungsError::RepinStale as u32));
        // a config queued before the re-pin, applied after it, keeps the newer slots
        let merged = merge_pins(&pins, &cfg.pins);
        assert_eq!(merged, pins);
        // ... but a config that pins a NEW program or ProgramData applies as proposed
        let mut other = cfg.pins;
        other[PIN_HAWKEYE] = PinParams { program: Pubkey::new_unique(), program_data: Pubkey::new_unique(), slot: 1 };
        assert_eq!(merge_pins(&pins, &other)[PIN_HAWKEYE], other[PIN_HAWKEYE]);
        let mut newer = cfg.pins;
        newer[PIN_PYTH_PRO].slot += 5;
        assert_eq!(merge_pins(&pins, &newer)[PIN_PYTH_PRO].slot, cfg.pins[PIN_PYTH_PRO].slot + 5);
    }

    /// R4: the guardian may pause but never lift a pause.
    #[test]
    fn only_the_admin_lifts_a_pause() {
        assert!(set_pause_allowed(false, true, false), "guardian pauses");
        assert!(!set_pause_allowed(false, true, true), "guardian cannot resume");
        assert!(set_pause_allowed(true, false, true), "admin resumes");
        assert!(set_pause_allowed(true, true, true));
        assert!(!set_pause_allowed(false, false, false), "nobody else");
        assert!(pause_loosens(true, false, false, false) && !set_pause_allowed(false, true, pause_loosens(true, false, false, false)));
    }

    #[test]
    fn settlement_takes_no_outcome_argument() {
        // I5: the instruction data of settle/fallback is the discriminator alone;
        // checkpoints take only a slot index (the value comes from a signed print).
        use anchor_lang::InstructionData;
        assert_eq!(crate::instruction::SettleRungs {}.data().len(), 8);
        assert_eq!(crate::instruction::FallbackSettle {}.data().len(), 8);
        assert_eq!(crate::instruction::RecordCheckpoint { slot: 3 }.data().len(), 9);
        assert_eq!(crate::instruction::ChallengeCheckpoint { slot: 3 }.data().len(), 9);
        assert_eq!(crate::instruction::VolSample {}.data().len(), 8);
    }

    #[test]
    fn fixing_views_feed_the_guard_settlement() {
        use airbag_guard::fixing::{settle_normal, CheckpointStatus, FixingPolicy};
        let mut f = Fixing {
            asset: 1,
            end_ts: 1_000,
            checkpoints: [CheckpointRecord::default(); 6],
            settled: false,
            settle_mode: 0,
            settle_value_e18: 0,
            settled_at: 0,
            rungs_resolved: 0,
            bump: 0,
            pyth_feed_id: ids::FEED_BTC_USD,
            chainlink_stream_id: [0; 32],
        };
        for (i, v) in [5i128, 1, 4, 2, 3].iter().enumerate() {
            f.checkpoints[i] = CheckpointRecord { status: CheckpointStatus::Recorded as u8, value_e18: *v, recorded_at: 1_000, ..Default::default() };
        }
        let s = settle_normal(&f.views(), 1_600, &FixingPolicy::PLAN_DEFAULT).unwrap();
        assert_eq!(s.value_e18, 3);
    }

    /// M2: challenges are refused during an oracle outage, so records made
    /// before the outage ended must get a full challenge window after it.
    #[test]
    fn checkpoints_recorded_before_an_outage_get_a_fresh_window() {
        use airbag_guard::fixing::{settle_normal, CheckpointStatus, FixingPolicy};
        let p = FixingPolicy::PLAN_DEFAULT;
        let mut f = Fixing {
            asset: 1,
            end_ts: 1_000,
            checkpoints: [CheckpointRecord::default(); 6],
            settled: false,
            settle_mode: 0,
            settle_value_e18: 0,
            settled_at: 0,
            rungs_resolved: 0,
            bump: 0,
            pyth_feed_id: ids::FEED_BTC_USD,
            chainlink_stream_id: [0; 32],
        };
        for i in 0..5 {
            f.checkpoints[i] = CheckpointRecord { status: CheckpointStatus::Recorded as u8, value_e18: i as i128, recorded_at: 1_100, ..Default::default() };
        }
        assert!(settle_normal(&f.views(), 1_700, &p).is_ok(), "no outage: final after 600 s");
        // an outage ended at 5_000: nothing recorded before it is final before 5_600
        assert!(settle_normal(&f.views_after_outage(5_000), 5_599, &p).is_err());
        assert!(settle_normal(&f.views_after_outage(5_000), 5_600, &p).is_ok());
        // a record made after the outage keeps its own window
        f.checkpoints[0].recorded_at = 6_000;
        assert!(settle_normal(&f.views_after_outage(5_000), 6_599, &p).is_err());
        assert!(settle_normal(&f.views_after_outage(5_000), 6_600, &p).is_ok());
        // never an outage: unchanged behaviour
        assert_eq!(f.views_after_outage(0), f.views());
    }
}

#[cfg(test)]
mod account_sizes {
    /// The sizes docs/ARCHITECTURE.md §3 quotes (rent = (128 + size) × 6,960
    /// lamports); a layout change must update the doc too.
    #[test]
    fn documented_account_sizes() {
        use crate::state::*;
        use anchor_lang::Space;
        assert_eq!(8 + Config::INIT_SPACE, 1_347);
        assert_eq!(8 + PendingConfig::INIT_SPACE, 1_254);
        assert_eq!(8 + PendingRepin::INIT_SPACE, 258);
        // + class (1) and the frozen RungTerms (144), P1-L1
        assert_eq!(8 + Rung::INIT_SPACE, 385);
        // + the frozen Pyth feed and Chainlink stream ids (64), P1-L1
        assert_eq!(8 + Fixing::INIT_SPACE, 718);
        assert_eq!(8 + VolState::INIT_SPACE, 70);
        // format v2 (docs/TABLES.md V2.1): k-keyed, with the class axis
        // + the k and horizon nodes and the anchor grid (V2.12)
        assert_eq!(8 + Tables::INIT_SPACE, 3_292);
        assert_eq!(ConfigParams::INIT_SPACE, 1_237);
        assert_eq!(TablesParams::INIT_SPACE, 3_264);
        // P1-H1: the staging buffer holds the larger object (now the tables)
        assert_eq!(STAGE_CAPACITY, 3_264);
        assert_eq!(8 + Stage::SPACE, 3_310);
    }
}

// ------------------------------------------------------------------------------------------
// D1 (docs/DEVNET.md §8, docs/TABLES.md V2.19): the volatility sampler's grid rule. Kept at the
// end of the file so the deploy build's code and panic locations are those without it.

/// Devnet builds only: how late after a grid point `t_k` a print may be published and still be
/// that grid point's sample (`t_k ≤ publish_time ≤ t_k + 10`, the checkpoint fixing's tolerance).
/// The devnet mirror re-posts mainnet Pyth Pro push prints, published every 5 s at times ≡ 4
/// (mod 5) with `prev_publish_time = publish_time − 1`, so no print crosses a 60 s grid point.
/// 0 in every other build: the exact crossing rule (P6/O1).
pub const DEVNET_VOL_GRID_TOLERANCE_S: i64 = if cfg!(feature = "devnet") { 10 } else { 0 };

/// The grid point `t` is sampled by a print over `(prev_publish_time, publish_time]` (the exact
/// crossing, P6/O1); on a devnet build also by a print published at most
/// [`DEVNET_VOL_GRID_TOLERANCE_S`] after `t` (D1).
#[inline(always)]
pub fn vol_grid_hit(prev_publish_time: i64, t: i64, publish_time: i64) -> bool {
    (prev_publish_time < t && t <= publish_time) || (DEVNET_VOL_GRID_TOLERANCE_S > 0 && t <= publish_time && publish_time - t <= DEVNET_VOL_GRID_TOLERANCE_S)
}

/// `airbag_guard::pyth::grid_crossing` for the sampler's first sample and re-base; on a devnet
/// build a print at most [`DEVNET_VOL_GRID_TOLERANCE_S`] (and `max_lag_s`) after its grid point
/// counts as that grid point's crossing (D1).
#[inline(always)]
pub fn vol_grid_crossing(m: &airbag_guard::pyth::PriceFeedMessage, interval_s: i64, max_lag_s: i64) -> airbag_guard::error::GuardResult<i64> {
    let r = airbag_guard::pyth::grid_crossing(m, interval_s, max_lag_s);
    if DEVNET_VOL_GRID_TOLERANCE_S > 0 {
        if let Err(airbag_guard::error::GuardError::NotGridCrossing { grid_ts, publish_time, .. }) = r {
            if publish_time - grid_ts <= DEVNET_VOL_GRID_TOLERANCE_S.min(max_lag_s) {
                return Ok(grid_ts);
            }
        }
    }
    r
}

#[cfg(test)]
mod d1_tests {
    use super::*;
    use airbag_guard::pyth::PriceFeedMessage;

    /// D2: on a devnet build a fresh crossing re-bases the sampler 10 min past the missed grid point;
    /// every other build waits for the EWMA half-life (168 h in the launch tables).
    #[test]
    fn d2_devnet_rebase_stall_is_ten_minutes() {
        let half_life = 168 * 3_600;
        let stall = vol_rebase_stall_s(half_life);
        let (last, next) = (1_020, 1_080);
        let latest = next + 3_600; // an hour of missed grid points, then a fresh crossing
        let step = |now: i64| vol_step(5, last, latest - 1, latest, 60, now, stall, true).map_err(|e| e as u32);
        let ooo = Err(RungsError::SampleOutOfOrder as u32);
        if cfg!(feature = "devnet") {
            assert_eq!(stall, 600);
            assert_eq!(vol_rebase_stall_s(300), 300, "a shorter half-life stays the stall");
            assert_eq!(step(next + 601), Ok((VolStep::Rebase, latest)));
            assert_eq!(step(next + 600), ooo, "not yet stalled");
        } else {
            assert_eq!(stall, half_life);
            assert_eq!(step(next + 3_600 + 5), ooo, "an hour is not a stall");
            assert_eq!(step(next + half_life + 1), Ok((VolStep::Rebase, latest)));
        }
    }

    fn msg(prev: i64, publish: i64) -> PriceFeedMessage {
        PriceFeedMessage { feed_id: [1; 32], price: 1, conf: 0, exponent: -8, publish_time: publish, prev_publish_time: prev, ema_price: 1, ema_conf: 0 }
    }

    /// D1: a mirrored print at t_k + 4 (prev = t_k + 3) samples t_k on a devnet build only;
    /// the deploy build keeps the exact crossing.
    #[test]
    fn devnet_sampler_accepts_a_print_up_to_10_s_after_the_grid_point() {
        let (stall, t) = (604_800, 1_200i64);
        let step = vol_step(1, t - 60, t + 3, t + 4, 60, t + 6, stall, false).map_err(|e| e as u32);
        let first = vol_grid_crossing(&msg(t + 3, t + 4), 60, 10);
        // the exact crossing is unchanged in every build
        assert_eq!(vol_step(1, t - 60, t - 1, t, 60, t + 2, stall, false).map_err(|e| e as u32), Ok((VolStep::Sample, t)));
        assert_eq!(vol_grid_crossing(&msg(t - 1, t), 60, 10).ok(), Some(t));
        if cfg!(feature = "devnet") {
            assert_eq!(DEVNET_VOL_GRID_TOLERANCE_S, 10);
            assert_eq!(step, Ok((VolStep::Sample, t)));
            assert_eq!(first.ok(), Some(t));
            assert!(vol_grid_hit(t + 9, t, t + 10));
            assert!(!vol_grid_hit(t + 10, t, t + 11), "11 s late");
            assert!(vol_grid_crossing(&msg(t + 10, t + 11), 60, 10).is_err());
            assert!(vol_grid_crossing(&msg(t + 3, t + 4), 60, 3).is_err(), "never beyond max_lag");
        } else {
            assert_eq!(DEVNET_VOL_GRID_TOLERANCE_S, 0);
            assert_eq!(step, Err(RungsError::SampleOutOfOrder as u32), "deploy build: exact crossing only");
            assert!(first.is_err());
            assert!(!vol_grid_hit(t + 3, t, t + 4));
        }
    }
}

// ------------------------------------------------------------------------------------------
// D2 (docs/DEVNET.md §8.2): kept at the end of the file for the same reason as D1.

/// D2 (devnet build only, 2026-12-07): the sampler's re-base stall. A missed grid point can only be
/// sampled by a print of that very minute; the mirror cannot fetch old prints, so after a keeper
/// restart or a mirror gap of a minute the sampler waited for the EWMA half-life (168 h in the launch
/// tables) before a fresh crossing could re-base it, while sales stop once σ̂ is 30 min old. On a devnet
/// build the re-base comes after at most this stall; 0 in every other build (the half-life).
pub const DEVNET_VOL_REBASE_STALL_S: i64 = if cfg!(feature = "devnet") { 600 } else { 0 };

/// The stall past the next due grid point after which a fresh grid crossing re-bases the sampler
/// (`vol_step`): the EWMA half-life, at most [`DEVNET_VOL_REBASE_STALL_S`] on a devnet build (D2).
#[inline(always)]
pub fn vol_rebase_stall_s(half_life_s: i64) -> i64 {
    if DEVNET_VOL_REBASE_STALL_S > 0 {
        half_life_s.min(DEVNET_VOL_REBASE_STALL_S)
    } else {
        half_life_s
    }
}
