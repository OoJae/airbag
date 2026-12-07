//! Each flow sends the real transaction AND applies the same step to a host
//! ledger built from the functions `programs/airbag_claims/tests/lifecycle.rs`
//! uses (bit-exact pm-AMM replica, floored quote, `buy_cost`, `claim_payable`,
//! `fee_split`), then asserts the VM agrees to the base unit: every tracked
//! USDC account, the pm-AMM market account (byte-for-byte state), the claim
//! account, the escrow books (I2), the vault lock books (I1/I8) and the claim
//! states (I3).

use std::collections::BTreeMap;

use airbag_claims::state::{Claim, RungEscrow};
use airbag_guard::claim::ClaimStatus;
use airbag_guard::pricing;
use airbag_guard::pyth::TouchRule;
use airbag_math::pm_amm::{self, Direction, LpPosition};
use airbag_vault::state::{RungInventory, Vault};
use anchor_lang::{AnchorDeserialize, Discriminator};
use base64::Engine;
use solana_address::Address;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_message::AddressLookupTableAccount;
use solana_signer::Signer;

use crate::airbag::*;
use crate::env::*;
use crate::world::*;

#[derive(Debug)]
pub struct ClaimRec {
    pub rung: Address,
    pub owner: Keypair,
    pub nonce: u64,
    pub addr: Address,
    pub cover: u64,
    pub t0: i64,
    pub status: ClaimStatus,
}

/// Host ledger: expected USDC per tracked account plus the vault tallies.
#[derive(Default)]
pub struct Ledger {
    pub usdc: BTreeMap<Address, u64>,
    pub claims: Vec<ClaimRec>,
    pub reserve0: u64,
    pub seeded: u64,
    pub loadings: u64,
    pub paid: u64,
    pub collected: u64,
    pub fee_to_reserve: u64,
    pub bounties: u64,
    /// buys whose loading was priced on the gate's D* (above the fill, F7)
    pub floored: u32,
}

impl Ledger {
    pub fn add(&mut self, a: &Address, v: u64) {
        *self.usdc.entry(*a).or_default() += v;
    }
    pub fn sub(&mut self, a: &Address, v: u64) {
        let e = self.usdc.entry(*a).or_default();
        *e = e.checked_sub(v).unwrap_or_else(|| panic!("ledger underflow on {a}"));
    }
}

/// Decode every `E` event in a transaction's logs ("Program data: …").
pub fn events<E: Discriminator + AnchorDeserialize>(rep: &TxReport) -> Vec<E> {
    rep.logs
        .iter()
        .filter_map(|l| l.strip_prefix("Program data: "))
        .filter_map(|b| base64::engine::general_purpose::STANDARD.decode(b.trim()).ok())
        .filter(|d| d.len() >= 8 && d[..8] == *E::DISCRIMINATOR)
        .map(|d| E::deserialize(&mut &d[8..]).expect("event decodes"))
        .collect()
}

/// The static accounts of one rung (and the global ones) for a lookup table.
pub fn rung_alt_addresses(w: &World, r: &RungKeys) -> Vec<Address> {
    let k = &w.k;
    let (rpd, wpd) = print_pin_accounts(&REC_PRO);
    let (rpd_c, wpd_c) = print_pin_accounts(&REC_CORE);
    vec![
        k.config,
        Keys::tables(TABLES_V),
        Keys::vol(r.asset),
        r.rung,
        r.escrow,
        r.market,
        USDC,
        r.yes_mint,
        r.no_mint,
        r.pm_vault,
        k.dao_usdc,
        k.creator_usdc,
        r.escrow_yes,
        r.escrow_no,
        r.escrow_usdc,
        k.vault,
        k.reserve,
        r.inventory,
        k.claims_authority,
        k.vault_authority,
        r.vault_yes,
        k.bounty_pool,
        VAULT_ID,
        CLAIMS_ID,
        PM_AMM,
        program_data_of(&PM_AMM),
        TOKEN,
        ATA_PROGRAM,
        SYSTEM,
        rpd,
        wpd,
        rpd_c,
        wpd_c,
    ]
}

impl World {
    pub fn ledger_from_chain(&self) -> Ledger {
        let mut l = Ledger::default();
        for (_, a) in &self.usdc_accounts {
            l.usdc.insert(*a, self.usdc(a));
        }
        l.reserve0 = self.usdc(&self.k.reserve);
        l
    }

