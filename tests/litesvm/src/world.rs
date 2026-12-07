//! A booted deployment (config, vault, tables, samplers, team capital) plus
//! the host replicas the suites compare the VM against:
//! - the buy gate (`airbag_guard::pricing`, the same code the program runs),
//! - the bit-exact pm-AMM replica and the floored quote (`airbag_math`), the
//!   functions `programs/airbag_claims/tests/lifecycle.rs` is built on,
//! - USDC conservation over every token account the suites create.

use airbag_guard::pricing;
use airbag_guard::BarrierDirection;
use airbag_math::pm_amm::{Guards, MarketState};
use airbag_math::I80F48;
use anchor_lang::AccountDeserialize;
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;

use crate::airbag::*;
use crate::env::*;
use crate::pyth::*;

pub const USD: u64 = 1_000_000;
pub const BTC: u8 = 1;
pub const SOL: u8 = 0;
pub const DOWN: u8 = 0;
pub const UP: u8 = 1;
pub const TABLES_V: u16 = 1;

/// The real archived BTC/USD print (spikes/oracles/fixtures/archived_payload.btc_usd.json):
/// 61,916.38091926 USD, conf 42.87 (6.9 bps), published 2026-11-20T00:00:00Z.
pub const P_BTC: i64 = 1_795_132_800;

pub struct World {
    pub env: Env,
    pub actors: Actors,
    pub k: Keys,
    /// Lookup table of the deployment's static accounts (config, vault, tables,
    /// samplers, pins, programs): `create_rung + seed_rung` is v0 + ALT since
    /// `seed_rung` reads a print (P1-M2).
    pub alt: solana_message::AddressLookupTableAccount,
    /// Every USDC token account a suite created (conservation check).
    pub usdc_accounts: Vec<(String, Address)>,
    pub usdc_supply0: u64,
    pub team_wallet: Address,
    nonce: u64,
}

/// Tables used by the suites (format v2): neutral smile, m = 1.25 for every
/// cell (both classes), λ = 30 % (P0_STATUS §5.3), g = $0.10, max Δz = 0.10,
/// the launch k bounds and a 10 bps k margin.
pub fn suite_tables() -> airbag_rungs::TablesParams {
    use airbag_rungs::{MAX_ASSETS, NCLASS, NDIR, NH, NK};
    let mut t = airbag_rungs::logic::neutral_tables();
    *t.path_mult_e4 = [[[[[12_500; NK]; NH]; NDIR]; NCLASS]; MAX_ASSETS];
    t.margin_bps = 3_000;
    t
}

impl World {
    /// Deploy and configure everything at `start`; sales open at
    /// `start + 72 h + 60 s`. The first tables version could activate after 1 h
    /// (docs/TABLES.md V2.18, V2.19 S3, `tables_v2::first_tables_activate_at_once`); the boot keeps
    /// the 72 h wait of the earlier bootstrap so every recorded time line is unchanged. The vault
    /// boots with PLAN's Starter params (5 × V, $25K seeds, one book) so the
    /// $20K rungs exercise depth; `tests/hardening.rs` boots the v2 launch
    /// default (`VaultParams::recoverable_first`) with `boot_custom`.
    pub fn boot(start: i64) -> World {
        World::boot_with(Env::new(), start)
    }

    pub fn boot_with(env: Env, start: i64) -> World {
        World::boot_custom(env, start, |a, k| airbag_vault::VaultParams::starter(a.admin.pubkey(), a.keeper.pubkey(), a.guardian.pubkey(), k.treasury_usdc), 100_000 * USD)
    }

    /// Boot with chosen vault params and team deposit.
    pub fn boot_custom(env: Env, start: i64, vault_params: impl Fn(&Actors, &Keys) -> airbag_vault::VaultParams, deposit: u64) -> World {
        World::boot_tables(env, start, vault_params, deposit, suite_tables())
    }

    /// As [`World::boot`] with chosen tables as the active version 1.
    pub fn boot_with_tables(start: i64, tables: airbag_rungs::TablesParams) -> World {
        World::boot_tables(
            Env::new(),
            start,
            |a, k| airbag_vault::VaultParams::starter(a.admin.pubkey(), a.keeper.pubkey(), a.guardian.pubkey(), k.treasury_usdc),
            100_000 * USD,
            tables,
        )
    }

