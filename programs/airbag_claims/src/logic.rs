//! Pure claims logic (host-tested): sale gates, the single terminal transition
//! that updates the claim and the escrow books together (I2 + I3), and the
//! prover-bounty recipient rule.

use crate::errors::ClaimsError;
use airbag_guard::claim::{single_rule_budget, transition, ClaimStatus, EscrowBook};
use airbag_guard::error::GuardResult;
use airbag_guard::pyth::TouchEvidence;
use anchor_lang::prelude::*;

/// Arguments of `buy_claim`. There is no price, odds or outcome argument: the
/// fill comes from the swap and the premium from the timelocked tables.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuyArgs {
    /// Cover X, USDC base units.
    pub cover: u64,
    /// Buyer-chosen nonce (claim PDA seed).
    pub nonce: u64,
    /// `UsdcToYes` input from the off-chain exact quote (`airbag_math::claim_quote`);
    /// the swap's `min_output` is always 2X.
    pub amount_in: u64,
    /// Slippage bound on the total charged (swap + loading).
    pub max_premium: u64,
    /// `ClaimMode`: 0 Wallet, 1 CatchSession, 2 CatchDeposit (feature `phoenix`).
    pub mode: u8,
    /// Attached cover verified through Hawkeye (feature `phoenix`).
    pub attached: bool,
}

/// Most `(claim, owner_usdc)` pairs one `prove_touch` takes. A paid claim
/// allocates no heap any more (`prove.rs`, `PayCpi`), so the binding limit
/// today is the 64-account lock limit (23 fixed keys + 2 per claim: 20 claims
/// with distinct owners). This cap keeps a batch inside the 1.4M CU budget
/// (≈ 25–31K CU per payout) should the lock limit be raised, and makes the
/// bound explicit for provers.
pub const MAX_PROVE_BATCH: usize = 32;

/// Time gates of a sale (PLAN.md "Sales conditions" and "Locks").
pub fn check_sale_window(now: i64, t_end: i64, min_time_to_expiry_s: i64, final_lock_s: i64, event_locked: bool) -> core::result::Result<(), ClaimsError> {
    let left = t_end.saturating_sub(now);
    if left < min_time_to_expiry_s || left <= final_lock_s {
        return Err(ClaimsError::TooLate);
    }
    if event_locked {
        return Err(ClaimsError::EventLock);
    }
    Ok(())
}

/// Does a validated proof pay this claim? (I4, applied per claim in a
/// `prove_touch` batch.) Only an `Open` claim, armed (`t0 + arm_delay`) at or
/// before the EARLIEST print the proof uses, and, for rule (a), only while the
/// rung's cumulative rule-(a) payouts `single_paid` stay within the asset's
/// size threshold (risk 9: the threshold binds per rung, not per claim; above
/// it rule (b) or (c) is needed). Anything else is skipped, never an error, so
/// one stale or ineligible claim cannot block a batch.
///
/// Returns the rung's new rule-(a) total when the claim is paid.
pub fn claim_payable(status: u8, t0: i64, cover: u64, evidence: &TouchEvidence, arm_delay_s: i64, size_threshold: u64, single_paid: u64) -> Option<u64> {
    if status != ClaimStatus::Open as u8 || evidence.covers(t0, arm_delay_s).is_err() {
        return None;
    }
    single_rule_budget(single_paid, cover, size_threshold, evidence.rule)
}

/// O13: proofs are possible through a stack only when its receiver AND that
/// receiver's Wormhole receiver are on their pinned builds (R1). Expiry needs at
/// least one such stack, so an unflagged redeploy of both stacks cannot let
/// claims expire while no proof could pass.
pub fn one_stack_pinned(core_receiver: bool, core_wormhole: bool, pro_receiver: bool, pro_wormhole: bool) -> bool {
    (core_receiver && core_wormhole) || (pro_receiver && pro_wormhole)
}

/// Close a claim: one legal transition and the matching escrow release, or
/// nothing at all. Returns the YES leaving escrow (2X).
pub fn close_claim(status: &mut u8, book: &mut EscrowBook, cover: u64, to: ClaimStatus) -> GuardResult<u64> {
    let current = ClaimStatus::from_u8(*status).ok_or(airbag_guard::GuardError::ClaimNotOpen)?;
    let next = transition(current, to)?;
    let mut b = *book;
    let tokens = b.close(cover)?;
    *book = b;
    *status = next as u8;
    Ok(tokens)
}

/// The only account the pm-AMM creator fee may be paid into on our rungs:
/// ATA(MarketAuthority, USDC), the account `airbag_rungs::forward_creator_fees`
/// sweeps. The pm-AMM itself only checks `creator_usdc.owner == market.authority`
/// (INTERFACE.md §2.2), and anyone can create another token account owned by
/// the MarketAuthority PDA; a fee paid there could never be forwarded (review
/// finding L1). `bump` is the rungs config's stored `authority_bump`.
pub fn creator_fee_account(bump: u8, usdc_mint: &Pubkey) -> Result<Pubkey> {
    let authority = Pubkey::create_program_address(&[crate::constants::MARKET_AUTHORITY, &[bump]], &airbag_rungs::ID)
        .map_err(|_| error!(ClaimsError::CreatorFeeAccountMismatch))?;
    Ok(anchor_spl::associated_token::get_associated_token_address(&authority, usdc_mint))
}