    /// Re-read tracked accounts the ledger does not know yet (new buyers, new
    /// rungs) without touching the ones it models.
    pub fn ledger_adopt(&self, l: &mut Ledger) {
        for (_, a) in &self.usdc_accounts {
            l.usdc.entry(*a).or_insert_with(|| self.usdc(a));
        }
    }

    /// Every tracked USDC account equals the ledger; the supply is unchanged.
    pub fn check_ledger(&self, l: &Ledger, step: &str) {
        self.check_usdc();
        for (n, a) in &self.usdc_accounts {
            let want = l.usdc.get(a).copied().unwrap_or(0);
            assert_eq!(self.usdc(a), want, "{step}: USDC of {n} ({a}) differs from the host ledger");
        }
    }

    /// I1, I2, I3 and the lock books for the rungs in `rungs`.
    pub fn check_books(&self, l: &Ledger, rungs: &[&RungKeys], step: &str) {
        let v: Vault = self.read(&self.k.vault);
        let mut total_open = 0u64;
        for r in rungs {
            let open: Vec<&ClaimRec> = l.claims.iter().filter(|c| c.rung == r.rung && c.status == ClaimStatus::Open).collect();
            let open_cover: u64 = open.iter().map(|c| c.cover).sum();
            total_open += open_cover;
            if self.env.exists(&r.escrow) {
                let e: RungEscrow = self.read(&r.escrow);
                assert_eq!(e.open_cover, open_cover, "{step}: escrow open cover");
                assert_eq!(e.open_claims as usize, open.len(), "{step}: escrow open claims");
                assert_eq!(e.escrowed_yes, 2 * open_cover, "{step}: I2 books");
                assert_eq!(self.env.token_balance(&r.escrow_yes), e.escrowed_yes, "{step}: I2 escrow balance == books");
            }
            if self.env.exists(&r.inventory) {
                let inv: RungInventory = self.read(&r.inventory);
                assert_eq!(inv.locked_cover, open_cover, "{step}: per-rung lock");
            }
            for c in l.claims.iter().filter(|c| c.rung == r.rung) {
                if self.env.exists(&c.addr) {
                    let on: Claim = self.read(&c.addr);
                    assert_eq!(on.status, c.status as u8, "{step}: I3 claim status {}", c.addr);
                }
            }
        }
        assert_eq!(v.locked_total, total_open, "{step}: vault locked_total == open cover");
        assert!(self.usdc(&self.k.reserve) >= v.locked_total, "{step}: I1 reserve >= locked");
    }

    // ---------------------------------------------------------------- buy

    /// `buy_claim` priced exactly like the program (asserted afterwards):
    /// spot chosen so the anchor sits on the pool (keeper-anchored pool), a
    /// fresh Full print 2 s old, the floored quote at the gate's D*.
    #[allow(clippy::too_many_arguments)]
    pub fn buy(
        &mut self,
        l: &mut Ledger,
        r: &RungKeys,
        buyer: &Keypair,
        cover: u64,
        bundle_accrue: bool,
        alt: Option<&AddressLookupTableAccount>,
        label: &str,
    ) -> TxReport {
        let now = self.env.now();
        let spot = self.spot_matching_pool(r, now);
        let pu = self.buy_print(r, spot, &format!("buy/{label}/{now}"));
        self.buy_with_print(l, r, buyer, cover, bundle_accrue, alt, label, &pu, spot, &[], &[])
    }