    /// Boot with chosen vault params, team deposit and tables.
    pub fn boot_tables(
        env: Env,
        start: i64,
        vault_params: impl Fn(&Actors, &Keys) -> airbag_vault::VaultParams,
        deposit: u64,
        tables: airbag_rungs::TablesParams,
    ) -> World {
        World::boot_tables_config(env, start, vault_params, deposit, tables, |_| {})
    }

    /// As [`World::boot`] with the default config edited by `config` before
    /// `initialize_config` (e.g. the Phoenix asset id of the localnet exchange).
    pub fn boot_with_config(env: Env, start: i64, config: impl Fn(&mut airbag_rungs::ConfigParams)) -> World {
        World::boot_tables_config(
            env,
            start,
            |a, k| airbag_vault::VaultParams::starter(a.admin.pubkey(), a.keeper.pubkey(), a.guardian.pubkey(), k.treasury_usdc),
            100_000 * USD,
            suite_tables(),
            config,
        )
    }

    fn boot_tables_config(
        env: Env,
        start: i64,
        vault_params: impl Fn(&Actors, &Keys) -> airbag_vault::VaultParams,
        deposit: u64,
        tables: airbag_rungs::TablesParams,
        config: impl Fn(&mut airbag_rungs::ConfigParams),
    ) -> World {
        let mut w = World::boot_unactivated_config(env, start, vault_params, deposit, tables, config);
        w.env.set_time(start + 72 * 3_600 + 60);
        let ix = Ix::new(&w.k, &w.actors);
        let i7 = ix.activate_tables(TABLES_V);
        let i8 = ix.set_pause(&w.actors.admin.pubkey(), false, false);
        let cranker = w.actors.cranker.insecure_clone();
        let admin = w.actors.admin.insecure_clone();
        w.env.send("activate_tables", &[i7], &cranker, &[]).expect_ok();
        w.env.send("set_pause (open sales)", &[i8], &admin, &[]).expect_ok();
        w.check_usdc();
        w
    }

    /// Everything up to the tables activation at `start` (config, vault, tables v1 staged,
    /// samplers, team deposit); sales stay paused and no tables version is active.
    pub fn boot_unactivated(
        env: Env,
        start: i64,
        vault_params: impl Fn(&Actors, &Keys) -> airbag_vault::VaultParams,
        deposit: u64,
        tables: airbag_rungs::TablesParams,
    ) -> World {
        World::boot_unactivated_config(env, start, vault_params, deposit, tables, |_| {})
    }

    fn boot_unactivated_config(
        mut env: Env,
        start: i64,
        vault_params: impl Fn(&Actors, &Keys) -> airbag_vault::VaultParams,
        deposit: u64,
        tables: airbag_rungs::TablesParams,
        config: impl Fn(&mut airbag_rungs::ConfigParams),
    ) -> World {
        env.set_time(start);
        let actors = Actors::new();
        let k = Keys::new(&actors);
        for who in [&actors.deployer, &actors.admin, &actors.guardian, &actors.factory, &actors.keeper, &actors.prover, &actors.cranker, &actors.treasury_owner] {
            env.fund(&who.pubkey(), 100_000_000_000);
        }
        // MarketAuthority pays ~0.0392 SOL of pm-AMM rent per market; the
        // VaultAuthority pays each LpPosition's rent (INTERFACE.md §2).
        env.fund(&k.market_authority, 2_000_000_000);
        env.fund(&k.vault_authority, 1_000_000_000);
        let team_wallet = env.give_usdc(&actors.admin.pubkey(), 300_000 * USD);
        env.put_token_account(&k.treasury_usdc, &USDC, &actors.treasury_owner.pubkey(), 0);
        let prover_usdc = env.give_usdc(&actors.prover.pubkey(), 0);
        let supply0 = env.mint_supply(&USDC);
        let alt = env.create_alt("deployment", &deployment_alt_addresses(&k));
        let mut w = World { env, actors, k, alt, usdc_accounts: Vec::new(), usdc_supply0: supply0, team_wallet, nonce: 0 };
        for (n, a) in [
            ("team wallet", w.team_wallet),
            ("reserve", w.k.reserve),
            ("creator fee ATA", w.k.creator_usdc),
            ("DAO fee ATA", w.k.dao_usdc),
            ("fee pool", w.k.fee_pool),
            ("bounty pool", w.k.bounty_pool),
            ("captains pool", w.k.captains_pool),
            ("treasury", w.k.treasury_usdc),
            ("prover", prover_usdc),
        ] {
            w.track(n, a);
        }

        let mut params = airbag_rungs::logic::default_config_params(w.actors.admin.pubkey(), w.actors.guardian.pubkey(), w.actors.factory.pubkey());
        config(&mut params);
        let vp = vault_params(&w.actors, &w.k);
        w.boot_config(params, vp, tables);
        let ix = Ix::new(&w.k, &w.actors);
        let i4 = ix.init_vol(BTC, 5_000);
        let i5 = ix.init_vol(SOL, 8_000);
        let i6 = ix.team_deposit(&w.team_wallet, deposit);
        let admin = w.actors.admin.insecure_clone();
        w.env.send("init_vol (BTC)", &[i4], &admin, &[]).expect_ok();
        w.env.send("init_vol (SOL)", &[i5], &admin, &[]).expect_ok();
        w.env.send("team_deposit", &[i6], &admin, &[]).expect_ok();
        w
    }

