//! Accounts of the rung factory (champion.md §4.4).
//!
//! | account | seeds | role |
//! |---|---|---|
//! | `Config` | `["config"]` | admin (Squads), guardian, timelock, pins, allowlists, oracle policy, pauses |
//! | `PendingConfig` | `["pending_config"]` | the queued config and its ETA (timelock) |
//! | `PendingRepin` | `["pending_repin"]` | the queued pin-only re-allowlisting (24 h, O2) |
//! | MarketAuthority | `["authority"]` | System-owned PDA with no data: the pm-AMM `market.authority`, rent payer, creator-fee owner |
//! | `Rung` | `["rung", asset, dir, barrier_e8 LE, end_ts LE]` | one pm-AMM market "S_T <= B" (or ">= H") |
//! | `Fixing` | `["fixing", asset, end_ts LE]` | 5 checkpoints + fallback slot for every rung expiring at T |
//! | `VolState` | `["vol", asset]` | EWMA variance from a permissionless sampler |
//! | `Tables` | `["tables", version LE]` | timelocked path-multiplier, smile, margin, events |
//! | `Stage` | `["stage", kind]` | staging buffer for a config (kind 0) or tables (kind 1) write that is larger than one packet (review P1-H1) |

use anchor_lang::prelude::*;
use airbag_guard::fixing::{CheckpointStatus, CheckpointView, FixingPolicy, TOTAL_SLOTS};
use airbag_guard::pyth::OraclePolicy;

pub use airbag_guard::caps::{CLASS_COVER, CLASS_LADDER, NUM_CLASSES};

pub const MAX_ASSETS: usize = 4;

/// Compile-time floor on `ConfigParams::timelock_s` (review O3; PLAN.md
/// "Upgrades: a Squads multisig plus a 72h timelock"). Before it, a
/// compromised admin could queue `timelock_s = 0` (public for 72 h) and then
/// make instant changes, e.g. pin a malicious "receiver". The `devnet` feature
/// (tests, devnet) relaxes it to 0; mainnet builds never enable it.
pub const MIN_TIMELOCK_S: i64 = if cfg!(feature = "devnet") { 0 } else { 72 * 3_600 };
/// Compile-time floor on `ConfigParams::repin_delay_s`, the pin-only
/// re-allowlist queue (review O2; PLAN.md "Dependency changes: … re-allowlisted
/// by the multisig after a 24h delay"). `devnet` relaxes it to 0.
pub const MIN_REPIN_DELAY_S: i64 = if cfg!(feature = "devnet") { 0 } else { 24 * 3_600 };
/// Pinned dependency builds: 0 Pyth Core receiver, 1 Pyth Pro-compatible
/// receiver, 2 Wormhole Core, 3 Wormhole Pro, 4 Chainlink verifier, 5 Hawkeye.
pub const NUM_PINS: usize = 6;
pub const PIN_PYTH_CORE: usize = 0;
pub const PIN_PYTH_PRO: usize = 1;
pub const PIN_WORMHOLE_CORE: usize = 2;
pub const PIN_WORMHOLE_PRO: usize = 3;
pub const PIN_CHAINLINK: usize = 4;
pub const PIN_HAWKEYE: usize = 5;