/// Who earns the prover bounty: the price account's write authority, so copying
/// someone else's posted proof earns nothing (NOTES.md recommendation), except
/// for push-feed accounts (write authority = the account itself) where the
/// prover who submitted it is paid.
pub fn bounty_recipient(write_authority: &Pubkey, price_account: &Pubkey, prover: &Pubkey) -> Pubkey {
    if write_authority == price_account || *write_authority == Pubkey::default() {
        *prover
    } else {
        *write_authority
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_match_guard_constants() {
        assert_eq!(crate::ID.to_bytes(), airbag_guard::ids::AIRBAG_CLAIMS_ID);
        assert_eq!(airbag_vault::constants::CLAIMS_PROGRAM_ID, crate::ID);
        let (pda, _) = Pubkey::find_program_address(&[airbag_guard::ids::seeds::CLAIMS_AUTHORITY], &crate::ID);
        assert_ne!(pda, Pubkey::default());
    }

    #[test]
    fn sale_window() {
        let t = 100_000;
        assert!(check_sale_window(t - 600, t, 600, 300, false).is_ok());
        assert!(check_sale_window(t - 599, t, 600, 300, false).is_err());
        assert!(check_sale_window(t - 10_000, t, 600, 300, true).is_err());
        assert!(check_sale_window(t, t, 0, 0, false).is_err(), "never at or after T");
    }

    #[test]
    fn every_claim_reaches_exactly_one_terminal_state() {
        let mut book = EscrowBook::default();
        book.open(100).unwrap();
        book.open(40).unwrap();
        let mut a = ClaimStatus::Open as u8;
        let mut b = ClaimStatus::Open as u8;
        assert_eq!(close_claim(&mut a, &mut book, 100, ClaimStatus::Paid), Ok(200));
        // a second proof, an expiry or a sell-back of the same claim all fail and change nothing
        for to in [ClaimStatus::Paid, ClaimStatus::Expired, ClaimStatus::Sold] {
            let before = book;
            assert!(close_claim(&mut a, &mut book, 100, to).is_err());
            assert_eq!(book, before);
            assert_eq!(a, ClaimStatus::Paid as u8);
        }
        assert_eq!(close_claim(&mut b, &mut book, 40, ClaimStatus::Expired), Ok(80));
        assert_eq!(book, EscrowBook::default());
        // a failed book update leaves the status untouched
        let mut c = ClaimStatus::Open as u8;
        assert!(close_claim(&mut c, &mut book, 1, ClaimStatus::Sold).is_err());
        assert_eq!(c, ClaimStatus::Open as u8);
    }

    /// I4 per claim: who a validated proof pays, and who it skips.
    #[test]
    fn batch_payout_eligibility() {
        use airbag_guard::pyth::TouchRule;
        let ev = |rule: TouchRule, earliest: i64| TouchEvidence {
            rule,
            earliest_publish_time: earliest,
            latest_publish_time: earliest + 3,
            price_e18: 1,
            posted_slot: 1,
            write_authority: [0; 32],
        };
        let open = ClaimStatus::Open as u8;
        let (arm, threshold) = (30, 1_000_000_000);
        let single = ev(TouchRule::Single, 10_000);
        let pays = |status: u8, t0: i64, cover: u64, e: &TouchEvidence, paid: u64| claim_payable(status, t0, cover, e, arm, threshold, paid);
        // armed exactly at the print (t0 + 30 = publish time): paid
        assert_eq!(pays(open, 9_970, 100_000_000, &single, 0), Some(100_000_000));
        // bought less than 30 s before the print: skipped (buy-after-touch protection)
        assert_eq!(pays(open, 9_971, 100_000_000, &single, 0), None);
        // already terminal: skipped (a second proof, or a duplicate in the batch)
        for s in [ClaimStatus::Paid, ClaimStatus::Expired, ClaimStatus::Sold] {
            assert_eq!(pays(s as u8, 9_000, 100_000_000, &single, 0), None);
        }
        // above the size threshold: rule (a) is not enough, (b) and (c) are
        assert_eq!(pays(open, 9_000, threshold, &single, 0), Some(threshold));
        assert_eq!(pays(open, 9_000, threshold + 1, &single, 0), None);
        assert_eq!(pays(open, 9_000, threshold + 1, &ev(TouchRule::Pair, 10_000), 0), Some(0));
        assert_eq!(pays(open, 9_000, threshold + 1, &ev(TouchRule::Chainlink, 10_000), 0), Some(0));
        // rule (b) is judged on its EARLIER print: both prints must be armed
        let pair = ev(TouchRule::Pair, 10_000);
        assert_eq!(pays(open, 9_972, 1, &pair, 0), None, "armed only for the later print");
    }

    /// Risk 9: the size threshold binds on the rung's cumulative rule-(a)
    /// payouts. Ten $100 claims and one print: rule (a) pays the first ten
    /// only up to $1,000 in total; the rest waits for rule (b) or (c).
    #[test]
    fn single_print_payouts_stop_at_the_rung_threshold() {
        use airbag_guard::pyth::TouchRule;
        let usd = 1_000_000u64;
        let ev = |rule: TouchRule| TouchEvidence {
            rule,
            earliest_publish_time: 10_000,
            latest_publish_time: 10_003,
            price_e18: 1,
            posted_slot: 1,
            write_authority: [0; 32],
        };
        let open = ClaimStatus::Open as u8;
        let threshold = 1_000 * usd;
        let mut single_paid = 0u64;
        let mut paid = 0;
        for _ in 0..12 {
            if let Some(t) = claim_payable(open, 9_000, 100 * usd, &ev(TouchRule::Single), 30, threshold, single_paid) {
                single_paid = t;
                paid += 1;
            }
        }
        assert_eq!((paid, single_paid), (10, threshold));
        // the same print again (a second transaction) pays nothing more
        assert_eq!(claim_payable(open, 9_000, 100 * usd, &ev(TouchRule::Single), 30, threshold, single_paid), None);
        // rule (b) pays the remaining two and leaves the budget untouched
        assert_eq!(claim_payable(open, 9_000, 100 * usd, &ev(TouchRule::Pair), 30, threshold, single_paid), Some(single_paid));
    }

    /// O13: expiry needs one complete pinned stack; a receiver from one stack
    /// and a Wormhole receiver from the other do not make a provable path.
    #[test]
    fn expiry_needs_one_fully_pinned_stack() {
        assert!(one_stack_pinned(true, true, false, false));
        assert!(one_stack_pinned(false, false, true, true));
        assert!(one_stack_pinned(true, true, true, true));
        assert!(!one_stack_pinned(true, false, false, true), "mixed halves are not a stack");
        assert!(!one_stack_pinned(false, true, true, false));
        assert!(!one_stack_pinned(false, false, false, false), "both stacks redeployed and unflagged");
    }

    #[test]
    fn creator_fee_account_is_the_market_authority_usdc_ata() {
        let usdc = Pubkey::new_from_array(airbag_guard::ids::USDC_MINT_MAINNET);
        let (authority, bump) = Pubkey::find_program_address(&[crate::constants::MARKET_AUTHORITY], &airbag_rungs::ID);
        let ata = anchor_spl::associated_token::get_associated_token_address(&authority, &usdc);
        assert_eq!(creator_fee_account(bump, &usdc).unwrap(), ata);
        // any other account owned by the authority (or a wrong bump) does not match
        assert_ne!(creator_fee_account(bump, &Pubkey::new_unique()).unwrap(), ata);
        assert!(creator_fee_account(bump.wrapping_sub(1), &usdc).ok() != Some(ata));
    }

    #[test]
    fn bounty_goes_to_the_poster() {
        let prover = Pubkey::new_unique();
        let poster = Pubkey::new_unique();
        let price = Pubkey::new_unique();
        assert_eq!(bounty_recipient(&poster, &price, &prover), poster, "copying a posted proof earns nothing");
        assert_eq!(bounty_recipient(&price, &price, &prover), prover, "push-feed accounts pay the prover");
        assert_eq!(bounty_recipient(&Pubkey::default(), &price, &prover), prover);
    }

    #[test]
    fn proofs_and_expiries_take_no_price_or_outcome() {
        use anchor_lang::InstructionData;
        assert_eq!(crate::instruction::ExpireBatch {}.data().len(), 8);
        // rule tag + empty Borsh Vec (u32 length) for the optional Chainlink report
        let d = crate::instruction::ProveTouch { rule: 0, chainlink_report: vec![] }.data();
        assert_eq!(d.len(), 8 + 1 + 4);
        assert_eq!(crate::instruction::SellBack { min_usdc_out: 1 }.data().len(), 16);
    }

    /// The sizes docs/ARCHITECTURE.md §3 quotes (rent = (128 + size) × 6,960
    /// lamports); a layout change must update the doc too.
    #[test]
    fn documented_account_sizes() {
        use crate::state::{Claim, RungEscrow};
        use anchor_lang::Space;
        assert_eq!(8 + Claim::INIT_SPACE, 295);
        assert_eq!(8 + RungEscrow::INIT_SPACE, 293);
    }

    #[test]
    fn buy_args_carry_no_price_or_outcome() {
        // Borsh layout: cover, nonce, amount_in, max_premium (u64 each), mode u8, attached bool.
        let a = BuyArgs { cover: 1, nonce: 2, amount_in: 3, max_premium: 4, mode: 0, attached: false };
        let mut v = Vec::new();
        AnchorSerialize::serialize(&a, &mut v).unwrap();
        assert_eq!(v.len(), 8 * 4 + 1 + 1);
    }
}
