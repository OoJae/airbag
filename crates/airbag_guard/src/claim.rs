//! Claim lifecycle and escrow accounting (champion.md §4.5 invariants).
//!
//! - I2: a rung escrow holds exactly 2X YES for every open claim of cover X.
//! - I3: a claim leaves `Open` exactly once, to exactly one terminal state
//!   (`Paid`, `Expired` or `Sold`); terminal states are absorbing.
//! - The size rule: claims above the asset's threshold need rule (b) or (c).

use crate::error::{GuardError, GuardResult};
use crate::pyth::TouchRule;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaimStatus {
    Open = 0,
    Paid = 1,
    Expired = 2,
    Sold = 3,
}

impl ClaimStatus {
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Open),
            1 => Some(Self::Paid),
            2 => Some(Self::Expired),
            3 => Some(Self::Sold),
            _ => None,
        }
    }

    pub const fn is_terminal(self) -> bool {
        !matches!(self, Self::Open)
    }
}

/// The only legal transitions: `Open → Paid | Expired | Sold`.
pub fn transition(current: ClaimStatus, to: ClaimStatus) -> GuardResult<ClaimStatus> {
    if current != ClaimStatus::Open || !to.is_terminal() {
        return Err(GuardError::ClaimNotOpen);
    }
    Ok(to)
}

/// Delivery mode of a payout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaimMode {
    /// Pay the owner's USDC account (always available).
    Wallet = 0,
    /// Wallet payout, then the client's session signer deposits into Phoenix (Catch v1).
    CatchSession = 1,
    /// In-transaction deposit into the owner's Phoenix account via a user-granted
    /// DEPOSIT_PERMISSION (feature `phoenix`; falls back to `Wallet`).
    CatchDeposit = 2,
}

impl ClaimMode {
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Wallet),
            1 => Some(Self::CatchSession),
            2 => Some(Self::CatchDeposit),
            _ => None,
        }
    }
}

/// YES escrowed for a cover of `cover`: exactly `2X`.
pub fn escrow_tokens(cover: u64) -> GuardResult<u64> {
    cover.checked_mul(2).ok_or(GuardError::MathOverflow)
}

/// Per-rung escrow books.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct EscrowBook {
    pub open_claims: u32,
    pub open_cover: u64,
    pub escrowed_yes: u64,
}

impl EscrowBook {
    /// A claim opens: returns the YES to move into escrow.
    pub fn open(&mut self, cover: u64) -> GuardResult<u64> {
        if cover == 0 {
            return Err(GuardError::ZeroAmount);
        }
        let t = escrow_tokens(cover)?;
        self.open_claims = self.open_claims.checked_add(1).ok_or(GuardError::MathOverflow)?;
        self.open_cover = self.open_cover.checked_add(cover).ok_or(GuardError::MathOverflow)?;
        self.escrowed_yes = self.escrowed_yes.checked_add(t).ok_or(GuardError::MathOverflow)?;
        self.check()?;
        Ok(t)
    }

    /// A claim closes (any terminal state): returns the YES that leave escrow.
    pub fn close(&mut self, cover: u64) -> GuardResult<u64> {
        let t = escrow_tokens(cover)?;
        self.open_claims = self.open_claims.checked_sub(1).ok_or(GuardError::EscrowMismatch)?;
        self.open_cover = self.open_cover.checked_sub(cover).ok_or(GuardError::EscrowMismatch)?;
        self.escrowed_yes = self.escrowed_yes.checked_sub(t).ok_or(GuardError::EscrowMismatch)?;
        self.check()?;
        Ok(t)
    }

    /// I2 on the books, and against the escrow token balance (which may exceed
    /// the books if someone donates YES, never fall short of them).
    pub fn check(&self) -> GuardResult<()> {
        if Some(self.escrowed_yes) != self.open_cover.checked_mul(2) {
            return Err(GuardError::EscrowMismatch);
        }
        if (self.open_claims == 0) != (self.open_cover == 0) {
            return Err(GuardError::EscrowMismatch);
        }
        Ok(())
    }