/// Only the Pyth path (receivers and Wormhole receivers) can start an oracle
/// outage that pauses proofs. Chainlink is pin-checked on every rule-(c) use and
/// Hawkeye on every attached buy, so their redeploys only disable those paths;
/// they must never stop Pyth payouts.
pub const fn is_outage_pin(index: usize) -> bool {
    index <= PIN_WORMHOLE_PRO
}
/// Horizon and k buckets of the tables (format v2, docs/TABLES.md "Format v2").
/// k is the distance to the barrier in σ̂-sigmas, `|ln(S/B)| / (σ̂·√(τ/year))`.
pub const NH: usize = 4;
pub const NK: usize = 8;
/// Tables classes of a rung, from its `end_ts` alone (`logic::rung_class`; V2.3):
/// 0 other, 1 to-Monday (ends Monday 00:00 UTC). Not the caps classes
/// (`CLASS_COVER` / `CLASS_LADDER`).
pub const NCLASS: usize = 2;
pub const CLASS_OTHER: u8 = 0;
pub const CLASS_TO_MONDAY: u8 = 1;
/// docs/TABLES.md V2.16: to-Monday only for a window `end_ts − created_at` of at most 8 d.
pub const CLASS_WINDOW_MAX_S: i64 = 691_200;
/// docs/TABLES.md V2.13: buys (and seeds and re-anchors) accept prints at most 8 s old and at
/// most 2 s ahead of the chain clock (`validate_config` caps `buy_max_staleness_s`; the gates
/// use `min(max_future_skew_s, BUY_MAX_FUTURE_SKEW_S)`).
pub const MAX_BUY_STALENESS_S: i64 = 8;
pub const BUY_MAX_FUTURE_SKEW_S: i64 = 2;
/// docs/TABLES.md V2.19 (S3): the first tables version (none active) waits `min(timelock_s, 1 h)`,
/// a window in which `cancel_tables` can withdraw a mistaken first version.
pub const FIRST_TABLES_DELAY_S: i64 = 3_600;
/// docs/TABLES.md V2.19 (S6): the sales band's upper bound stays below D* 50 %, where a larger
/// smile always raises a down rung's D* (V2.15).
pub const MAX_DSTAR_BPS: u64 = 5_000;
/// Barrier directions in the tables: 0 down, 1 up. Up barriers need their own
/// path multiplier: at an up touch the mirror rung is worth Φ(−v/2) < ½, and the
/// GBM-implied m is 1.007–1.052 up versus 0.958–0.994 down (crates/airbag_math
/// REVIEW.md P3; review finding M3).
pub const NDIR: usize = 2;
pub const MAX_EVENTS: usize = 8;

pub const RUNG_LIVE: u8 = 1;
pub const RUNG_SETTLED: u8 = 2;
pub const OUTCOME_NONE: u8 = 0;
pub const OUTCOME_YES: u8 = 1;
pub const OUTCOME_NO: u8 = 2;
pub const TABLES_STAGED: u8 = 0;
pub const TABLES_ACTIVE: u8 = 1;
/// A staged version the admin withdrew before its ETA; it can never activate.
pub const TABLES_CANCELLED: u8 = 2;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Default, Debug, PartialEq, Eq)]
pub struct AssetConfig {
    pub enabled: bool,
    /// Pyth feed id (hermes id).
    pub pyth_feed_id: [u8; 32],
    /// Chainlink Data Streams v3 stream id (rule c, feature `chainlink`).
    pub chainlink_stream_id: [u8; 32],
    /// Claims above this cover need rule (b) or (c) (base units; PLAN: $1,000).
    pub size_threshold: u64,
    /// Phoenix asset id (SOL 0, BTC 1, ETH 2) and tick value in 1e-8 USD (feature `phoenix`).
    pub phoenix_asset_id: u32,
    pub phoenix_tick_e8: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Default, Debug, PartialEq, Eq)]
pub struct PinParams {
    pub program: Pubkey,
    pub program_data: Pubkey,
    pub slot: u64,
}