    /// The one-time initialisation, every transaction under the packet limit
    /// (review P1-H1): the deployer stages `ConfigParams` in chunks and
    /// initialises from its sha256; the vault is initialised directly; the
    /// admin stages the tables and queues them by hash.
    pub fn boot_config(&mut self, params: airbag_rungs::ConfigParams, vp: airbag_vault::VaultParams, tables: airbag_rungs::TablesParams) {
        let deployer = self.actors.deployer.insecure_clone();
        let admin = self.actors.admin.insecure_clone();
        let bytes = borsh_bytes(&params);
        let ix = Ix::new(&self.k, &self.actors);
        for (i, c) in ix.stage_chunks(&deployer.pubkey(), airbag_rungs::STAGE_KIND_CONFIG, &bytes).into_iter().enumerate() {
            self.env.send(&format!("stage_write (config chunk {i}, deployer)"), &[c], &deployer, &[]).expect_ok();
        }
        let i1 = ix.initialize_config(airbag_rungs::logic::stage_hash(&bytes));
        let i2 = ix.initialize_vault(vp);
        self.env.send("initialize_config (from the stage)", &[i1], &deployer, &[]).expect_ok();
        self.env.send("initialize_vault", &[i2], &deployer, &[]).expect_ok();
        self.stage_tables_and_update(TABLES_V, &tables).expect_ok();
        let _ = admin;
    }

    /// Admin: stage `params` and propose them (review P1-H1). Returns the
    /// `propose_config` report.
    pub fn stage_and_propose_config(&mut self, params: &airbag_rungs::ConfigParams) -> TxReport {
        let admin = self.actors.admin.insecure_clone();
        let bytes = borsh_bytes(params);
        self.stage(&admin, airbag_rungs::STAGE_KIND_CONFIG, &bytes);
        let i = self.ix().propose_config(&admin.pubkey(), airbag_rungs::logic::stage_hash(&bytes));
        self.env.send("propose_config (from the stage)", &[i], &admin, &[])
    }

    /// Admin: stage `tables` and queue them as `version`.
    pub fn stage_tables_and_update(&mut self, version: u16, tables: &airbag_rungs::TablesParams) -> TxReport {
        let admin = self.actors.admin.insecure_clone();
        let bytes = borsh_bytes(tables);
        self.stage(&admin, airbag_rungs::STAGE_KIND_TABLES, &bytes);
        let i = self.ix().update_tables(version, airbag_rungs::logic::stage_hash(&bytes));
        self.env.send("update_tables (from the stage)", &[i], &admin, &[])
    }

    /// `writer` stages `bytes` of `kind`, one transaction per chunk.
    pub fn stage(&mut self, writer: &Keypair, kind: u8, bytes: &[u8]) {
        let what = if kind == airbag_rungs::STAGE_KIND_CONFIG { "config" } else { "tables" };
        for (i, c) in self.ix().stage_chunks(&writer.pubkey(), kind, bytes).into_iter().enumerate() {
            self.env.send(&format!("stage_write ({what} chunk {i})"), &[c], writer, &[]).expect_ok();
        }
    }

