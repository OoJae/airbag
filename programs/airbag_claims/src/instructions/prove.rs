//! `prove_touch`: anyone with a signed print through the barrier pays every
//! open claim it covers. No price, time or outcome comes from the caller.
//!
//! Rules (PLAN.md "Trigger"; NOTES.md §5a):
//! - (a) one Full print from a pinned, allowlisted receiver, conf <= 0.25 %;
//! - (b) two Full prints 1–10 s apart, each conf <= 2 %;
//! - (c) a Chainlink Data Streams report (feature `chainlink`, UNCONFIRMED).
//!
//! The print must be at or through the barrier, published in `[t0 + 30 s, T]`
//! (the claim-specific lower bound is checked per claim) and submitted before
//! `T + 1 h + outage extension` (the extension accrued since the rung was
//! created, O4). Rule (a) pays a rung at most the asset's size threshold in
//! total, over all its proofs; claims beyond it need rule (b) or (c) (risk 9).
//!
//! Remaining accounts: `(claim, owner_usdc)` pairs. Per claim: Open → Paid in
//! the claim account BEFORE any transfer (a duplicate in the batch then sees
//! `Paid` and is skipped), the vault pays X into the owner's USDC account (I7),
//! and the escrowed 2X YES go to the vault (one transfer for the batch).
//! Payouts never call the pm-AMM, so they work even if it is upgraded.
//!
//! Terms: every time, conf cap, feed and the rule-(a) budget come from the
//! rung's `RungTerms`, frozen at creation (review P1-L1), never the live config.
//!
//! Heap (review P1 / docs/CU_TABLE.md §6.2): the program's 32 KB bump heap is
//! never freed, and the generated Anchor CPI plus `emit!` allocated about
//! 2.5 KB per paid claim, so the 13th payout ran out of memory. The payout CPI
//! is now built once per batch and re-used (`PayCpi`), and `ClaimPaid` is
//! logged from a stack buffer (`log_event`): a paid claim allocates nothing,
//! so the batch is bounded by the 64-account lock limit (20 claims with
//! distinct owners) and by [`crate::logic::MAX_PROVE_BATCH`], not the heap.

use crate::constants::*;
use crate::errors::ClaimsError;
use crate::events::{ClaimPaid, TouchProven};
use crate::logic;
use crate::state::*;
use airbag_guard::claim::{proof_deadline, ClaimStatus};
use airbag_guard::onchain::with_view;
use airbag_guard::pyth::{self, TouchEvidence, TouchRule, TouchTerms};
use airbag_guard::BarrierDirection;
use airbag_rungs::state::{Config as RungsConfig, Rung, Tables};
use airbag_vault::program::AirbagVault;
use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