/// Every time and threshold the programs enforce, timelocked with the config.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Debug, PartialEq, Eq)]
pub struct PolicyParams {
    // touch proofs (PLAN.md "Trigger")
    pub arm_delay_s: i64,
    pub proof_grace_s: i64,
    pub max_conf_bps_single: u64,
    pub max_conf_bps_pair: u64,
    pub pair_min_sep_s: i64,
    pub pair_max_sep_s: i64,
    pub max_future_skew_s: i64,
    pub conf_k_num: i64,
    pub conf_k_den: i64,
    // fixing (PLAN.md "Rung settlement"; NOTES.md §5b)
    pub checkpoint_offsets_s: [i64; 5],
    pub checkpoint_max_lag_s: i64,
    pub checkpoint_max_conf_bps: u64,
    pub challenge_window_s: i64,
    pub fallback_after_s: i64,
    pub min_fallback_checkpoints: u8,
    // sales (PLAN.md "Sales conditions", "Locks")
    pub buy_max_staleness_s: i64,
    pub buy_max_conf_bps: u64,
    pub min_dstar_bps: u64,
    pub max_dstar_bps: u64,
    pub min_time_to_expiry_s: i64,
    pub final_lock_s: i64,
    pub event_lock_s: i64,
    // rung creation
    pub min_rung_duration_s: i64,
    // EWMA sampler
    pub vol_min_interval_s: i64,
    pub vol_max_age_s: i64,
    /// Sales and re-anchoring refuse an EWMA last sampled longer ago than this
    /// (review finding M6: a stalled sampler must not price sales on an old σ̂).
    pub vol_max_staleness_s: i64,
    // breakers (PLAN.md "Breakers")
    pub sigma_breaker_e2: u64,
    pub breaker_window_min_s: i64,
    pub breaker_window_max_s: i64,
    pub conf_breaker_bps: u64,
    pub conf_breaker_span_s: i64,
    pub breaker_cooldown_s: i64,
}

impl PolicyParams {
    /// PLAN.md values, with two deliberate changes:
    /// - buys accept prints up to 8 s old (PLAN says 2 s; the cap is `MAX_BUY_STALENESS_S`,
    ///   docs/TABLES.md V2.13) because the oracle spike measured publish → on-chain
    ///   latency of 2–4 s (NOTES.md §1.3); 2 s would reject most buys;
    /// - prints at most 10 s ahead of the chain clock are accepted (was 30 s),
    ///   so the 30 s arm delay is strictly larger than the accepted clock skew
    ///   (review P1-L6; `validate_config` requires `arm_delay_s >
    ///   max_future_skew_s`).
    pub const DEFAULT: PolicyParams = PolicyParams {
        arm_delay_s: 30,
        proof_grace_s: 3_600,
        max_conf_bps_single: 25,
        max_conf_bps_pair: 200,
        pair_min_sep_s: 1,
        pair_max_sep_s: 10,
        max_future_skew_s: 10,
        conf_k_num: 0,
        conf_k_den: 1,
        checkpoint_offsets_s: [0, 15, 30, 45, 60],
        checkpoint_max_lag_s: 10,
        checkpoint_max_conf_bps: 100,
        challenge_window_s: 600,
        fallback_after_s: 72 * 3_600,
        min_fallback_checkpoints: 3,
        buy_max_staleness_s: 8,
        buy_max_conf_bps: 25,
        min_dstar_bps: 100,
        max_dstar_bps: 3_500,
        min_time_to_expiry_s: 600,
        final_lock_s: 300,
        event_lock_s: 300,
        min_rung_duration_s: 3_600,
        vol_min_interval_s: 60,
        vol_max_age_s: 30,
        vol_max_staleness_s: 1_800,
        sigma_breaker_e2: 400,
        breaker_window_min_s: 240,
        breaker_window_max_s: 360,
        conf_breaker_bps: 25,
        conf_breaker_span_s: 30,
        breaker_cooldown_s: 1_800,
    };

    pub fn oracle(&self) -> OraclePolicy {
        OraclePolicy {
            arm_delay_s: self.arm_delay_s,
            proof_grace_s: self.proof_grace_s,
            max_conf_bps_single: self.max_conf_bps_single,
            max_conf_bps_pair: self.max_conf_bps_pair,
            pair_min_sep_s: self.pair_min_sep_s,
            pair_max_sep_s: self.pair_max_sep_s,
            max_future_skew_s: self.max_future_skew_s,
            conf_k_num: self.conf_k_num,
            conf_k_den: self.conf_k_den,
        }
    }

    pub fn fixing(&self) -> FixingPolicy {
        FixingPolicy {
            offsets_s: self.checkpoint_offsets_s,
            max_lag_s: self.checkpoint_max_lag_s,
            max_conf_bps: self.checkpoint_max_conf_bps,
            challenge_window_s: self.challenge_window_s,
            fallback_after_s: self.fallback_after_s,
            min_fallback_checkpoints: self.min_fallback_checkpoints,
        }
    }
}

