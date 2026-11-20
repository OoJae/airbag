//! pm-AMM instruction builders. Account order, signer/writable flags, PDA seeds
//! and Borsh argument layouts follow idls/pm_amm.json (Anchor IDL spec 0.1.0,
//! generated from github.com/sparkfun-labs/pm-amm @ d5b407b). Discriminators are
//! recomputed as sha256("global:<name>")[..8] and cross-checked against the IDL
//! in tests/idl.rs.

use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};

use crate::env::{
    anchor_discriminator, ata, metadata_pda, METAPLEX_ID, PM_AMM_ID, PROTOCOL_DAO, RENT_SYSVAR_ID,
    SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID,
};
use crate::vendored::ix_math::Direction;

/// All PDAs of one binary market, derived exactly like initialize_market.rs.
#[derive(Clone, Copy, Debug)]
pub struct MarketKeys {
    pub market_id: u64,
    pub market: Address,
    pub yes_mint: Address,
    pub no_mint: Address,
    pub vault: Address,
    pub yes_metadata: Address,
    pub no_metadata: Address,
    pub collateral_mint: Address,
}

impl MarketKeys {
    pub fn derive(market_id: u64, collateral_mint: Address) -> MarketKeys {
        let (market, _) = Address::find_program_address(&[b"market", &market_id.to_le_bytes()], &PM_AMM_ID);
        let (yes_mint, _) = Address::find_program_address(&[b"yes_mint", market.as_ref()], &PM_AMM_ID);
        let (no_mint, _) = Address::find_program_address(&[b"no_mint", market.as_ref()], &PM_AMM_ID);
        let (vault, _) = Address::find_program_address(&[b"vault", market.as_ref()], &PM_AMM_ID);
        MarketKeys {
            market_id,
            market,
            yes_mint,
            no_mint,
            vault,
            yes_metadata: metadata_pda(&yes_mint),
            no_metadata: metadata_pda(&no_mint),
            collateral_mint,
        }
    }

    pub fn lp_position(&self, owner: &Address) -> Address {
        Address::find_program_address(&[b"lp", self.market.as_ref(), owner.as_ref()], &PM_AMM_ID).0
    }
}

fn data(name: &str, args: &[u8]) -> Vec<u8> {
    let mut d = anchor_discriminator("global", name).to_vec();
    d.extend_from_slice(args);
    d
}

fn ix(name: &str, args: &[u8], accounts: Vec<AccountMeta>) -> Instruction {
    Instruction { program_id: PM_AMM_ID, accounts, data: data(name, args) }
}