#[derive(Accounts)]
pub struct ProveTouch<'info> {
    #[account(mut)]
    pub prover: Signer<'info>,
    #[account(seeds = [CONFIG], bump = config.bump, seeds::program = airbag_rungs::ID)]
    pub config: Box<Account<'info, RungsConfig>>,
    #[account(constraint = tables.version == config.active_tables_version @ ClaimsError::TablesNotActive)]
    pub tables: Box<Account<'info, Tables>>,
    pub rung: Box<Account<'info, Rung>>,
    #[account(mut, seeds = [ESCROW, rung.key().as_ref()], bump = escrow.bump, has_one = rung)]
    pub escrow: Box<Account<'info, RungEscrow>>,
    /// CHECK: first Pyth print (re-validated); unused for rule (c).
    pub price_a: UncheckedAccount<'info>,
    /// CHECK: ProgramData of `price_a`'s receiver (pin check).
    pub receiver_program_data_a: UncheckedAccount<'info>,
    /// CHECK: ProgramData of the Wormhole receiver behind `price_a`'s receiver (pin check, R1).
    pub wormhole_program_data_a: UncheckedAccount<'info>,
    /// CHECK: second print, rule (b).
    pub price_b: Option<UncheckedAccount<'info>>,
    /// CHECK: ProgramData of `price_b`'s receiver.
    pub receiver_program_data_b: Option<UncheckedAccount<'info>>,
    /// CHECK: ProgramData of the Wormhole receiver behind `price_b`'s receiver.
    pub wormhole_program_data_b: Option<UncheckedAccount<'info>>,
    #[account(mut, address = escrow.yes_account)]
    pub escrow_yes: Box<Account<'info, TokenAccount>>,
    #[account(address = rung.yes_mint)]
    pub yes_mint: Box<Account<'info, Mint>>,
    /// CHECK: airbag_vault's VaultAuthority PDA (owner of the vault's YES inventory).
    #[account(seeds = [VAULT_AUTHORITY], bump, seeds::program = airbag_vault::ID)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = prover, associated_token::mint = yes_mint, associated_token::authority = vault_authority)]
    pub vault_yes: Box<Account<'info, TokenAccount>>,
    /// CHECK: validated by the vault.
    #[account(mut)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: validated by the vault.
    #[account(mut)]
    pub reserve: UncheckedAccount<'info>,
    /// CHECK: validated by the vault.
    #[account(mut)]
    pub inventory: UncheckedAccount<'info>,
    /// CHECK: validated by the vault.
    #[account(mut)]
    pub bounty_pool: UncheckedAccount<'info>,
    /// Optional: where the prover bounty goes (owner must be the bounty recipient).
    #[account(mut)]
    pub bounty_destination: Option<Box<Account<'info, TokenAccount>>>,
    /// CHECK: this program's signer PDA for vault CPIs.
    #[account(seeds = [CLAIMS_AUTHORITY], bump)]
    pub claims_authority: UncheckedAccount<'info>,
    pub vault_program: Program<'info, AirbagVault>,
    // Rule (c) only (feature `chainlink`); pass the program id for None.
    /// CHECK: Chainlink verifier (pinned).
    pub cl_verifier_program: Option<UncheckedAccount<'info>>,
    /// CHECK: verifier ProgramData.
    pub cl_verifier_program_data: Option<UncheckedAccount<'info>>,
    /// CHECK: `["verifier"]` PDA.
    pub cl_verifier_account: Option<UncheckedAccount<'info>>,
    /// CHECK: access controller.
    pub cl_access_controller: Option<UncheckedAccount<'info>>,
    /// CHECK: config PDA `[report_context[0]]`.
    pub cl_config_account: Option<UncheckedAccount<'info>>,
    /// CHECK: this program's `["cl_user"]` PDA (the verify signer).
    pub cl_user: Option<UncheckedAccount<'info>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_prove_touch<'info>(ctx: Context<'info, ProveTouch<'info>>, rule: u8, chainlink_report: Vec<u8>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let rule = TouchRule::from_u8(rule).ok_or(ClaimsError::InvalidRule)?;
    let evidence = validate(ctx.accounts, rule, chainlink_report, now)?;
    let source = ctx.accounts.price_a.key();
    // P1-L1: the rung's frozen terms (never gated by `enabled` either, M1)
    let terms = ctx.accounts.rung.terms;
    let (threshold, arm_delay) = (terms.size_threshold, terms.arm_delay_s);
    let usdc = ctx.accounts.config.usdc_mint;

    let rem = ctx.remaining_accounts; #[cfg(feature = "phoenix")] let (rem, mut catch) = phoenix_catch::Catch::split(ctx.accounts, rem)?;
    require!(rem.len().is_multiple_of(2), ClaimsError::RemainingAccountsMalformed);
    require!(rem.len() / 2 <= logic::MAX_PROVE_BATCH, ClaimsError::BatchTooLarge);
    let mut pay_cpi = PayCpi::new(ctx.accounts);
    let mut book = ctx.accounts.escrow.book();
    let mut single_paid = ctx.accounts.escrow.single_rule_paid;
    let (mut paid, mut cover_paid, mut tokens) = (0u32, 0u64, 0u64);
    for pair in rem.chunks(2) {
        let mut claim: Account<'info, Claim> = Account::try_from(&pair[0])?;
        require_keys_eq!(claim.rung, ctx.accounts.rung.key(), ClaimsError::ClaimRungMismatch);
        let Some(next_single) = logic::claim_payable(claim.status, claim.t0, claim.cover, &evidence, arm_delay, threshold, single_paid) else {
            continue; // already settled, bought after the print, or past the rung's rule-(a) budget
        };
        single_paid = next_single;
        let dest: Account<'info, TokenAccount> = Account::try_from(&pair[1])?;
        require!(dest.owner == claim.owner && dest.mint == usdc, ClaimsError::DestinationNotOwner);
        // state first: one terminal transition, escrow books in the same step
        let claim_cover = claim.cover;
        tokens = tokens.saturating_add(logic::close_claim(&mut claim.status, &mut book, claim_cover, ClaimStatus::Paid)?);
        claim.terminal_at = now;
        claim.proof_rule = rule as u8;
        claim.proof_publish_time = evidence.earliest_publish_time;
        claim.proof_price_e18 = evidence.price_e18;
        claim.proof_posted_slot = evidence.posted_slot;
        claim.proof_source = source;
        claim.exit(&crate::ID)?; #[cfg(not(feature = "phoenix"))]
        pay_cpi.pay(ctx.accounts, ctx.bumps.claims_authority, &pair[1], claim.cover)?; #[cfg(feature = "phoenix")] let paid_to = catch.pay(&mut pay_cpi, ctx.accounts, ctx.bumps.claims_authority, &claim, &pair[1], now)?;
        paid += 1;
        cover_paid = cover_paid.saturating_add(claim.cover);
        log_event(&ClaimPaid {
            claim: pair[0].key(),
            owner: claim.owner, #[cfg(not(feature = "phoenix"))]
            destination: pair[1].key(), #[cfg(feature = "phoenix")] destination: paid_to,
            cover: claim.cover,
            rule: rule as u8,
            publish_time: evidence.earliest_publish_time,
        });
    }

    if tokens > 0 {
        to_vault(ctx.accounts, tokens)?;
    }
    let e = &mut ctx.accounts.escrow;
    e.set_book(book);
    e.total_paid = e.total_paid.saturating_add(paid as u64);
    e.single_rule_paid = single_paid;
    ctx.accounts.escrow_yes.reload()?;
    ctx.accounts.escrow.book().check_balance(ctx.accounts.escrow_yes.amount)?;
    if paid > 0 {
        bounty(ctx.accounts, ctx.bumps.claims_authority, &evidence, paid)?;
    }
    emit!(TouchProven {
        rung: ctx.accounts.rung.key(),
        prover: ctx.accounts.prover.key(),
        rule: rule as u8,
        publish_time: evidence.earliest_publish_time,
        price_e18: evidence.price_e18,
        posted_slot: evidence.posted_slot,
        source,
        claims_paid: paid,
        cover_paid,
        single_rule_paid: single_paid,
    });
    Ok(())
}