/// The timelocked part of the config.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Debug, PartialEq, Eq)]
pub struct ConfigParams {
    /// The admin (Squads v4 vault). Part of the timelocked params so it can be
    /// rotated, e.g. on a Squads migration, without a program upgrade; the
    /// rotation is public for the whole timelock (review O5).
    pub admin: Pubkey,
    pub guardian: Pubkey,
    pub rung_factory: Pubkey,
    /// Delay of the general config queue (and tables); at least
    /// [`MIN_TIMELOCK_S`] (72 h) on mainnet builds.
    pub timelock_s: i64,
    /// Delay of the pin-only re-allowlist queue (`propose_repin` /
    /// `apply_repin`): at least [`MIN_REPIN_DELAY_S`] (24 h) on mainnet builds
    /// and at most `timelock_s`. It can only move an existing pin to a newer
    /// deploy slot of the same program (review O2).
    pub repin_delay_s: i64,
    /// pm-AMM ProgramData deploy slot (457,158,853): every CPI is refused otherwise.
    pub pm_amm_slot: u64,
    /// Pyth receivers whose `PriceUpdateV2` accounts are accepted.
    pub receivers: [Pubkey; 2],
    pub pins: [PinParams; NUM_PINS],
    pub assets: [AssetConfig; MAX_ASSETS],
    pub policy: PolicyParams,
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    /// Squads v4 vault; every admin instruction also rejects durable nonces.
    /// Always equal to `params.admin` (set on init and on every `apply_config`).
    pub admin: Pubkey,
    pub usdc_mint: Pubkey,
    pub params: ConfigParams,
    pub active_tables_version: u16,
    /// Guardian pauses: new sales and re-anchoring only, never payouts,
    /// expiries, settlement or reserves.
    pub sales_paused: bool,
    pub reanchor_paused: bool,
    /// Set when a pinned oracle dependency was redeployed; proofs stop and the
    /// proof window extends until the multisig re-pins it (PLAN.md "Safety").
    pub oracle_outage_since: i64,
    /// Accumulated outage time added to every proof deadline.
    pub proof_extension_s: i64,
    /// When the last oracle outage ended (0 = never). Checkpoint challenge
    /// windows cannot run during an outage (challenges are refused then), so a
    /// record made before this time gets a full window from it (review M2).
    pub last_outage_end: i64,
    pub rungs_created: u64,
    pub authority_bump: u8,
    pub bump: u8,
}

/// The queued config (`["pending_config"]`). Kept out of `Config` so the
/// account every instruction deserializes stays ~1.2 KB on the SBF stack.
#[account]
#[derive(InitSpace)]
pub struct PendingConfig {
    pub params: ConfigParams,
    /// ETA (0 = nothing queued).
    pub eta: i64,
    pub bump: u8,
}

/// The queued re-allowlisting of redeployed dependencies (`["pending_repin"]`,
/// review O2). Separate from the 72 h config queue: it waits only
/// `repin_delay_s` (24 h) and can do only one thing, move pin `i` to a NEWER
/// deploy slot of the same program and ProgramData. Any other pin change (a new
/// program, a new ProgramData address) still needs the 72 h config path.
#[account]
#[derive(InitSpace)]
pub struct PendingRepin {
    /// Bit `i` set: `pins[i].slot` becomes `slots[i]` on apply.
    pub mask: u8,
    pub slots: [u64; NUM_PINS],
    /// The ProgramData each re-pin was proposed for (checked again on apply,
    /// so a config applied in between cannot make a stale re-pin land).
    pub program_data: [Pubkey; NUM_PINS],
    /// ETA (0 = nothing queued).
    pub eta: i64,
    pub bump: u8,
}

impl VolState {
    /// The EWMA has at least one sample and the last one is at most
    /// `max_staleness_s` old.
    pub fn fresh(&self, now: i64, max_staleness_s: i64) -> bool {
        self.samples > 0 && now.saturating_sub(self.last_publish_time) <= max_staleness_s
    }
}