pub fn initialize_market(authority: &Address, k: &MarketKeys, end_ts: i64, name: &str, initial_price_bps: u16) -> Instruction {
    let mut a = Vec::new();
    a.extend_from_slice(&k.market_id.to_le_bytes());
    a.extend_from_slice(&end_ts.to_le_bytes());
    a.extend_from_slice(&(name.len() as u32).to_le_bytes());
    a.extend_from_slice(name.as_bytes());
    a.extend_from_slice(&initial_price_bps.to_le_bytes());
    ix(
        "initialize_market",
        &a,
        vec![
            AccountMeta::new(*authority, true),
            AccountMeta::new(k.market, false),
            AccountMeta::new_readonly(k.collateral_mint, false),
            AccountMeta::new(k.yes_mint, false),
            AccountMeta::new(k.no_mint, false),
            AccountMeta::new(k.vault, false),
            AccountMeta::new(k.yes_metadata, false),
            AccountMeta::new(k.no_metadata, false),
            AccountMeta::new_readonly(METAPLEX_ID, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(RENT_SYSVAR_ID, false),
        ],
    )
}

pub fn deposit_liquidity(signer: &Address, k: &MarketKeys, user_collateral: &Address, amount: u64) -> Instruction {
    ix(
        "deposit_liquidity",
        &amount.to_le_bytes(),
        vec![
            AccountMeta::new(*signer, true),
            AccountMeta::new(k.market, false),
            AccountMeta::new_readonly(k.collateral_mint, false),
            AccountMeta::new(k.vault, false),
            AccountMeta::new(*user_collateral, false),
            AccountMeta::new(k.lp_position(signer), false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
        ],
    )
}

/// `creator_usdc = None` encodes Anchor's absent optional account (the program id
/// in that slot). `dao_usdc` must be a token account owned by PROTOCOL_DAO.
#[allow(clippy::too_many_arguments)]
pub fn swap(
    signer: &Address,
    k: &MarketKeys,
    user_collateral: &Address,
    user_yes: &Address,
    user_no: &Address,
    dao_usdc: &Address,
    creator_usdc: Option<&Address>,
    direction: Direction,
    amount_in: u64,
    min_output: u64,
) -> Instruction {
    let mut a = vec![direction as u8];
    a.extend_from_slice(&amount_in.to_le_bytes());
    a.extend_from_slice(&min_output.to_le_bytes());
    let creator_meta = match creator_usdc {
        Some(c) => AccountMeta::new(*c, false),
        None => AccountMeta::new_readonly(PM_AMM_ID, false),
    };
    ix(
        "swap",
        &a,
        vec![
            AccountMeta::new(*signer, true),
            AccountMeta::new(k.market, false),
            AccountMeta::new_readonly(k.collateral_mint, false),
            AccountMeta::new(k.yes_mint, false),
            AccountMeta::new(k.no_mint, false),
            AccountMeta::new(k.vault, false),
            AccountMeta::new(*user_collateral, false),
            AccountMeta::new(*user_yes, false),
            AccountMeta::new(*user_no, false),
            AccountMeta::new(*dao_usdc, false),
            creator_meta,
            AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
        ],
    )
}

/// `shares_to_burn_bits` is the raw I80F48 bit pattern of the share amount.
pub fn withdraw_liquidity(signer: &Address, k: &MarketKeys, user_yes: &Address, user_no: &Address, shares_to_burn_bits: u128) -> Instruction {
    ix(
        "withdraw_liquidity",
        &shares_to_burn_bits.to_le_bytes(),
        vec![
            AccountMeta::new(*signer, true),
            AccountMeta::new(k.market, false),
            AccountMeta::new_readonly(k.collateral_mint, false),
            AccountMeta::new(k.yes_mint, false),
            AccountMeta::new(k.no_mint, false),
            AccountMeta::new(k.lp_position(signer), false),
            AccountMeta::new(*user_yes, false),
            AccountMeta::new(*user_no, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
        ],
    )
}

pub fn accrue(k: &MarketKeys) -> Instruction {
    ix("accrue", &[], vec![AccountMeta::new(k.market, false)])
}

pub fn claim_lp_residuals(signer: &Address, k: &MarketKeys, user_yes: &Address, user_no: &Address) -> Instruction {
    ix(
        "claim_lp_residuals",
        &[],
        vec![
            AccountMeta::new_readonly(*signer, true),
            AccountMeta::new(k.market, false),
            AccountMeta::new(k.yes_mint, false),
            AccountMeta::new(k.no_mint, false),
            AccountMeta::new(k.lp_position(signer), false),
            AccountMeta::new(*user_yes, false),
            AccountMeta::new(*user_no, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
        ],
    )
}

pub fn redeem_pair(signer: &Address, k: &MarketKeys, user_yes: &Address, user_no: &Address, user_collateral: &Address, amount: u64) -> Instruction {
    ix(
        "redeem_pair",
        &amount.to_le_bytes(),
        vec![
            AccountMeta::new(*signer, true),
            AccountMeta::new_readonly(k.market, false),
            AccountMeta::new_readonly(k.collateral_mint, false),
            AccountMeta::new(k.yes_mint, false),
            AccountMeta::new(k.no_mint, false),
            AccountMeta::new(k.vault, false),
            AccountMeta::new(*user_yes, false),
            AccountMeta::new(*user_no, false),
            AccountMeta::new(*user_collateral, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
        ],
    )
}

/// Side::Yes = 0, Side::No = 1 (Borsh enum tag).
pub fn resolve_market(signer: &Address, k: &MarketKeys, yes_wins: bool) -> Instruction {
    ix(
        "resolve_market",
        &[if yes_wins { 0 } else { 1 }],
        vec![AccountMeta::new_readonly(*signer, true), AccountMeta::new(k.market, false)],
    )
}

/// `amount` is ignored by the program (it burns the full YES and NO balances).
pub fn claim_winnings(signer: &Address, k: &MarketKeys, user_yes: &Address, user_no: &Address, user_collateral: &Address, amount: u64) -> Instruction {
    ix(
        "claim_winnings",
        &amount.to_le_bytes(),
        vec![
            AccountMeta::new(*signer, true),
            AccountMeta::new_readonly(k.market, false),
            AccountMeta::new_readonly(k.collateral_mint, false),
            AccountMeta::new(k.yes_mint, false),
            AccountMeta::new(k.no_mint, false),
            AccountMeta::new(k.vault, false),
            AccountMeta::new(*user_yes, false),
            AccountMeta::new(*user_no, false),
            AccountMeta::new(*user_collateral, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
        ],
    )
}

pub fn suggest_l_zero(k: &MarketKeys, budget_usdc: u64, sigma_bps: u64) -> Instruction {
    let mut a = budget_usdc.to_le_bytes().to_vec();
    a.extend_from_slice(&sigma_bps.to_le_bytes());
    ix("suggest_l_zero", &a, vec![AccountMeta::new_readonly(k.market, false)])
}

/// The fee recipient the program requires (any token account owned by PROTOCOL_DAO
/// with the market's collateral mint; on mainnet the DAO's USDC ATA HdLPMNJ9...).
pub fn dao_usdc_ata(collateral_mint: &Address) -> Address {
    ata(&PROTOCOL_DAO, collateral_mint)
}