fn validate(a: &ProveTouch, rule: TouchRule, chainlink_report: Vec<u8>, now: i64) -> Result<TouchEvidence> {
    let cfg = &a.config;
    // A Pyth-dependency outage stops the Pyth rules only; rule (c) has an
    // independent signer set and its own pin, so it keeps working (review L5).
    if matches!(rule, TouchRule::Single | TouchRule::Pair) {
        require!(!cfg.outage_active(), ClaimsError::OracleOutage);
    }
    // P1-L1: the rung's frozen terms, not the live config
    let rt = a.rung.terms;
    let terms = TouchTerms {
        feed_id: rt.pyth_feed_id,
        direction: BarrierDirection::from_u8(a.rung.direction).ok_or(ClaimsError::InvalidRule)?,
        barrier_e8: a.rung.barrier_e8,
        t_end: a.rung.end_ts,
        // O4: only outage time accrued since this rung was created
        proof_deadline: proof_deadline(a.rung.end_ts, rt.proof_grace_s, a.rung.proof_extension(cfg)),
    };
    let receivers = cfg.receivers();
    let oracle = rt.oracle();
    match rule {
        TouchRule::Single => {
            airbag_rungs::logic::check_print_pins(&cfg.params, &a.price_a, &a.receiver_program_data_a, &a.wormhole_program_data_a)?;
            with_view(&a.price_a, |v| pyth::check_touch_single(v, &terms, &oracle, &receivers, now))
        }
        TouchRule::Pair => {
            let b = a.price_b.as_ref().ok_or(ClaimsError::MissingAccount)?;
            let pdb = a.receiver_program_data_b.as_ref().ok_or(ClaimsError::MissingAccount)?;
            let wdb = a.wormhole_program_data_b.as_ref().ok_or(ClaimsError::MissingAccount)?;
            airbag_rungs::logic::check_print_pins(&cfg.params, &a.price_a, &a.receiver_program_data_a, &a.wormhole_program_data_a)?;
            airbag_rungs::logic::check_print_pins(&cfg.params, b, pdb, wdb)?;
            let (oa, ob) = (a.price_a.owner.to_bytes(), b.owner.to_bytes());
            let (da, db) = (a.price_a.try_borrow_data()?, b.try_borrow_data()?);
            Ok(pyth::check_touch_pair(
                pyth::AccountView { owner: &oa, data: &da },
                pyth::AccountView { owner: &ob, data: &db },
                &terms,
                &oracle,
                &receivers,
                now,
            )?)
        }
        TouchRule::Chainlink => chainlink_touch(a, &terms, &rt.chainlink_stream_id, chainlink_report, now),
    }
}