    /// As [`World::buy`] with a given print and optional instructions before
    /// and after the buy in the same transaction (signed by the buyer).
    #[allow(clippy::too_many_arguments)]
    pub fn buy_with_print(
        &mut self,
        l: &mut Ledger,
        r: &RungKeys,
        buyer: &Keypair,
        cover: u64,
        bundle_accrue: bool,
        alt: Option<&AddressLookupTableAccount>,
        label: &str,
        pu: &Address,
        spot: i64,
        before: &[Instruction],
        after: &[Instruction],
    ) -> TxReport {
        let now = self.env.now();
        let (g, q) = self.quote(r, spot, cover);
        let mut m = self.market(r);
        let s = pm_amm::swap(&mut m, now, Direction::UsdcToYes, q.amount_in, 2 * cover, Some(&self.guards(r))).expect("replica swap");
        assert_eq!(s.output, q.tokens_out);
        let cost = pricing::buy_cost(cover, q.amount_in, s.output, g.dstar, &g.params).expect("buy_cost");
        assert_eq!(cost.loading as i128, q.reserve_contribution, "on-chain cost == off-chain floored quote");
        let nonce = self.next_nonce();
        let args = airbag_claims::BuyArgs { cover, nonce, amount_in: q.amount_in, max_premium: cost.total, mode: 0, attached: false };
        let mut ixs: Vec<Instruction> = before.to_vec();
        if bundle_accrue {
            ixs.push(pm_accrue(r));
        }
        ixs.push(self.ix().buy_claim(r, TABLES_V, &buyer.pubkey(), args, pu, &REC_PRO));
        ixs.extend_from_slice(after);
        let rep = match alt {
            Some(t) => self.env.send_v0(label, &ixs, buyer, &[], std::slice::from_ref(t)),
            None => self.env.send(label, &ixs, buyer, &[]),
        };
        if !rep.ok || !before.is_empty() || !after.is_empty() {
            return rep; // sandwiches are checked by the caller
        }
        // VM == replica
        assert_eq!(self.market(r), m, "{label}: market state == replica");
        let claim = r.claim(&buyer.pubkey(), nonce);
        let c: Claim = self.read(&claim);
        assert_eq!((c.amount_in, c.tokens_out, c.loading, c.premium), (q.amount_in, s.output, cost.loading, cost.total), "{label}: claim == quote");
        assert_eq!(c.dstar_bps, pricing::to_bps(g.dstar), "{label}: D*");
        assert_eq!(c.path_mult_e4, g.m_e4, "{label}: m");
        assert_eq!(c.escrowed, 2 * cover);
        assert!(c.premium >= c.amount_in, "{label}: π >= amount_in");
        let ev = events::<airbag_claims::events::ClaimBought>(&rep);
        assert_eq!(ev.len(), 1, "{label}: one ClaimBought");
        assert_eq!((ev[0].premium, ev[0].loading, ev[0].cover), (cost.total, cost.loading, cover));
        let lock = events::<airbag_vault::events::ReserveLocked>(&rep);
        assert_eq!(lock.len(), 1, "{label}: one ReserveLocked (vault CPI)");
        assert_eq!((lock[0].cover, lock[0].loading), (cover, cost.loading));
        if g.dstar > cost.p_bar {
            l.floored += 1;
        }
        let buyer_usdc = ata(&buyer.pubkey(), &USDC);
        l.sub(&buyer_usdc, cost.total);
        l.add(&self.k.reserve, cost.loading);
        l.add(&r.pm_vault, s.swap_in);
        l.add(&self.k.dao_usdc, s.dao_cut);
        l.add(&self.k.creator_usdc, s.creator_cut);
        l.loadings += cost.loading;
        assert_eq!(s.swap_in + s.dao_cut + s.creator_cut, q.amount_in, "fee split of the swap");
        l.claims.push(ClaimRec { rung: r.rung, owner: buyer.insecure_clone(), nonce, addr: claim, cover, t0: now, status: ClaimStatus::Open });
        self.check_ledger(l, label);
        rep
    }

    // ---------------------------------------------------------------- sell

    pub fn sell(&mut self, l: &mut Ledger, r: &RungKeys, idx: usize, label: &str) -> TxReport {
        let now = self.env.now();
        let (cover, nonce) = (l.claims[idx].cover, l.claims[idx].nonce);
        let owner = l.claims[idx].owner.insecure_clone();
        let mut m = self.market(r);
        let s = pm_amm::swap(&mut m, now, Direction::YesToUsdc, 2 * cover, 0, Some(&self.guards(r))).expect("replica sell");
        let i = self.ix().sell_back(r, &owner.pubkey(), nonce, s.user_receives);
        let rep = self.env.send(label, &[i], &owner, &[]);
        rep.expect_ok();
        assert_eq!(self.market(r), m, "{label}: market == replica");
        let c: Claim = self.read(&l.claims[idx].addr);
        assert_eq!(c.sold_for, s.user_receives);
        l.claims[idx].status = ClaimStatus::Sold;
        l.add(&ata(&owner.pubkey(), &USDC), s.user_receives);
        l.sub(&r.pm_vault, s.output);
        l.add(&self.k.dao_usdc, s.dao_cut);
        l.add(&self.k.creator_usdc, s.creator_cut);
        self.check_ledger(l, label);
        rep
    }

