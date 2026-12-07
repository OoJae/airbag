//! Native Catch (feature `phoenix`; never in the deploy or devnet build).
//!
//! On a proven touch, a `CatchDeposit` claim is paid straight into its owner's
//! own Phoenix trader account (the one bound and checked through Hawkeye at
//! purchase), in the same `prove_touch` instruction:
//! 1. the vault pays the cover into the catcher PDA's USDC account (the
//!    vault's `pay_claim`, as for a wallet payout);
//! 2. Ember wraps it into Phoenix collateral tokens, signed by the catcher PDA;
//! 3. Phoenix `deposit_funds`, signed by the catcher PDA under the owner's
//!    `DEPOSIT_PERMISSION` (1 << 12) grant, credits the owner's trader account.
//!
//! This is the pattern Phoenix's own Flame program uses on mainnet
//! (spikes/phoenix/NOTES.md §5.3). The grant can only deposit: it cannot
//! withdraw, trade or delegate (§8.2), so the catcher never holds anything
//! between instructions and the money can only reach the owner's own account.
//!
//! **Fallback.** The claim is paid to the owner's USDC account (the pair's
//! second account, checked as before) whenever any of these does not hold:
//! the prover supplied the Catch accounts; Phoenix and Ember are at their
//! pinned deploy slots (`airbag_guard::phoenix::{PHOENIX_PIN, EMBER_PIN}`); the
//! trader account is the one recorded in the claim, owned by Phoenix, with the
//! claim owner as authority, portfolio 0 and the recorded subaccount; and a
//! permission account granted by the owner to the catcher has the deposit bit,
//! is not expired and has uses left (`deposit_grant_ok`). A CPI failure cannot
//! be caught, so these are checked before any money moves. The money path is
//! pinned to the protocols' own accounts (Ember's state and vault PDAs,
//! Phoenix's vault PDA for its collateral mint); a block naming any other is
//! refused as malformed. After the deposit,
//! the catcher's USDC and Phoenix-token balances must be back where they were
//! and Phoenix's vault must hold exactly the cover more, or the instruction
//! fails.
//!
//! Remaining accounts: the `(claim, owner_usdc)` pairs, then optionally the
//! Catch block, found by its first account (the catcher PDA):
//! `[catcher, catcher_usdc (w), catcher_phoenix_token (w), ember,
//! ember_program_data, ember_state, usdc_mint, phoenix_mint (w), ember_vault (w),
//! phoenix, phoenix_program_data, log_authority, global_config (w),
//! global_vault (w)]` followed, in any order, by the owners' trader accounts
//! (w) and permission accounts (w), and, in Phoenix's order, its trader index
//! accounts (`gti..`, `atb..`, w).
//!
//! Layout source: rise-public @ f67e8b45 `rust/ix/src/{ember_deposit,
//! deposit_funds}.rs`; the harness runs the same calls on the mainnet ELFs.

use super::*;
use airbag_guard::claim::ClaimMode;
use airbag_guard::error::GuardError;
use airbag_guard::ids;
use airbag_guard::phoenix as px;

/// Seed of the catcher PDA, the delegate users grant `DEPOSIT_PERMISSION` to.
pub const CATCHER: &[u8] = b"catcher";
/// The catcher PDA `["catcher"]` of this program and its bump, as constants so a
/// proof without a Catch block pays no derivation (`catcher_constants_match`).
pub const CATCHER_KEY: Pubkey = Pubkey::from_str_const("7MpKAUbWssFqFv1ZTMpiAN2wkVzw4LbkYHR671CWG8eL");
pub const CATCHER_BUMP: u8 = 255;
/// Accounts of the Catch block before the trader, permission and index accounts.
const FIXED: usize = 14;
const C_CATCHER: usize = 0;
const C_USDC: usize = 1;
const C_PHX_TOKEN: usize = 2;
const C_EMBER: usize = 3;
const C_EMBER_PD: usize = 4;
const C_EMBER_STATE: usize = 5;
const C_USDC_MINT: usize = 6;
const C_PHX_MINT: usize = 7;
const C_EMBER_VAULT: usize = 8;
const C_PHOENIX: usize = 9;
const C_PHOENIX_PD: usize = 10;
const C_LOG: usize = 11;
const C_GLOBAL_CONFIG: usize = 12;
const C_GLOBAL_VAULT: usize = 13;
/// `deposit_funds` account positions of the trader account and the permission (last).
const D_TRADER: usize = 5;