    /// An independent copy (counterfactual runs on the same state).
    pub fn fork(&self) -> World {
        World {
            env: self.env.fork(),
            actors: Actors::new(),
            k: Keys::new(&self.actors),
            alt: self.alt.clone(),
            usdc_accounts: self.usdc_accounts.clone(),
            usdc_supply0: self.usdc_supply0,
            team_wallet: self.team_wallet,
            nonce: self.nonce,
        }
    }

    pub fn ix(&self) -> Ix<'_> {
        Ix::new(&self.k, &self.actors)
    }

    pub fn track(&mut self, name: &str, a: Address) {
        if !self.usdc_accounts.iter().any(|(_, x)| *x == a) {
            self.usdc_accounts.push((name.to_string(), a));
        }
    }

    pub fn usdc(&self, a: &Address) -> u64 {
        self.env.token_balance(a)
    }

    /// USDC conservation to the base unit: the tracked accounts hold the whole
    /// supply, and the supply never changed after setup.
    pub fn check_usdc(&self) {
        let supply = self.env.mint_supply(&USDC);
        assert_eq!(supply, self.usdc_supply0, "USDC supply changed");
        let held: u64 = self.usdc_accounts.iter().map(|(_, a)| self.usdc(a)).sum();
        if held != supply {
            for (n, a) in &self.usdc_accounts {
                println!("  {n:<24} {a} {}", self.usdc(a));
            }
        }
        assert_eq!(held, supply, "USDC conservation over every tracked account");
    }

    pub fn read<T: AccountDeserialize>(&self, a: &Address) -> T {
        let d = self.env.data(a);
        T::try_deserialize(&mut &d[..]).unwrap_or_else(|e| panic!("decode {a}: {e:?}"))
    }

    pub fn market(&self, r: &RungKeys) -> MarketState {
        MarketState::decode(&self.env.data(&r.market)).expect("market decodes")
    }

    pub fn guards(&self, r: &RungKeys) -> Guards {
        Guards { yes_supply: self.env.mint_supply(&r.yes_mint), no_supply: self.env.mint_supply(&r.no_mint), vault_amount: self.usdc(&r.pm_vault) }
    }

    /// A buyer with SOL and `usdc` USDC.
    pub fn buyer(&mut self, label: &str, usdc: u64) -> Keypair {
        let b = kp(&format!("buyer/{label}"));
        self.env.fund(&b.pubkey(), 10_000_000_000);
        let a = self.env.give_usdc(&b.pubkey(), usdc);
        self.usdc_supply0 = self.env.mint_supply(&USDC);
        self.track(&format!("buyer {label}"), a);
        b
    }

    pub fn next_nonce(&mut self) -> u64 {
        self.nonce += 1;
        self.nonce
    }

    // ------------------------------------------------------------ gate replica

    /// The buy gate's D* for a spot print (same functions as `buy.rs::gates`): the premium
    /// entry (`premium_entries` + `premium_entry`: the frozen class's entry and, for a
    /// Monday-00:00 rung of class OTHER in its last 8.8 d, the to-Monday one, docs/TABLES.md
    /// V2.19 S1; the premium's M and loading floor, V2.20), the anchor D* at the anchor smile
    /// of the print's own k (V2.12; `seed_rung`, `reanchor` and the pool band) and the up
    /// refusal at the larger s (V2.15). The class takes the Rung's frozen `created_at`, or
    /// `now` for a rung not created yet (create + seed in one transaction).
    pub fn gate(&self, r: &RungKeys, spot_e8: i64, now: i64) -> Gate {
        let cfg: airbag_rungs::Config = self.read(&self.k.config);
        let t: airbag_rungs::Tables = self.read(&Keys::tables(cfg.active_tables_version));
        let vol: airbag_rungs::VolState = self.read(&Keys::vol(r.asset));
        let created_at = if self.env.data(&r.rung).is_empty() { now } else { self.read::<airbag_rungs::Rung>(&r.rung).created_at };
        let tau = r.end_ts - now;
        let spot = pricing::price_to_fixed(spot_e8, -8).unwrap();
        let barrier = pricing::barrier_to_fixed(r.barrier_e8).unwrap();
        let (parts, keys, sigma_hat) = pricing::table_keys(spot, barrier, vol.var_bits, tau, t.params.k_margin_lp_bps).unwrap();
        let class = airbag_rungs::logic::rung_class(r.end_ts, created_at);
        let (frozen, alt) =
            airbag_rungs::logic::premium_entries(&t.params, r.asset, class, r.direction, r.end_ts, tau, keys.k_lo_e4, keys.k_hi_e4).unwrap();
        let s_anchor = airbag_rungs::logic::anchor_smile(&t.params, r.asset, class, r.direction, tau, keys.k_e4).unwrap();
        let dir = BarrierDirection::from_u8(r.direction).unwrap();
        let entry = pricing::premium_entry(dir, &parts, vol.var_bits, sigma_hat, keys.k_lo_e4, frozen, alt).unwrap();
        let dstar_anchor = pricing::dstar_parts(dir, &parts, pricing::sigma_eff(vol.var_bits, s_anchor).unwrap()).unwrap();
        let event_bps = airbag_rungs::logic::event_addon_bps(&t.params, r.asset, now, r.end_ts);
        let params = pricing::premium_params(entry.path_mult_e4, t.params.margin_bps, event_bps, t.params.gas_usdc).unwrap();
        Gate {
            dstar: entry.dstar,
            dstar_anchor,
            smile_e4: entry.smile_e4,
            s_anchor_e4: s_anchor,
            up_refused: entry.refused,
            m_e4: entry.path_mult_e4,
            params,
            max_dz: pricing::e4_to_fixed(t.params.max_dz_e4 as u64).unwrap(),
            entry,
            frozen,
        }
    }

    /// A spot price whose anchor z (the anchor D*, V2.12) equals the pool's z (bisection),
    /// i.e. the print a keeper-anchored pool would see.
    pub fn spot_matching_pool(&self, r: &RungKeys, now: i64) -> i64 {
        let z_pool = pricing::pool_z(&self.market(r)).unwrap();
        self.spot_for_z(r, now, z_pool)
    }

    pub fn spot_for_z(&self, r: &RungKeys, now: i64, z_target: I80F48) -> i64 {
        // D* falls as spot moves away from the barrier on its safe side.
        let b = r.barrier_e8;
        let (mut lo, mut hi) = if r.direction == DOWN { (b + 1, b * 3 / 2) } else { (b * 2 / 3, b - 1) };
        for _ in 0..80 {
            let mid = lo + (hi - lo) / 2;
            let z = pricing::anchor_z(self.gate(r, mid, now).dstar_anchor).unwrap();
            // Down: z decreases with spot. Up: z increases with spot.
            let too_high_z = z > z_target;
            if (r.direction == DOWN) == too_high_z {
                lo = mid;
            } else {
                hi = mid;
            }
            if hi - lo <= 1 {
                break;
            }
        }
        lo
    }

    /// Spot that puts the anchor D* at `p` (seed-price planning).
    pub fn spot_for_dstar(&self, r: &RungKeys, now: i64, p: f64) -> i64 {
        let z = pricing::anchor_z(I80F48::from_num(p)).unwrap();
        self.spot_for_z(r, now, z)
    }

    // ------------------------------------------------------------ flows

    /// Sample the volatility EWMA at grid point `g` with a crossing print
    /// (prev = g − 1, publish = g), sent at `g + 2`. Returns the report.
    pub fn vol_sample(&mut self, asset: u8, feed: [u8; 32], price_e8: i64, g: i64, label: &str) -> TxReport {
        if self.env.now() < g + 2 {
            self.env.set_time(g + 2);
        }
        let p = self.env.inject_print(&format!("vol/{asset}/{g}"), Print { prev_publish_time: Some(g - 1), ..Print::new(feed, price_e8, g) });
        let i = self.ix().vol_sample(asset, TABLES_V, &p, &REC_PRO);
        let c = self.actors.cranker.insecure_clone();
        self.env.send(label, &[i], &c, &[])
    }

    /// A Pythnet-gap print: one aggregate whose `(prev, publish]` spans every
    /// grid point since the sampler's last one, published at `g` (the
    /// documented catch-up path of `logic::vol_step`). Used to jump idle time.
    pub fn vol_catch_up(&mut self, asset: u8, feed: [u8; 32], price_e8: i64, g: i64) -> TxReport {
        let vol: airbag_rungs::VolState = self.read(&Keys::vol(asset));
        if self.env.now() < g + 2 {
            self.env.set_time(g + 2);
        }
        let p = self.env.inject_print(
            &format!("volgap/{asset}/{g}"),
            Print { prev_publish_time: Some(vol.last_grid_ts + 1), ..Print::new(feed, price_e8, g) },
        );
        let i = self.ix().vol_sample(asset, TABLES_V, &p, &REC_PRO);
        let c = self.actors.cranker.insecure_clone();
        self.env.send("vol_sample (gap catch-up)", &[i], &c, &[])
    }

    /// `create_rung` + `seed_rung` in one v0 transaction, with a fresh print
    /// at the spot whose oracle anchor D* equals the seed price (the keeper's
    /// honest seed; `seed_rung` checks it, P1-M2).
    pub fn create_and_seed(&mut self, r: &RungKeys, seed_bps: u16, seed: u64, label: &str) -> TxReport {
        let now = self.env.now();
        let spot = self.spot_for_dstar(r, now, seed_bps as f64 / 10_000.0);
        self.create_and_seed_at(r, seed_bps, seed, label, spot)
    }

    /// As [`World::create_and_seed`] with the seed print at `spot` (1e-8 USD).
    pub fn create_and_seed_at(&mut self, r: &RungKeys, seed_bps: u16, seed: u64, label: &str, spot: i64) -> TxReport {
        let feed = if r.asset == BTC { FEED_BTC } else { FEED_SOL };
        let now = self.env.now();
        let pu = self.env.inject_print(&format!("seed/{}/{now}", r.market_id), Print::new(feed, spot, now - 1));
        let i1 = self.ix().create_rung(r, seed_bps, "AIRBAG TEST RUNG");
        let i2 = self.ix().seed_rung(r, seed, &pu, &REC_PRO);
        let (f, kpr) = (self.actors.factory.insecure_clone(), self.actors.keeper.insecure_clone());
        let alt = self.alt.clone();
        let rep = self.env.send_v0(label, &[i1, i2], &f, &[&kpr], &[alt]);
        if rep.ok {
            self.track(&format!("pm vault {}", r.market_id), r.pm_vault);
            self.track(&format!("escrow usdc {}", r.market_id), r.escrow_usdc);
        }
        rep
    }

    pub fn init_escrow(&mut self, r: &RungKeys) -> TxReport {
        let i = self.ix().init_rung_escrow(r, &self.actors.cranker.pubkey());
        let c = self.actors.cranker.insecure_clone();
        self.env.send("init_rung_escrow", &[i], &c, &[])
    }

    /// The fresh Full print a buyer would post right before buying (published
    /// 2 s before `now`).
    pub fn buy_print(&mut self, r: &RungKeys, spot_e8: i64, label: &str) -> Address {
        let feed = if r.asset == BTC { FEED_BTC } else { FEED_SOL };
        let now = self.env.now();
        self.env.inject_print(label, Print::new(feed, spot_e8, now - 2))
    }

    /// Price a buy exactly as the program will (floored quote at the gate's
    /// D*, F7) from the live market account.
    pub fn quote(&self, r: &RungKeys, spot_e8: i64, cover: u64) -> (Gate, airbag_math::ClaimQuote) {
        let now = self.env.now();
        let g = self.gate(r, spot_e8, now);
        let q = airbag_math::claim_quote_floored(&self.market(r), now, cover, &g.params, g.dstar, Some(&self.guards(r)), u64::MAX).expect("quote");
        (g, q)
    }
}