    pub fn check_balance(&self, escrow_token_balance: u64) -> GuardResult<()> {
        self.check()?;
        if escrow_token_balance < self.escrowed_yes {
            return Err(GuardError::EscrowMismatch);
        }
        Ok(())
    }
}

/// Last second a proof is accepted: `T + grace + outage extension`.
pub fn proof_deadline(t_end: i64, grace_s: i64, extension_s: i64) -> i64 {
    t_end.saturating_add(grace_s).saturating_add(extension_s)
}

/// Claims may expire only after the proof deadline, and never during an
/// oracle-dependency outage (the window is open-ended until re-allowlisting).
pub fn expiry_due(now: i64, t_end: i64, grace_s: i64, extension_s: i64, outage_active: bool) -> bool {
    !outage_active && now > proof_deadline(t_end, grace_s, extension_s)
}

/// Claims with cover above `threshold` need rule (b) or (c). Per-claim form,
/// kept for keepers; `prove_touch` applies [`single_rule_budget`] instead.
pub fn size_rule_ok(cover: u64, threshold: u64, rule: TouchRule) -> bool {
    cover <= threshold || !matches!(rule, TouchRule::Single)
}

/// The size rule applied to the TOTAL a rung pays on single-print proofs
/// (P0_STATUS.md §4 risk 9; THREAT_MODEL.md T4).
///
/// Per claim, the $1,000 threshold never fired: the tier caps are $100–500 per
/// claim, so one aberrant single print could pay every claim on a rung. Here
/// rule (a) may pay a claim only while the rung's cumulative rule-(a) payouts
/// stay within `threshold`: `single_paid + cover <= threshold`. Everything
/// above it needs rule (b) (two prints) or (c) (Chainlink), which have no
/// budget. The rung's window is its whole life, so splitting a large payout
/// over several single-print proofs (with the same or another print) does not
/// help.
///
/// Returns the rung's new rule-(a) total when the claim may be paid, `None`
/// when it must wait for a stronger proof.
pub fn single_rule_budget(single_paid: u64, cover: u64, threshold: u64, rule: TouchRule) -> Option<u64> {
    if !matches!(rule, TouchRule::Single) {
        return Some(single_paid);
    }
    single_paid.checked_add(cover).filter(|&total| total <= threshold)
}