impl Config {
    pub fn receivers(&self) -> [[u8; 32]; 2] {
        [self.params.receivers[0].to_bytes(), self.params.receivers[1].to_bytes()]
    }

    /// Asset config for NEW business (sales, new rungs, re-anchoring, samplers):
    /// `None` when the asset is disabled.
    pub fn asset(&self, asset: u8) -> Option<&AssetConfig> {
        self.params.assets.get(asset as usize).filter(|a| a.enabled)
    }

    /// Asset config for the terms of rungs that already exist (touch proofs,
    /// checkpoints, settlement). Deliberately ignores `enabled`: disabling an
    /// asset stops new sales and rungs, never payouts or settlement of open ones
    /// (PLAN.md "Pause guardian"; review finding M1).
    pub fn asset_terms(&self, asset: u8) -> Option<&AssetConfig> {
        self.params.assets.get(asset as usize)
    }

    pub fn outage_active(&self) -> bool {
        self.oracle_outage_since != 0
    }
}

/// The claim terms of a rung, frozen when the rung is created (review P1-L1).
///
/// Proofs and expiries of the rung's claims read these, never the live config,
/// so a timelocked config change applies to NEW rungs only: it cannot make an
/// open claim unpayable (a longer arm delay, a shorter grace, a tighter conf
/// cap, a lower rule-(a) budget or another feed). A buyer sees, at buy time,
/// the terms that will pay the claim.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Default, Debug, PartialEq, Eq)]
pub struct RungTerms {
    pub arm_delay_s: i64,
    pub proof_grace_s: i64,
    pub max_conf_bps_single: u64,
    pub max_conf_bps_pair: u64,
    pub pair_min_sep_s: i64,
    pub pair_max_sep_s: i64,
    pub max_future_skew_s: i64,
    pub conf_k_num: i64,
    pub conf_k_den: i64,
    /// Rule-(a) payout budget of the rung (the asset's size threshold).
    pub size_threshold: u64,
    pub pyth_feed_id: [u8; 32],
    pub chainlink_stream_id: [u8; 32],
}

impl RungTerms {
    pub fn new(policy: &PolicyParams, asset: &AssetConfig) -> RungTerms {
        RungTerms {
            arm_delay_s: policy.arm_delay_s,
            proof_grace_s: policy.proof_grace_s,
            max_conf_bps_single: policy.max_conf_bps_single,
            max_conf_bps_pair: policy.max_conf_bps_pair,
            pair_min_sep_s: policy.pair_min_sep_s,
            pair_max_sep_s: policy.pair_max_sep_s,
            max_future_skew_s: policy.max_future_skew_s,
            conf_k_num: policy.conf_k_num,
            conf_k_den: policy.conf_k_den,
            size_threshold: asset.size_threshold,
            pyth_feed_id: asset.pyth_feed_id,
            chainlink_stream_id: asset.chainlink_stream_id,
        }
    }

    pub fn oracle(&self) -> OraclePolicy {
        OraclePolicy {
            arm_delay_s: self.arm_delay_s,
            proof_grace_s: self.proof_grace_s,
            max_conf_bps_single: self.max_conf_bps_single,
            max_conf_bps_pair: self.max_conf_bps_pair,
            pair_min_sep_s: self.pair_min_sep_s,
            pair_max_sep_s: self.pair_max_sep_s,
            max_future_skew_s: self.max_future_skew_s,
            conf_k_num: self.conf_k_num,
            conf_k_den: self.conf_k_den,
        }
    }
}