#[cfg(feature = "chainlink")]
fn need<'info>(o: &Option<UncheckedAccount<'info>>) -> Result<AccountInfo<'info>> {
    o.as_ref().map(|x| x.to_account_info()).ok_or_else(|| error!(ClaimsError::MissingAccount))
}

#[cfg(feature = "chainlink")]
fn chainlink_touch<'info>(a: &ProveTouch<'info>, terms: &TouchTerms, stream: &[u8; 32], report: Vec<u8>, now: i64) -> Result<TouchEvidence> {
    use airbag_guard::chainlink;
    let (prog, pd, acct, ac, cfg_acc, user) = (
        need(&a.cl_verifier_program)?,
        need(&a.cl_verifier_program_data)?,
        need(&a.cl_verifier_account)?,
        need(&a.cl_access_controller)?,
        need(&a.cl_config_account)?,
        need(&a.cl_user)?,
    );
    airbag_guard::onchain::check_pin(&pd, &airbag_rungs::logic::to_pin(a.config.params.pins[airbag_rungs::state::PIN_CHAINLINK]))?;
    let (user_pda, bump) = Pubkey::find_program_address(&[CHAINLINK_USER], &crate::ID);
    require_keys_eq!(user.key(), user_pda, ClaimsError::MissingAccount);
    let b = [bump];
    let seeds: &[&[u8]] = &[CHAINLINK_USER, &b];
    let r = chainlink::cpi::verify(&prog, &acct, &ac, &user, &cfg_acc, report, seeds)?;
    let p = a.rung.terms;
    Ok(chainlink::check_report_touch(
        &r,
        stream,
        terms.direction,
        terms.barrier_e8,
        terms.t_end,
        terms.proof_deadline,
        now,
        p.max_future_skew_s,
        p.max_conf_bps_single,
    )?)
}

#[cfg(not(feature = "chainlink"))]
fn chainlink_touch(_a: &ProveTouch, _terms: &TouchTerms, _stream: &[u8; 32], _report: Vec<u8>, _now: i64) -> Result<TouchEvidence> {
    err!(ClaimsError::FeatureDisabled)
}

fn claims_signer(bump: &[u8; 1]) -> [&[u8]; 2] {
    [CLAIMS_AUTHORITY, bump]
}

