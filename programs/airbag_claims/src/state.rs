//! Claims accounts (champion.md §4.4, program 2).
//!
//! | account | seeds | role |
//! |---|---|---|
//! | `RungEscrow` | `["escrow", rung]` | holds 2X YES per open claim (I2); token authority of its YES/NO/USDC ATAs (`claim_winnings` and `swap` need all three) |
//! | `Claim` | `["claim", rung, owner, nonce LE]` | one claim: cover X, t0, fill, premium, mode, status, proof evidence |
//! | ClaimsAuthority | `["claims_authority"]` | System-owned PDA with no data; the only signer the vault accepts for lock/release/pay |

use airbag_guard::claim::EscrowBook;
use anchor_lang::prelude::*;

#[account]
#[derive(InitSpace)]
pub struct RungEscrow {
    pub rung: Pubkey,
    pub market: Pubkey,
    pub yes_mint: Pubkey,
    pub no_mint: Pubkey,
    pub yes_account: Pubkey,
    pub no_account: Pubkey,
    pub usdc_account: Pubkey,
    pub open_claims: u32,
    pub open_cover: u64,
    pub escrowed_yes: u64,
    pub total_claims: u64,
    pub total_paid: u64,
    pub total_expired: u64,
    pub total_sold: u64,
    pub bump: u8,
    /// Cover this rung has paid on single-print proofs (rule a), over its whole
    /// life. The asset's size threshold caps it; payouts beyond it need rule (b)
    /// or (c) (P0_STATUS.md §4 risk 9, `airbag_guard::claim::single_rule_budget`).
    pub single_rule_paid: u64,
}

impl RungEscrow {
    pub fn book(&self) -> EscrowBook {
        EscrowBook { open_claims: self.open_claims, open_cover: self.open_cover, escrowed_yes: self.escrowed_yes }
    }

    pub fn set_book(&mut self, b: EscrowBook) {
        self.open_claims = b.open_claims;
        self.open_cover = b.open_cover;
        self.escrowed_yes = b.escrowed_yes;
    }
}

#[account]
#[derive(InitSpace)]
pub struct Claim {
    pub owner: Pubkey,
    pub rung: Pubkey,
    pub nonce: u64,
    /// Cover X (USDC base units).
    pub cover: u64,
    /// Purchase time; prints count from t0 + arm delay.
    pub t0: i64,
    /// YES escrowed: exactly 2X.
    pub escrowed: u64,
    /// `UsdcToYes` gross input, its fee, and the YES it minted.
    pub amount_in: u64,
    pub fee_in: u64,
    pub tokens_out: u64,
    /// Average fill p̄ = (amount_in − fee_in)/tokens_out, I80F48 bits.
    pub p_bar_bits: i128,
    /// Total charged and the part paid into the reserve.
    pub premium: u64,
    pub loading: u64,
    /// D* at purchase (bps) and the path multiplier used (×1e4).
    pub dstar_bps: u64,
    pub path_mult_e4: u16,
    /// `airbag_guard::claim::ClaimMode`.
    pub mode: u8,
    /// Attached cover (feature `phoenix`): the bound trader account, its
    /// subaccount and the liquidation price at purchase (1e-8 USD).
    pub phoenix_trader: Pubkey,
    pub phoenix_subaccount: u8,
    pub liq_price_e8: i64,
    /// `airbag_guard::claim::ClaimStatus`.
    pub status: u8,
    pub terminal_at: i64,
    /// Proof evidence (payouts): rule, publish time, price (1e-18), posted slot, source account.
    pub proof_rule: u8,
    pub proof_publish_time: i64,
    pub proof_price_e18: i128,
    pub proof_posted_slot: u64,
    pub proof_source: Pubkey,
    /// USDC received on a sell-back.
    pub sold_for: u64,
    pub bump: u8,
}

// Compile-time size bounds (rent per claim is paid by the buyer; refundable via
// `close_claim`).
const _: () = assert!(8 + Claim::INIT_SPACE < 400);
const _: () = assert!(8 + RungEscrow::INIT_SPACE < 400);