#[account]
#[derive(InitSpace)]
pub struct Rung {
    pub asset: u8,
    /// 0 Down ("S_T <= B"), 1 Up ("S_T >= H").
    pub direction: u8,
    pub barrier_e8: i64,
    pub end_ts: i64,
    /// The pm-AMM market (stored by address: ids can be squatted, INTERFACE.md §13.2.5).
    pub market: Pubkey,
    pub market_id: u64,
    pub yes_mint: Pubkey,
    pub no_mint: Pubkey,
    pub pm_vault: Pubkey,
    pub fixing: Pubkey,
    pub seed_price_bps: u16,
    pub created_at: i64,
    pub status: u8,
    pub outcome: u8,
    pub settled_at: i64,
    pub settle_value_e18: i128,
    pub settle_mode: u8,
    pub bump: u8,
    /// `Config.proof_extension_s` when the rung was created: the rung's proof
    /// deadline extends only by outage time accrued after that (review O4).
    pub extension_at_create: i64,
    /// Product class: 0 cover (Phoenix / weekend windows), 1 ladder (Hit
    /// Board). The vault caps each class at its share of the reserve.
    pub class: u8,
    /// Claim terms frozen at creation (review P1-L1).
    pub terms: RungTerms,
}

impl Rung {
    /// Outage time this rung's proof deadline is extended by (review O4).
    pub fn proof_extension(&self, cfg: &Config) -> i64 {
        airbag_guard::claim::rung_extension(cfg.proof_extension_s, self.extension_at_create)
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Default, Debug, PartialEq, Eq)]
pub struct CheckpointRecord {
    /// `fixing::CheckpointStatus` as u8.
    pub status: u8,
    pub publish_time: i64,
    pub prev_publish_time: i64,
    pub price: i64,
    pub conf: u64,
    pub exponent: i32,
    pub posted_slot: u64,
    /// Price in 1e-18 USD (common unit for Pyth and Chainlink).
    pub value_e18: i128,
    /// The price account (or Chainlink config account) the value came from.
    pub source: Pubkey,
    pub recorded_at: i64,
}

impl CheckpointRecord {
    pub fn view(&self) -> CheckpointView {
        CheckpointView {
            status: CheckpointStatus::from_u8(self.status).unwrap_or(CheckpointStatus::Empty),
            value_e18: self.value_e18,
            recorded_at: self.recorded_at,
        }
    }

    pub fn as_pyth(&self, t_k: i64) -> airbag_guard::pyth::Checkpoint {
        airbag_guard::pyth::Checkpoint {
            t_k,
            publish_time: self.publish_time,
            prev_publish_time: self.prev_publish_time,
            price: self.price,
            conf: self.conf,
            exponent: self.exponent,
            posted_slot: self.posted_slot,
        }
    }
}

#[account]
#[derive(InitSpace)]
pub struct Fixing {
    pub asset: u8,
    pub end_ts: i64,
    pub checkpoints: [CheckpointRecord; TOTAL_SLOTS],
    pub settled: bool,
    pub settle_mode: u8,
    pub settle_value_e18: i128,
    pub settled_at: i64,
    pub rungs_resolved: u32,
    pub bump: u8,
    /// The feeds this fixing settles on, frozen when its first rung is created
    /// (review P1-L1: a later config cannot move existing rungs to another feed).
    pub pyth_feed_id: [u8; 32],
    pub chainlink_stream_id: [u8; 32],
}

impl Fixing {
    pub fn views(&self) -> [CheckpointView; TOTAL_SLOTS] {
        let mut v = [CheckpointView::EMPTY; TOTAL_SLOTS];
        for (o, c) in v.iter_mut().zip(self.checkpoints.iter()) {
            *o = c.view();
        }
        v
    }

    /// Settlement views with every challenge window restarted at `outage_end`
    /// for records made before it: during an outage nobody could challenge them,
    /// so they are not final until a full window after it (review M2).
    pub fn views_after_outage(&self, outage_end: i64) -> [CheckpointView; TOTAL_SLOTS] {
        let mut v = self.views();
        for o in v.iter_mut() {
            o.recorded_at = o.recorded_at.max(outage_end);
        }
        v
    }
}

#[account]
#[derive(InitSpace)]
pub struct VolState {
    pub asset: u8,
    /// Annualised EWMA variance, I80F48 bits.
    pub var_bits: u128,
    pub last_price: i64,
    pub last_exponent: i32,
    pub last_publish_time: i64,
    pub samples: u64,
    /// Last |return| in sigmas × 1e4 (breaker telemetry).
    pub last_return_sigmas_e4: u64,
    pub bump: u8,
    /// The grid point of the last sample (P6/O1): the next sample must be the
    /// crossing print of the next grid point, in order.
    pub last_grid_ts: i64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Default, Debug, PartialEq, Eq)]