/// A rung's share of the global outage extension: what accrued since the rung
/// was created (docs/REVIEW-programs.md O4). `Config.proof_extension_s` only
/// grows, and before this every rung's deadline included outages that ended
/// before the rung existed, which kept its reserve locked for no reason.
pub fn rung_extension(extension_now: i64, extension_at_create: i64) -> i64 {
    extension_now.saturating_sub(extension_at_create).max(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exactly_one_terminal_state() {
        for to in [ClaimStatus::Paid, ClaimStatus::Expired, ClaimStatus::Sold] {
            assert_eq!(transition(ClaimStatus::Open, to), Ok(to));
            for again in [ClaimStatus::Paid, ClaimStatus::Expired, ClaimStatus::Sold, ClaimStatus::Open] {
                assert_eq!(transition(to, again), Err(GuardError::ClaimNotOpen), "{to:?} -> {again:?}");
            }
        }
        assert_eq!(transition(ClaimStatus::Open, ClaimStatus::Open), Err(GuardError::ClaimNotOpen));
        for v in 0..=3u8 {
            assert_eq!(ClaimStatus::from_u8(v).unwrap() as u8, v);
        }
        assert!(ClaimStatus::from_u8(4).is_none());
    }

    #[test]
    fn escrow_holds_two_x_per_open_claim() {
        let mut b = EscrowBook::default();
        assert_eq!(b.open(100), Ok(200));
        assert_eq!(b.open(50), Ok(100));
        assert_eq!(b, EscrowBook { open_claims: 2, open_cover: 150, escrowed_yes: 300 });
        assert!(b.check_balance(300).is_ok());
        assert!(b.check_balance(301).is_ok(), "donations do not break I2");
        assert_eq!(b.check_balance(299), Err(GuardError::EscrowMismatch));
        assert_eq!(b.close(100), Ok(200));
        assert_eq!(b.close(50), Ok(100));
        assert_eq!(b, EscrowBook::default());
        assert_eq!(b.close(1), Err(GuardError::EscrowMismatch));
        assert_eq!(b.open(0), Err(GuardError::ZeroAmount));
    }

    #[test]
    fn randomized_open_close_sequences_keep_i2() {
        // xorshift so the test is deterministic without a rand dependency
        let mut s: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next = || {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            s
        };
        let mut b = EscrowBook::default();
        let mut open: Vec<u64> = Vec::new();
        let mut balance = 0u64;
        for _ in 0..10_000 {
            if open.is_empty() || next() % 3 != 0 {
                let x = 1 + next() % 500_000_000;
                balance += b.open(x).unwrap();
                open.push(x);
            } else {
                let i = (next() as usize) % open.len();
                let x = open.swap_remove(i);
                balance -= b.close(x).unwrap();
            }
            assert_eq!(b.open_cover, open.iter().sum::<u64>());
            b.check_balance(balance).unwrap();
        }
    }

    #[test]
    fn deadlines_and_size_rule() {
        assert_eq!(proof_deadline(1_000, 3_600, 120), 4_720);
        assert!(!expiry_due(4_720, 1_000, 3_600, 120, false));
        assert!(expiry_due(4_721, 1_000, 3_600, 120, false));
        assert!(!expiry_due(10_000, 1_000, 3_600, 120, true), "outage keeps the window open");
        assert!(size_rule_ok(1_000_000_000, 1_000_000_000, TouchRule::Single));
        assert!(!size_rule_ok(1_000_000_001, 1_000_000_000, TouchRule::Single));
        assert!(size_rule_ok(1_000_000_001, 1_000_000_000, TouchRule::Pair));
        assert!(size_rule_ok(1_000_000_001, 1_000_000_000, TouchRule::Chainlink));
    }

    /// Risk 9: the size threshold binds on the rung's cumulative rule-(a)
    /// payouts. With per-claim caps of $100–500 the per-claim rule never fired.
    #[test]
    fn single_print_payouts_are_budgeted_per_rung() {
        let usd = 1_000_000u64;
        let threshold = 1_000 * usd;
        let mut single = 0u64;
        let mut paid = Vec::new();
        for cover in [400 * usd, 400 * usd, 400 * usd, 200 * usd, 100 * usd] {
            if let Some(t) = single_rule_budget(single, cover, threshold, TouchRule::Single) {
                single = t;
                paid.push(cover);
            }
        }
        // 400 + 400 = 800; the third 400 would make 1,200 > 1,000; 200 fits (1,000); 100 does not
        assert_eq!(paid, vec![400 * usd, 400 * usd, 200 * usd]);
        assert_eq!(single, threshold);
        // a second single-print proof (same or another print) gets nothing more
        assert_eq!(single_rule_budget(single, 1, threshold, TouchRule::Single), None);
        // rules (b) and (c) pay the rest and do not consume the budget
        assert_eq!(single_rule_budget(single, 400 * usd, threshold, TouchRule::Pair), Some(single));
        assert_eq!(single_rule_budget(single, 400 * usd, threshold, TouchRule::Chainlink), Some(single));
        // the per-claim rule would have let all five through
        assert!([400u64, 400, 400, 200, 100].iter().all(|c| size_rule_ok(c * usd, threshold, TouchRule::Single)));
        // no overflow
        assert_eq!(single_rule_budget(u64::MAX, 1, u64::MAX, TouchRule::Single), None);
    }

    /// O4: a rung's deadline extends only by outages after its creation.
    #[test]
    fn outage_extension_is_per_rung() {
        assert_eq!(rung_extension(500, 0), 500, "a rung created before any outage gets all of it");
        assert_eq!(rung_extension(500, 500), 0, "a rung created after the outage gets none");
        assert_eq!(rung_extension(800, 500), 300);
        assert_eq!(rung_extension(400, 500), 0, "never negative");
        assert_eq!(proof_deadline(1_000, 3_600, rung_extension(800, 500)), 4_900);
    }
}
