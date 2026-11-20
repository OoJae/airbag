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
//! TODO(sbf): measure validation CU, per-claim payout CU (vault `pay_claim`
//! CPI + transfer, est. 15–25K) and the largest batch that fits the account
//! limit and 1.4M CU.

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
    // Terms of an existing rung: never gated by the asset's `enabled` flag (M1).
    let threshold = ctx.accounts.config.asset_terms(ctx.accounts.rung.asset).ok_or(ClaimsError::AssetNotEnabled)?.size_threshold;
    let arm_delay = ctx.accounts.config.params.policy.arm_delay_s;
    let usdc = ctx.accounts.config.usdc_mint;

    let rem = ctx.remaining_accounts;
    require!(rem.len().is_multiple_of(2), ClaimsError::RemainingAccountsMalformed);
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
        claim.exit(&crate::ID)?;
        pay(ctx.accounts, ctx.bumps.claims_authority, &pair[1], claim.cover)?;
        paid += 1;
        cover_paid = cover_paid.saturating_add(claim.cover);
        emit!(ClaimPaid {
            claim: pair[0].key(),
            owner: claim.owner,
            destination: pair[1].key(),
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
    let p = cfg.params.policy;
    let asset = *cfg.asset_terms(a.rung.asset).ok_or(ClaimsError::AssetNotEnabled)?;
    let terms = TouchTerms {
        feed_id: asset.pyth_feed_id,
        direction: BarrierDirection::from_u8(a.rung.direction).ok_or(ClaimsError::InvalidRule)?,
        barrier_e8: a.rung.barrier_e8,
        t_end: a.rung.end_ts,
        // O4: only outage time accrued since this rung was created
        proof_deadline: proof_deadline(a.rung.end_ts, p.proof_grace_s, a.rung.proof_extension(cfg)),
    };
    let receivers = cfg.receivers();
    let oracle = p.oracle();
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
        TouchRule::Chainlink => chainlink_touch(a, &terms, &asset.chainlink_stream_id, chainlink_report, now),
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
    let p = a.config.params.policy;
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

fn pay<'info>(a: &ProveTouch<'info>, bump: u8, destination: &AccountInfo<'info>, cover: u64) -> Result<()> {
    let b = [bump];
    let seeds = claims_signer(&b);
    airbag_vault::cpi::pay_claim(
        CpiContext::new_with_signer(
            airbag_vault::ID,
            airbag_vault::cpi::accounts::PayClaim {
                claims_authority: a.claims_authority.to_account_info(),
                vault: a.vault.to_account_info(),
                vault_authority: a.vault_authority.to_account_info(),
                reserve: a.reserve.to_account_info(),
                destination: destination.clone(),
                rung: a.rung.to_account_info(),
                inventory: a.inventory.to_account_info(),
                token_program: a.token_program.to_account_info(),
            },
            &[&seeds],
        ),
        cover,
    )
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