    // ---------------------------------------------------------------- prove

    /// `prove_touch` over `batch` (claim indices, duplicates allowed). The
    /// expected payouts come from `claims::logic::claim_payable` with the
    /// escrow's on-chain rule-(a) total, the bounty from `gas × paid` capped
    /// by the pool. Returns the report and the number of claims paid.
    #[allow(clippy::too_many_arguments)]
    pub fn prove(
        &mut self,
        l: &mut Ledger,
        r: &RungKeys,
        rule: TouchRule,
        price_a: (&Address, &Address),
        price_b: Option<(&Address, &Address)>,
        bounty_to: Option<Address>,
        batch: &[usize],
        alts: &[AddressLookupTableAccount],
        evidence_publish_time: i64,
        label: &str,
    ) -> (TxReport, u32) {
        let rung: airbag_rungs::Rung = self.read(&r.rung);
        let t: airbag_rungs::Tables = self.read(&Keys::tables(TABLES_V));
        let e: RungEscrow = self.read(&r.escrow);
        // P1-L1: the rung's frozen terms, as the program reads them
        let (threshold, arm_delay) = (rung.terms.size_threshold, rung.terms.arm_delay_s);
        let ev = airbag_guard::pyth::TouchEvidence {
            rule,
            earliest_publish_time: evidence_publish_time,
            latest_publish_time: evidence_publish_time,
            price_e18: 0,
            posted_slot: 0,
            write_authority: [0; 32],
        };
        // expected outcome
        let mut single = e.single_rule_paid;
        let mut status: Vec<ClaimStatus> = l.claims.iter().map(|c| c.status).collect();
        let mut pays: Vec<usize> = Vec::new();
        for &i in batch {
            if let Some(n) = airbag_claims::logic::claim_payable(status[i] as u8, l.claims[i].t0, l.claims[i].cover, &ev, arm_delay, threshold, single) {
                single = n;
                status[i] = ClaimStatus::Paid;
                pays.push(i);
            }
        }
        let pairs: Vec<(Address, Address)> = batch.iter().map(|&i| (l.claims[i].addr, ata(&l.claims[i].owner.pubkey(), &USDC))).collect();
        let prover = self.actors.prover.insecure_clone();
        let i = self.ix().prove_touch(r, TABLES_V, &prover.pubkey(), rule as u8, price_a, price_b, bounty_to, &pairs);
        let rep = if alts.is_empty() { self.env.send(label, &[i], &prover, &[]) } else { self.env.send_v0(label, &[i], &prover, &[], alts) };
        if !rep.ok {
            return (rep, 0);
        }
        let paid_ev = events::<airbag_claims::events::ClaimPaid>(&rep);
        assert_eq!(paid_ev.len(), pays.len(), "{label}: ClaimPaid events");
        for &i in &pays {
            l.claims[i].status = ClaimStatus::Paid;
            let (cover, dest, addr) = (l.claims[i].cover, ata(&l.claims[i].owner.pubkey(), &USDC), l.claims[i].addr);
            l.sub(&self.k.reserve, cover);
            l.add(&dest, cover);
            l.paid += cover;
            let on: Claim = self.read(&addr);
            assert_eq!(on.proof_rule, rule as u8);
            assert_eq!(on.proof_source, *price_a.0);
        }
        if let Some(dest) = bounty_to {
            if !pays.is_empty() {
                let want = t.params.gas_usdc * pays.len() as u64;
                let got = want.min(l.usdc[&self.k.bounty_pool]);
                l.sub(&self.k.bounty_pool, got);
                l.add(&dest, got);
                l.bounties += got;
            }
        }
        let tp = events::<airbag_claims::events::TouchProven>(&rep);
        assert_eq!(tp.len(), 1);
        assert_eq!(tp[0].claims_paid as usize, pays.len());
        assert_eq!(tp[0].single_rule_paid, single, "{label}: rule-(a) running total");
        let e2: RungEscrow = self.read(&r.escrow);
        assert_eq!(e2.single_rule_paid, single);
        assert!(e2.single_rule_paid <= threshold, "risk 9: rule (a) never pays a rung more than the threshold");
        self.check_ledger(l, label);
        (rep, pays.len() as u32)
    }

    // ---------------------------------------------------------------- vault exits

