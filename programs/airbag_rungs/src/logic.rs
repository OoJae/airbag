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
    Ok(())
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
pub const MAX_CONF_K_RATIO: i64 = 10;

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
    if prev_publish_time < next && next <= publish_time {
        return Ok((VolStep::Sample, latest));
    }
    if fresh_crossing && latest > next && now.saturating_sub(next) > stall_s {
        return Ok((VolStep::Rebase, latest));
    }
    Err(RungsError::SampleOutOfOrder)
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
        && pol.arm_delay_s >= 0
        && pol.proof_grace_s >= 0
        && pol.max_conf_bps_single > 0
        && pol.max_conf_bps_pair >= pol.max_conf_bps_single
        && pol.pair_min_sep_s >= 1
        && pol.pair_max_sep_s >= pol.pair_min_sep_s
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
        && pol.min_dstar_bps <= pol.max_dstar_bps
        && pol.max_dstar_bps <= 10_000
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

pub fn validate_tables(t: &TablesParams) -> core::result::Result<(), RungsError> {
    let incr = |b: &[u64]| b.windows(2).all(|w| w[0] < w[1]);
    let ok = t.ewma_half_life_s > 0
        && incr(&t.horizon_bounds_s)
        && incr(&t.distance_bounds_bps)
        && t.path_mult_e4.iter().flatten().flatten().flatten().all(|&m| m >= 10_000)
        && t.smile_e4.iter().flatten().flatten().flatten().all(|&s| s > 0)
        && t.max_dz_e4 > 0;
    if ok {
        Ok(())
    } else {
        Err(RungsError::InvalidParams)
    }
}

/// Table entry for (asset, direction, time to expiry, distance |B/S − 1|).
pub fn table_entry(t: &TablesParams, asset: u8, direction: u8, tau_s: i64, distance_bps: u64) -> Option<(u16, u16)> {
    let a = asset as usize;
    let dir = direction as usize;
    if a >= MAX_ASSETS || dir >= NDIR {
        return None;
    }
    let h = bucket_index(tau_s.max(0) as u64, &t.horizon_bounds_s);
    let d = bucket_index(distance_bps, &t.distance_bounds_bps);
    Some((t.path_mult_e4[a][dir][h][d], t.smile_e4[a][dir][h][d]))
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

/// Neutral tables (m = 1, s = 1, λ = 10 %, g = $0.10, max Δz = 0.10). Real
/// values come from the calibration notebook and go through `update_tables`.
pub fn neutral_tables() -> TablesParams {
    TablesParams {
        ewma_half_life_s: 6 * 3_600,
        horizon_bounds_s: [3_600, 86_400, 7 * 86_400, 400 * 86_400],
        distance_bounds_bps: [300, 800, 1_500, 10_000],
        path_mult_e4: [[[[10_000; ND]; NH]; NDIR]; MAX_ASSETS],
        smile_e4: [[[[10_000; ND]; NH]; NDIR]; MAX_ASSETS],
        margin_bps: 1_000,
        gas_usdc: 100_000,
        max_dz_e4: 1_000,
        events: [EventWindow::default(); MAX_EVENTS],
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
        assert_eq!(bad(|a| a.direction = 2), Err(RungsError::InvalidDirection as u32));
        assert_eq!(bad(|a| a.barrier_e8 = 0), Err(RungsError::InvalidBarrier as u32));
        assert_eq!(bad(|a| a.seed_price_bps = 99), Err(RungsError::InvalidSeedPrice as u32));
        assert_eq!(bad(|a| a.seed_price_bps = 9_901), Err(RungsError::InvalidSeedPrice as u32));
        assert_eq!(bad(|a| a.end_ts = 2_000_000 - 7_200 + 3_599), Err(RungsError::InvalidDuration as u32));
        assert_eq!(bad(|a| a.name = String::new()), Err(RungsError::InvalidName as u32));
        assert_eq!(bad(|a| a.name = "x".repeat(65)), Err(RungsError::InvalidName as u32));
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
        t.path_mult_e4[1][1][2][3] = 9_999; // m < 1 (BTC, up)
        assert_eq!(validate_tables(&t).map_err(|e| e as u32), Err(RungsError::InvalidParams as u32));
    }

    #[test]
    fn table_and_event_lookups() {
        let mut t = neutral_tables();
        t.path_mult_e4[1][0][2][1] = 14_000; // BTC down, 1–7 days, 3–8 % away
        t.path_mult_e4[1][1][2][1] = 10_500; // BTC up, same bucket (M3: priced separately)
        assert_eq!(table_entry(&t, 1, 0, 2 * 86_400, 700), Some((14_000, 10_000)));
        assert_eq!(table_entry(&t, 1, 1, 2 * 86_400, 700), Some((10_500, 10_000)));
        assert_eq!(table_entry(&t, 1, 0, 2 * 86_400, 900), Some((10_000, 10_000)));
        assert_eq!(table_entry(&t, 4, 0, 1, 1), None);
        assert_eq!(table_entry(&t, 1, 2, 1, 1), None, "no third direction");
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
        assert!(with(10, 1));
        assert!(!with(11, 1));
        assert!(with(10 * MAX_CONF_K_DEN, MAX_CONF_K_DEN));
        assert!(!with(1, MAX_CONF_K_DEN + 1));
        assert!(!with(i64::MAX, i64::MAX), "the extreme value the review flagged");
        // at the bounds the touch comparison stays in range for extreme prints
        use airbag_guard::pyth::{is_through, PriceFeedMessage};
        let mut pol = cfg.policy;
        pol.conf_k_num = 10 * MAX_CONF_K_DEN;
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
        assert_eq!(vs(5, 1_020, 1_080, 1_081, 1_085, true), ooo, "a later print of the same minute");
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
        assert_eq!(8 + Rung::INIT_SPACE, 240);
        assert_eq!(8 + Fixing::INIT_SPACE, 654);
        assert_eq!(8 + VolState::INIT_SPACE, 70);
        assert_eq!(8 + Tables::INIT_SPACE, 712);
    }
}