pub(super) struct Catch<'info> {
    /// The Catch block; empty when the prover passed none (every claim pays the wallet).
    block: &'info [AccountInfo<'info>],
    catcher: Pubkey,
    bump: u8,
    /// Phoenix and Ember are at their pinned builds.
    pinned: bool,
    ember_ix: Instruction,
    deposit_ix: Instruction,
    deposit_infos: Vec<AccountInfo<'info>>,
}

fn pin_ok(program_data: &AccountInfo, pin: &airbag_guard::program_data::ProgramPin) -> bool {
    let Ok(d) = program_data.try_borrow_data() else { return false };
    airbag_guard::program_data::check_pinned(&program_data.owner.to_bytes(), &program_data.key.to_bytes(), &d, pin).is_ok()
}

fn has_disc(a: &AccountInfo, disc: &[u8; 8]) -> bool {
    a.owner.to_bytes() == ids::PHOENIX_PROGRAM_ID && a.try_borrow_data().map(|d| d.len() >= 8 && d[..8] == disc[..]).unwrap_or(false)
}

impl<'info> Catch<'info> {
    /// Split the remaining accounts into the `(claim, owner_usdc)` pairs and the
    /// Catch block, and build the two Catch CPIs once for the batch (the payout
    /// loop then allocates nothing, like `PayCpi`).
    pub(super) fn split(a: &ProveTouch<'info>, rem: &'info [AccountInfo<'info>]) -> Result<(&'info [AccountInfo<'info>], Catch<'info>)> {
        let (catcher, bump) = (CATCHER_KEY, CATCHER_BUMP);
        let none = |rem: &'info [AccountInfo<'info>]| Catch {
            block: &rem[rem.len()..],
            catcher,
            bump,
            pinned: false,
            ember_ix: Instruction { program_id: Pubkey::default(), accounts: Vec::new(), data: Vec::new() },
            deposit_ix: Instruction { program_id: Pubkey::default(), accounts: Vec::new(), data: Vec::new() },
            deposit_infos: Vec::new(),
        };
        let Some(i) = rem.iter().position(|x| x.key == &catcher) else {
            return Ok((rem, none(rem)));
        };
        require!(i % 2 == 0 && rem.len() >= i + FIXED, ClaimsError::RemainingAccountsMalformed);
        let block = &rem[i..];
        let usdc = a.config.usdc_mint;
        let held_by_catcher = |x: &AccountInfo, mint: &Pubkey| -> Result<bool> {
            Ok(x.owner == &token::ID && token::accessor::authority(x)? == catcher && token::accessor::mint(x)? == *mint)
        };
        // the money path is pinned to the protocols' own accounts: Ember's state and vault
        // PDAs, and Phoenix's vault PDA for the Phoenix collateral mint (rise constants.rs)
        let phx_mint = block[C_PHX_MINT].key();
        let (global_vault, _) = Pubkey::find_program_address(&[b"vault", phx_mint.as_ref()], &block[C_PHOENIX].key());
        require!(
            held_by_catcher(&block[C_USDC], &usdc)?
                && held_by_catcher(&block[C_PHX_TOKEN], &phx_mint)?
                && block[C_USDC_MINT].key() == usdc
                && block[C_EMBER].key.to_bytes() == ids::EMBER_PROGRAM_ID
                && block[C_PHOENIX].key.to_bytes() == ids::PHOENIX_PROGRAM_ID
                && block[C_EMBER_STATE].key.to_bytes() == px::EMBER_STATE
                && block[C_EMBER_VAULT].key.to_bytes() == px::EMBER_VAULT
                && block[C_GLOBAL_VAULT].key() == global_vault,
            ClaimsError::RemainingAccountsMalformed
        );
        // Phoenix's trader index accounts: every Phoenix account of the tail that is not
        // a trader or permission account, in the order given (a permission PDA that was
        // never created is not a Phoenix account and is skipped; its claim pays the wallet)
        let tail = &block[FIXED..];
        let index: Vec<&AccountInfo<'info>> = tail
            .iter()
            .filter(|x| x.owner.to_bytes() == ids::PHOENIX_PROGRAM_ID && !has_disc(x, &px::TRADER_ACCOUNT_DISC) && !has_disc(x, &px::PERMISSION_ACCOUNT_DISC))
            .collect();

        let mut data = px::EMBER_DEPOSIT_DISC.to_vec();
        data.extend_from_slice(&0u64.to_le_bytes());
        let ember_ix = Instruction {
            program_id: block[C_EMBER].key(),
            accounts: vec![
                AccountMeta::new_readonly(catcher, true),
                AccountMeta::new_readonly(block[C_EMBER_STATE].key(), false),
                AccountMeta::new_readonly(usdc, false),
                AccountMeta::new(block[C_PHX_MINT].key(), false),
                AccountMeta::new(block[C_USDC].key(), false),
                AccountMeta::new(block[C_PHX_TOKEN].key(), false),
                AccountMeta::new(block[C_EMBER_VAULT].key(), false),
                AccountMeta::new_readonly(token::ID, false),
            ],
            data,
        };
        let mut data = px::DEPOSIT_FUNDS_DISC.to_vec();
        data.extend_from_slice(&0u64.to_le_bytes());
        let mut accounts = vec![
            AccountMeta::new_readonly(block[C_PHOENIX].key(), false),
            AccountMeta::new_readonly(block[C_LOG].key(), false),
            AccountMeta::new(block[C_GLOBAL_CONFIG].key(), false),
            AccountMeta::new_readonly(catcher, true),
            AccountMeta::new(block[C_PHX_TOKEN].key(), false),
            AccountMeta::new(Pubkey::default(), false), // the owner's trader account, per payout
            AccountMeta::new(block[C_GLOBAL_VAULT].key(), false),
            AccountMeta::new_readonly(token::ID, false),
        ];
        let mut deposit_infos = vec![
            block[C_PHOENIX].clone(),
            block[C_LOG].clone(),
            block[C_GLOBAL_CONFIG].clone(),
            block[C_CATCHER].clone(),
            block[C_PHX_TOKEN].clone(),
            block[C_CATCHER].clone(),
            block[C_GLOBAL_VAULT].clone(),
            a.token_program.to_account_info(),
        ];
        for x in index {
            accounts.push(AccountMeta::new(x.key(), false));
            deposit_infos.push(x.clone());
        }
        accounts.push(AccountMeta::new(Pubkey::default(), false)); // the owner's permission, per payout
        deposit_infos.push(block[C_CATCHER].clone());
        let pinned = pin_ok(&block[C_PHOENIX_PD], &px::PHOENIX_PIN) && pin_ok(&block[C_EMBER_PD], &px::EMBER_PIN);
        Ok((
            &rem[..i],
            Catch { block, catcher, bump, pinned, ember_ix, deposit_ix: Instruction { program_id: block[C_PHOENIX].key(), accounts, data }, deposit_infos },
        ))
    }

    /// The owner's trader account and deposit grant for this claim, if every
    /// Catch condition holds (module docs); `None` pays the wallet.
    fn route(&self, claim: &Claim, now: i64) -> Option<(usize, usize)> {
        if self.block.is_empty() || !self.pinned || claim.mode != ClaimMode::CatchDeposit as u8 || claim.phoenix_trader == Pubkey::default() {
            return None;
        }
        let tail = &self.block[FIXED..];
        let owner = claim.owner.to_bytes();
        let t = tail.iter().position(|x| x.key == &claim.phoenix_trader && x.is_writable)?;
        {
            let d = tail[t].try_borrow_data().ok()?;
            let b = px::bind_trader(&tail[t].owner.to_bytes(), &d, &owner).ok()?;
            if b.subaccount_index != claim.phoenix_subaccount {
                return None;
            }
        }
        let catcher = self.catcher.to_bytes();
        let p = tail.iter().position(|x| {
            x.is_writable && x.try_borrow_data().map(|d| px::deposit_grant_ok(&x.owner.to_bytes(), &d, &owner, &catcher, now)).unwrap_or(false)
        })?;
        Some((t, p))
    }

    /// Pay one claim: into the owner's Phoenix account when [`Catch::route`]
    /// allows it, otherwise into `wallet_usdc` (checked by the caller as the
    /// owner's USDC account). Returns where the cover went.
    pub(super) fn pay(&mut self, pay_cpi: &mut PayCpi, a: &ProveTouch<'info>, bump: u8, claim: &Claim, wallet_usdc: &AccountInfo<'info>, now: i64) -> Result<Pubkey> {
        let Some((t, p)) = self.route(claim, now) else {
            pay_cpi.pay(a, bump, wallet_usdc, claim.cover)?;
            return Ok(wallet_usdc.key());
        };
        let cover = claim.cover;
        let b = &self.block;
        let (trader, permission) = (&b[FIXED + t], &b[FIXED + p]);
        let usdc0 = token::accessor::amount(&b[C_USDC])?;
        let tok0 = token::accessor::amount(&b[C_PHX_TOKEN])?;
        let vault0 = token::accessor::amount(&b[C_GLOBAL_VAULT])?;

        // 1. vault → catcher USDC (the vault's pay_claim; its I1 books as for any payout)
        pay_cpi.pay(a, bump, &b[C_USDC], cover)?;
        let seed_bump = [self.bump];
        let seeds: &[&[u8]] = &[CATCHER, &seed_bump];
        // 2. Ember: USDC → Phoenix collateral tokens, both the catcher's
        self.ember_ix.data[8..16].copy_from_slice(&cover.to_le_bytes());
        let ember_infos = [
            b[C_CATCHER].clone(),
            b[C_EMBER_STATE].clone(),
            b[C_USDC_MINT].clone(),
            b[C_PHX_MINT].clone(),
            b[C_USDC].clone(),
            b[C_PHX_TOKEN].clone(),
            b[C_EMBER_VAULT].clone(),
            a.token_program.to_account_info(),
            b[C_EMBER].clone(),
        ];
        invoke_signed(&self.ember_ix, &ember_infos, &[seeds])?;
        // 3. Phoenix deposit_funds into the owner's account under the owner's grant
        let last = self.deposit_ix.accounts.len() - 1;
        self.deposit_ix.accounts[D_TRADER].pubkey = trader.key();
        self.deposit_ix.accounts[last].pubkey = permission.key();
        self.deposit_ix.data[8..16].copy_from_slice(&cover.to_le_bytes());
        self.deposit_infos[D_TRADER] = trader.clone();
        self.deposit_infos[last] = permission.clone();
        invoke_signed(&self.deposit_ix, &self.deposit_infos, &[seeds])?;

        // nothing stayed with the catcher; Phoenix's vault took exactly the cover
        let (usdc1, tok1) = (token::accessor::amount(&b[C_USDC])?, token::accessor::amount(&b[C_PHX_TOKEN])?);
        let vault1 = token::accessor::amount(&b[C_GLOBAL_VAULT])?;
        if usdc1 != usdc0 || tok1 != tok0 {
            return Err(GuardError::ReserveDelta { before: usdc0.saturating_add(tok0), after: usdc1.saturating_add(tok1) }.into());
        }
        if vault1 != vault0.saturating_add(cover) {
            return Err(GuardError::ReserveDelta { before: vault0, after: vault1 }.into());
        }
        Ok(trader.key())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catcher_constants_match() {
        assert_eq!(Pubkey::find_program_address(&[CATCHER], &crate::ID), (CATCHER_KEY, CATCHER_BUMP));
    }
}