pub struct EventWindow {
    /// Scheduled print time (0 = unused slot).
    pub ts: i64,
    /// Bit i set = applies to asset i.
    pub asset_mask: u8,
    /// Event add-on e for claims whose window contains the event, bps of cover.
    pub addon_bps: u16,
}

/// Cells of one format-v2 grid: [asset][class][direction][horizon][k].
pub const GRID_CELLS: usize = MAX_ASSETS * NCLASS * NDIR * NH * NK;

/// Format v2 (docs/TABLES.md "Format v2", V2.1, V2.12): 3,264 B of Borsh.
///
/// The three 1,024-byte grids are boxed (heap), so deserialising `Tables` never
/// holds two copies of them in one 4 KB SBF stack frame (the unboxed layout
/// overflowed `Tables::try_deserialize_unchecked` by 448 B and `update_tables`
/// by 2.8 KB). Borsh and the IDL treat `Box<T>` as `T`: the bytes, the account
/// layout and the generated clients are those of the plain arrays.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct TablesParams {
    pub ewma_half_life_s: i64,
    /// Upper bounds of the horizon buckets (seconds to expiry).
    pub horizon_bounds_s: [u64; NH],
    /// Upper bounds of the k buckets (k × 1e4; the last, 65,535, is a sentinel:
    /// keys above the last bound fall in the last bucket anyway).
    pub k_bounds_e4: [u16; NK],
    /// Empirical path multiplier m >= 1, × 1e4, by [asset][class][direction][horizon][k].
    // the spelled-out array keeps the IDL a plain nested array (a type alias would become a defined type)
    #[allow(clippy::type_complexity)]
    pub path_mult_e4: Box<[[[[[u16; NK]; NH]; NDIR]; NCLASS]; MAX_ASSETS]>,
    /// Tail smile s > 0 for σ_eff = σ̂·s, × 1e4, by [asset][class][direction][horizon][k].
    #[allow(clippy::type_complexity)]
    pub smile_e4: Box<[[[[[u16; NK]; NH]; NDIR]; NCLASS]; MAX_ASSETS]>,
    /// Underwriting margin λ, bps.
    pub margin_bps: u16,
    /// Prover gas g, USDC base units.
    pub gas_usdc: u64,
    /// Stale-pool band in z units × 1e4 (|z_pool − z_anchor| <= max_dz).
    pub max_dz_e4: u16,
    pub events: [EventWindow; MAX_EVENTS],
    /// Horizon-boundary margin, bps of the boundary value: within it of a horizon
    /// boundary, the larger entry of the two neighbouring buckets applies, so a
    /// buyer cannot pick the second that lands in the cheaper bucket (review
    /// P1-L4; `logic::table_entry`).
    pub bucket_margin_bps: u16,
    /// k-axis margin, bps of log-price: the k keys are taken with the print moved
    /// this far toward and away from the barrier, and every k bucket in between
    /// applies (the larger entry), so a buyer cannot pick the print that lands in
    /// the cheaper bucket (V2.5, V2.13).
    pub k_margin_lp_bps: u16,
    /// The anchor grid's node points on the k axis (k × 1e4), one inside each k bucket (V2.12).
    pub k_nodes_e4: [u16; NK],
    /// The anchor grid's node points on the horizon axis (seconds), one inside each horizon bucket.
    pub h_nodes_s: [u32; NH],
    /// The pool anchor's smile at the node points, by [asset][class][direction][horizon][k]:
    /// interpolated bilinearly in (τ, k) at the print's own key (`logic::anchor_smile`, V2.12).
    #[allow(clippy::type_complexity)]
    pub anchor_smile_e4: Box<[[[[[u16; NK]; NH]; NDIR]; NCLASS]; MAX_ASSETS]>,
}