pub struct Gate {
    /// The premium's loading floor (the entry's D*; V2.20 with the S1 alternative ⌈max m·D* / M⌉).
    pub dstar: I80F48,
    /// The anchor D* (the anchor smile at the print's own k): seeds, re-anchors, the pool band.
    pub dstar_anchor: I80F48,
    pub smile_e4: u16,
    pub s_anchor_e4: u16,
    /// `buy_claim` / `seed_rung` refuse this up rung (`SmileNotMonotone`, V2.15).
    pub up_refused: bool,
    /// The premium's path multiplier (V2.20 with the S1 alternative: the larger m).
    pub m_e4: u16,
    pub params: airbag_math::PremiumParams,
    pub max_dz: I80F48,
    /// `pricing::premium_entry` as `buy_claim` computes it (both D*s for the sales band).
    pub entry: pricing::PremiumEntry,
    /// The frozen class's own `(m, s)`.
    pub frozen: (u16, u16),
}

/// The deployment's static accounts, for one lookup table shared by every
/// `create_rung + seed_rung` (program ids of top-level instructions stay
/// static keys, as v0 requires).
pub fn deployment_alt_addresses(k: &Keys) -> Vec<Address> {
    let (rpd, wpd) = print_pin_accounts(&REC_PRO);
    let (rpd_c, wpd_c) = print_pin_accounts(&REC_CORE);
    vec![
        k.config,
        k.market_authority,
        USDC,
        METAPLEX,
        PM_AMM,
        program_data_of(&PM_AMM),
        SYSVAR_INSTRUCTIONS,
        SYSVAR_RENT,
        SYSTEM,
        TOKEN,
        k.vault,
        k.vault_authority,
        k.reserve,
        Keys::tables(TABLES_V),
        Keys::vol(BTC),
        Keys::vol(SOL),
        rpd,
        wpd,
        rpd_c,
        wpd_c,
    ]
}