/// The vault's `pay_claim` CPI, built once per batch (review P1 heap limit).
///
/// Anchor's generated CPI allocates the instruction data (256 B), the account
/// metas and a `Vec<AccountInfo>` on every call, about 2 KB that the bump heap
/// never frees. Here the instruction is allocated once; each payout only
/// rewrites the destination key and the amount, and passes the account infos
/// as a stack array. The account order is the vault's `PayClaim` (checked
/// against the generated `to_account_metas` in `pay_cpi_matches_the_vault_accounts`).
struct PayCpi {
    ix: Instruction,
}

impl PayCpi {
    const DEST: usize = 4;

    fn new(a: &ProveTouch) -> PayCpi {
        let mut data = Vec::with_capacity(16);
        data.extend_from_slice(<airbag_vault::instruction::PayClaim as anchor_lang::Discriminator>::DISCRIMINATOR);
        data.extend_from_slice(&0u64.to_le_bytes());
        let keys = [
            a.claims_authority.key(),
            a.vault.key(),
            a.vault_authority.key(),
            a.reserve.key(),
            Pubkey::default(),
            a.rung.key(),
            a.inventory.key(),
            a.token_program.key(),
        ];
        PayCpi { ix: Instruction { program_id: airbag_vault::ID, accounts: pay_claim_metas(&keys), data } }
    }

    fn pay<'info>(&mut self, a: &ProveTouch<'info>, bump: u8, destination: &AccountInfo<'info>, cover: u64) -> Result<()> {
        self.ix.accounts[Self::DEST].pubkey = destination.key();
        self.ix.data[8..16].copy_from_slice(&cover.to_le_bytes());
        let infos = [
            a.claims_authority.to_account_info(),
            a.vault.to_account_info(),
            a.vault_authority.to_account_info(),
            a.reserve.to_account_info(),
            destination.clone(),
            a.rung.to_account_info(),
            a.inventory.to_account_info(),
            a.token_program.to_account_info(),
        ];
        let b = [bump];
        let seeds = claims_signer(&b);
        invoke_signed(&self.ix, &infos, &[&seeds]).map_err(Into::into)
    }
}

/// The account metas of the vault's `pay_claim`, in its `PayClaim` order:
/// claims_authority (signer), vault (w), vault_authority, reserve (w),
/// destination (w), rung, inventory (w), token_program.
fn pay_claim_metas(k: &[Pubkey; 8]) -> Vec<AccountMeta> {
    vec![
        AccountMeta::new_readonly(k[0], true),
        AccountMeta::new(k[1], false),
        AccountMeta::new_readonly(k[2], false),
        AccountMeta::new(k[3], false),
        AccountMeta::new(k[4], false),
        AccountMeta::new_readonly(k[5], false),
        AccountMeta::new(k[6], false),
        AccountMeta::new_readonly(k[7], false),
    ]
}

/// `emit!` without the heap: Anchor's `Event::data` allocates a 256-byte Vec
/// per event. The log line is identical (`Program data: base64(disc ‖ borsh)`),
/// so indexers and the generated event decoders are unaffected.
fn log_event<E: anchor_lang::Event + anchor_lang::Discriminator>(e: &E) {
    let mut buf = [0u8; 192];
    let disc = E::DISCRIMINATOR;
    buf[..disc.len()].copy_from_slice(disc);
    let mut w: &mut [u8] = &mut buf[disc.len()..];
    let room = w.len();
    if e.serialize(&mut w).is_ok() {
        let n = disc.len() + room - w.len();
        anchor_lang::solana_program::log::sol_log_data(&[&buf[..n]]);
    }
}

/// The escrowed digitals of paid claims go to the vault (it is the LP and the
/// underwriter: net P&L per claim = premium − X·1{touch}).
fn to_vault(a: &ProveTouch, tokens: u64) -> Result<()> {
    let rung_key = a.rung.key();
    let b = [a.escrow.bump];
    let seeds: &[&[u8]] = &[ESCROW, rung_key.as_ref(), &b];
    token::transfer(
        CpiContext::new_with_signer(
            token::ID,
            Transfer {
                from: a.escrow_yes.to_account_info(),
                to: a.vault_yes.to_account_info(),
                authority: a.escrow.to_account_info(),
            },
            &[seeds],
        ),
        tokens,
    )
}