    /// `final_lock` before resolution: withdraw_liquidity(all shares), YES and
    /// NO to the vault, no USDC (replica-checked).
    pub fn final_lock(&mut self, l: &mut Ledger, r: &RungKeys, label: &str) -> TxReport {
        let now = self.env.now();
        let mut m = self.market(r);
        let mut lp = LpPosition::decode(&self.env.data(&r.lp_position)).expect("lp decodes");
        let shares = lp.shares;
        let wo = pm_amm::withdraw(&mut m, &mut lp, now, shares).expect("replica withdraw");
        let (y0, n0) = (self.env.token_balance(&r.vault_yes), self.env.token_balance(&r.vault_no));
        let i = self.ix().final_lock(r, &self.actors.cranker.pubkey());
        let c = self.actors.cranker.insecure_clone();
        let rep = self.env.send(label, &[i], &c, &[]);
        rep.expect_ok();
        assert_eq!(self.market(r), m, "{label}: market == replica");
        assert_eq!(self.env.token_balance(&r.vault_yes) - y0, wo.yes_minted);
        assert_eq!(self.env.token_balance(&r.vault_no) - n0, wo.no_minted);
        self.check_ledger(l, label);
        rep
    }

    /// `collect`: redeem_pair before resolution, claim_winnings after.
    pub fn collect(&mut self, l: &mut Ledger, r: &RungKeys, label: &str) -> TxReport {
        let m = self.market(r);
        let (y, n) = (self.env.token_balance(&r.vault_yes), self.env.token_balance(&r.vault_no));
        let usdc = if m.resolved {
            pm_amm::claim_winnings_payout(&m, y, n, self.usdc(&r.pm_vault)).expect("replica payout")
        } else {
            y.min(n)
        };
        let i = self.ix().collect(r, &self.actors.cranker.pubkey());
        let c = self.actors.cranker.insecure_clone();
        let rep = self.env.send(label, &[i], &c, &[]);
        rep.expect_ok();
        l.sub(&r.pm_vault, usdc);
        l.add(&self.k.reserve, usdc);
        l.collected += usdc;
        self.check_ledger(l, label);
        rep
    }

    pub fn fees(&mut self, l: &mut Ledger) -> (TxReport, TxReport) {
        let c = self.actors.cranker.insecure_clone();
        let creator = l.usdc[&self.k.creator_usdc];
        let i1 = self.ix().forward_creator_fees();
        let r1 = self.env.send("forward_creator_fees", &[i1], &c, &[]);
        r1.expect_ok();
        l.sub(&self.k.creator_usdc, creator);
        l.add(&self.k.fee_pool, creator);
        self.check_ledger(l, "forward_creator_fees");
        let pool = l.usdc[&self.k.fee_pool];
        let split = airbag_guard::caps::fee_split(pool);
        assert_eq!(split.reserve + split.bounty + split.captains + split.treasury, pool, "I6");
        let i2 = self.ix().sweep_fees();
        let r2 = self.env.send("sweep_fees", &[i2], &c, &[]);
        r2.expect_ok();
        l.sub(&self.k.fee_pool, pool);
        l.add(&self.k.reserve, split.reserve);
        l.add(&self.k.bounty_pool, split.bounty);
        l.add(&self.k.captains_pool, split.captains);
        l.add(&self.k.treasury_usdc, split.treasury);
        l.fee_to_reserve += split.reserve;
        self.check_ledger(l, "sweep_fees");
        (r1, r2)
    }
}

impl World {
    /// `expire_batch` over `idxs` (claims still Open become Expired; others are skipped).
    pub fn expire(&mut self, l: &mut Ledger, r: &RungKeys, idxs: &[usize], label: &str) -> TxReport {
        let addrs: Vec<Address> = idxs.iter().map(|&i| l.claims[i].addr).collect();
        let i = self.ix().expire_batch(r, &self.actors.cranker.pubkey(), &addrs);
        let c = self.actors.cranker.insecure_clone();
        let rep = self.env.send(label, &[i], &c, &[]);
        if rep.ok {
            let n = events::<airbag_claims::events::ClaimExpired>(&rep).len();
            let mut expired = 0;
            for &i in idxs {
                if l.claims[i].status == ClaimStatus::Open {
                    l.claims[i].status = ClaimStatus::Expired;
                    expired += 1;
                }
            }
            assert_eq!(n, expired, "{label}: ClaimExpired events");
            self.check_ledger(l, label);
        }
        rep
    }
}