/// Borsh bytes of a staged object.
pub fn borsh_bytes<T: anchor_lang::AnchorSerialize>(v: &T) -> Vec<u8> {
    let mut b = Vec::new();
    v.serialize(&mut b).expect("borsh");
    b
}

/// Deterministic 48-bit market ids (ids are a global namespace; the keeper
/// draws them at random, INTERFACE.md §13.2.5).
pub fn market_id(label: &str) -> u64 {
    use sha2::{Digest, Sha256};
    let h = Sha256::digest(label.as_bytes());
    (u64::from_le_bytes(h[..8].try_into().unwrap()) & ((1 << 48) - 1)).max(1)
}

/// A booted deployment with one live, seeded BTC Down rung and a fresh
/// sampler, ready to sell (the fixture of the adversarial suites).
pub struct Live {
    pub w: World,
    pub r: RungKeys,
    pub alt: solana_message::AddressLookupTableAccount,
    pub l: crate::flows::Ledger,
}

impl Live {
    /// Rung "S_T <= barrier_e8" ending at `end_ts`, created and seeded
    /// ($20K at the D* of a 62,900 spot) at P_BTC − 7,138 s.
    pub fn new(label: &str, barrier_e8: i64, end_ts: i64) -> Live {
        let mut w = World::boot(P_BTC - 4 * 86_400 - 3_600);
        let g1 = P_BTC - 7_200;
        w.vol_sample(BTC, FEED_BTC, 6_290_000_000_000, g1, "vol_sample (start)").expect_ok();
        w.vol_sample(BTC, FEED_BTC, 6_291_000_000_000, g1 + 60, "vol_sample (sample)").expect_ok();
        let now = g1 + 62;
        w.env.set_time(now);
        let r = RungKeys::new(BTC, DOWN, barrier_e8, end_ts, market_id(label));
        // seed at the anchor D* of a 62,900 spot, or at 8 % when that is outside the sales band
        let d = w.gate(&r, 6_290_000_000_000, now).dstar_anchor.to_num::<f64>();
        let d = if (0.01..=0.35).contains(&d) { d } else { 0.08 };
        let seed_bps = ((d * 10_000.0).round() as u16).clamp(100, 9_900);
        let reserve = w.k.reserve;
        w.create_and_seed(&r, seed_bps, 20_000 * USD, "create_rung + seed_rung").expect_ok();
        w.init_escrow(&r).expect_ok();
        let alt = w.env.create_alt(label, &crate::flows::rung_alt_addresses(&w, &r));
        let mut l = w.ledger_from_chain();
        l.reserve0 = w.usdc(&reserve) + 20_000 * USD;
        l.seeded = 20_000 * USD;
        Live { w, r, alt, l }
    }
}