/// Borsh size of `TablesParams` (fixed-size; `InitSpace` cannot see through `Box`).
impl anchor_lang::Space for TablesParams {
    const INIT_SPACE: usize = 8 + 8 * NH + 2 * NK + 2 * (2 * GRID_CELLS) + 2 + 8 + 2 + MAX_EVENTS * EventWindow::INIT_SPACE + 2 + 2
        + 2 * NK
        + 4 * NH
        + 2 * GRID_CELLS;
}

#[account]
#[derive(InitSpace)]
pub struct Tables {
    pub version: u16,
    pub status: u8,
    pub staged_at: i64,
    pub activates_at: i64,
    pub params: TablesParams,
    pub bump: u8,
}

/// Staging kinds (review P1-H1).
pub const STAGE_KIND_CONFIG: u8 = 0;
pub const STAGE_KIND_TABLES: u8 = 1;

const fn max_usize(a: usize, b: usize) -> usize {
    if a > b {
        a
    } else {
        b
    }
}

/// Bytes a stage can hold: the Borsh size of the larger of `ConfigParams`
/// (1,237 B) and `TablesParams` (3,264 B). Both are fixed-size, so their Borsh size is
/// their `INIT_SPACE`.
pub const STAGE_CAPACITY: usize = max_usize(ConfigParams::INIT_SPACE, TablesParams::INIT_SPACE);

/// Largest chunk one `stage_write` accepts. Chosen so that every chunk the
/// program accepts also fits a Squads v4 `vault_transaction_create` wrapping it
/// in one 1,232-byte packet, with a priority fee and a compute-unit limit
/// (tests/litesvm/src/squads.rs computes the wire size from the Squads v4
/// layout; docs/CU_TABLE.md §4).
pub const STAGE_CHUNK_MAX: usize = 620;

/// The Borsh length of the staged object of `kind`, or `None` for an unknown kind.
pub const fn stage_len(kind: u8) -> Option<usize> {
    match kind {
        STAGE_KIND_CONFIG => Some(ConfigParams::INIT_SPACE),
        STAGE_KIND_TABLES => Some(TablesParams::INIT_SPACE),
        _ => None,
    }
}

/// A staged config or tables write (`["stage", kind]`, review P1-H1).
///
/// `ConfigParams` is 1,237 B of Borsh, more than a whole 1,232 B packet, so it
/// can never be an instruction argument. It is written here in chunks
/// (`stage_write`), then consumed whole by `initialize_config`,
/// `propose_config` or `update_tables`, each of which names the sha256 of the
/// bytes it expects. The writer is fixed per session: the program's upgrade
/// authority for the config before `initialize_config`, the admin afterwards.
/// A write at offset 0 starts a new session (zero-filled).
#[account]
pub struct Stage {
    pub kind: u8,
    /// Who opened the current session (default = no session).
    pub writer: Pubkey,
    /// Exactly `stage_len(kind)` bytes during a session, empty otherwise.
    pub bytes: Vec<u8>,
    pub bump: u8,
}

impl Stage {
    pub const SPACE: usize = 1 + 32 + 4 + STAGE_CAPACITY + 1;
}

// Compile-time size bounds. Borsh materialises accounts on the 4 KB SBF stack
// during validation, so the hot accounts must stay small (the queued config
// lives in `PendingConfig` for this reason; docs/ARCHITECTURE.md §3).
const _: () = assert!(8 + Config::INIT_SPACE < 1_400);
const _: () = assert!(8 + PendingConfig::INIT_SPACE < 1_400);
const _: () = assert!(8 + Fixing::INIT_SPACE < 800);
const _: () = assert!(8 + Tables::INIT_SPACE < 4_000);
const _: () = assert!(8 + Rung::INIT_SPACE < 400);
const _: () = assert!(STAGE_CAPACITY >= ConfigParams::INIT_SPACE && STAGE_CAPACITY >= TablesParams::INIT_SPACE);
const _: () = assert!(8 + PendingRepin::INIT_SPACE < 400);