/// Prover bounty `g × claims paid`, from the bounty pool, to the price
/// account's poster (or the prover for push feeds). Optional and never fatal
/// to a payout: an empty pool pays nothing.
fn bounty(a: &ProveTouch, bump: u8, evidence: &TouchEvidence, paid: u32) -> Result<()> {
    let Some(dest) = a.bounty_destination.as_ref() else {
        return Ok(());
    };
    let recipient = logic::bounty_recipient(&Pubkey::new_from_array(evidence.write_authority), &a.price_a.key(), &a.prover.key());
    require_keys_eq!(dest.owner, recipient, ClaimsError::BountyRecipientMismatch);
    let amount = a.tables.params.gas_usdc.saturating_mul(paid as u64);
    let b = [bump];
    let seeds = claims_signer(&b);
    airbag_vault::cpi::pay_bounty(
        CpiContext::new_with_signer(
            airbag_vault::ID,
            airbag_vault::cpi::accounts::PayBounty {
                claims_authority: a.claims_authority.to_account_info(),
                vault: a.vault.to_account_info(),
                vault_authority: a.vault_authority.to_account_info(),
                bounty_pool: a.bounty_pool.to_account_info(),
                destination: dest.to_account_info(),
                token_program: a.token_program.to_account_info(),
            },
            &[&seeds],
        ),
        amount,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::ToAccountMetas;

    /// The hand-built payout CPI uses exactly the account order, signer and
    /// writable flags of the vault's generated `PayClaim` accounts.
    #[test]
    fn pay_cpi_matches_the_vault_accounts() {
        let k: [Pubkey; 8] = core::array::from_fn(|_| Pubkey::new_unique());
        let generated = airbag_vault::accounts::PayClaim {
            claims_authority: k[0],
            vault: k[1],
            vault_authority: k[2],
            reserve: k[3],
            destination: k[4],
            rung: k[5],
            inventory: k[6],
            token_program: k[7],
        }
        .to_account_metas(None);
        assert_eq!(pay_claim_metas(&k), generated);
        let disc = <airbag_vault::instruction::PayClaim as anchor_lang::Discriminator>::DISCRIMINATOR;
        let data = anchor_lang::InstructionData::data(&airbag_vault::instruction::PayClaim { cover: 7 });
        assert_eq!(&data[..8], disc);
        assert_eq!(&data[8..], &7u64.to_le_bytes());
    }

    /// The stack-buffer event log is byte-identical to `emit!`'s payload.
    #[test]
    fn stack_events_match_anchor_events() {
        let e = ClaimPaid {
            claim: Pubkey::new_unique(),
            owner: Pubkey::new_unique(),
            destination: Pubkey::new_unique(),
            cover: 123,
            rule: 1,
            publish_time: -5,
        };
        let anchor_bytes = anchor_lang::Event::data(&e);
        let mut buf = [0u8; 192];
        let disc = <ClaimPaid as anchor_lang::Discriminator>::DISCRIMINATOR;
        buf[..8].copy_from_slice(disc);
        let mut w: &mut [u8] = &mut buf[8..];
        let room = w.len();
        e.serialize(&mut w).unwrap();
        let n = 8 + room - w.len();
        assert_eq!(&buf[..n], &anchor_bytes[..]);
        assert!(n <= 192);
    }
}

// Native Catch (feature `phoenix`): `prove/phoenix_catch.rs`. Its hooks above are
// appended at the ends of lines 128, 153-154 and 159-160, so that every line of the
// deploy build keeps its number: Anchor's error macros and panic locations embed
// line numbers, and the deploy ELF must stay byte-identical (docs/SBF_BUILD.md).
#[cfg(feature = "phoenix")]
mod phoenix_catch;
