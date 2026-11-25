//! `create_rung`: one pm-AMM market per (asset, direction, barrier, T), created
//! by CPI with the MarketAuthority PDA as `market.authority` and rent payer.
//!
//! Two pm-AMM facts shape it (spikes/pm-amm/INTERFACE.md §13.2):
//! - the first `deposit_liquidity` must land in the same clock second as
//!   `initialize_market`, otherwise every USDC-in swap fails with
//!   `InsufficientVault` (6015) for a long time. This instruction therefore
//!   requires `airbag_vault::seed_rung` for this rung LATER IN THE SAME
//!   TRANSACTION (instructions-sysvar introspection); the vault checks the
//!   same-second condition on its side.
//! - market ids are a global namespace: the caller picks a random nonzero 48-bit
//!   id; a squatted id fails in the System Program and the keeper retries.
//!
//! TODO(sbf): measure `create_rung + seed_rung` CU on the real ELFs (estimate
//! 0.63–1.05M: initialize 122,785 + first deposit 464,730–882,449 measured by
//! the spike, plus our checks) and confirm the 4-of-5 CPI depth
//! (rungs → pm-AMM → Metaplex → System) in LiteSVM.

use crate::constants::*;
use crate::errors::RungsError;
use crate::events::RungCreated;
use crate::logic::{self, CreateRungArgs};
use crate::state::*;
use airbag_guard::ids;
use airbag_guard::onchain::{check_pm_amm_pin, require_following_instruction};
use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token};
use pm_amm_cpi::PmAmm;

#[derive(Accounts)]
#[instruction(args: CreateRungArgs)]
pub struct CreateRung<'info> {
    #[account(mut)]
    pub factory: Signer<'info>,
    #[account(
        mut,
        seeds = [CONFIG],
        bump = config.bump,
        constraint = config.params.rung_factory == factory.key() @ RungsError::NotRungFactory
    )]
    pub config: Box<Account<'info, Config>>,
    /// System-owned PDA holding the SOL that pays the pm-AMM accounts (~0.039 SOL
    /// per market, never returned: there is no close instruction).
    #[account(mut, seeds = [MARKET_AUTHORITY], bump = config.authority_bump)]
    pub market_authority: SystemAccount<'info>,
    #[account(
        init,
        payer = factory,
        space = 8 + Rung::INIT_SPACE,
        seeds = [RUNG, &args.asset.to_le_bytes(), &args.direction.to_le_bytes(), &args.barrier_e8.to_le_bytes(), &args.end_ts.to_le_bytes()],
        bump
    )]
    pub rung: Box<Account<'info, Rung>>,
    #[account(
        init_if_needed,
        payer = factory,
        space = 8 + Fixing::INIT_SPACE,
        seeds = [FIXING, &args.asset.to_le_bytes(), &args.end_ts.to_le_bytes()],
        bump
    )]
    pub fixing: Box<Account<'info, Fixing>>,
    /// CHECK: pm-AMM market PDA `["market", id LE]`; derived and checked in the handler, created by the CPI.
    #[account(mut)]
    pub market: UncheckedAccount<'info>,
    #[account(address = config.usdc_mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    /// CHECK: pm-AMM PDA `["yes_mint", market]`, checked in the handler.
    #[account(mut)]
    pub yes_mint: UncheckedAccount<'info>,
    /// CHECK: pm-AMM PDA `["no_mint", market]`, checked in the handler.
    #[account(mut)]
    pub no_mint: UncheckedAccount<'info>,
    /// CHECK: pm-AMM PDA `["vault", market]`, checked in the handler.
    #[account(mut)]
    pub pm_vault: UncheckedAccount<'info>,
    /// CHECK: Metaplex metadata PDA of the YES mint (checked by Metaplex).
    #[account(mut)]
    pub yes_metadata: UncheckedAccount<'info>,
    /// CHECK: Metaplex metadata PDA of the NO mint (checked by Metaplex).
    #[account(mut)]
    pub no_metadata: UncheckedAccount<'info>,
    /// CHECK: Metaplex Token Metadata program.
    #[account(address = pm_amm_cpi::pda::TOKEN_METADATA_PROGRAM_ID)]
    pub token_metadata_program: UncheckedAccount<'info>,
    pub pm_amm_program: Program<'info, PmAmm>,
    /// CHECK: pm-AMM ProgramData; its deploy slot must equal the pin.
    pub pm_amm_program_data: UncheckedAccount<'info>,
    /// CHECK: instructions sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub rent: Sysvar<'info, Rent>,
}

pub fn handle_create_rung(ctx: Context<CreateRung>, args: CreateRungArgs) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    check_pm_amm_pin(&ctx.accounts.pm_amm_program_data, ctx.accounts.config.params.pm_amm_slot)?;
    logic::validate_create(&args, &ctx.accounts.config.params, now)?;

    let (market, _) = pm_amm_cpi::pda::market(args.market_id);
    require_keys_eq!(ctx.accounts.market.key(), market, RungsError::MarketAddressMismatch);
    require!(ctx.accounts.market.data_is_empty(), RungsError::MarketIdInUse);
    require_keys_eq!(ctx.accounts.yes_mint.key(), pm_amm_cpi::pda::yes_mint(&market).0, RungsError::MarketAddressMismatch);
    require_keys_eq!(ctx.accounts.no_mint.key(), pm_amm_cpi::pda::no_mint(&market).0, RungsError::MarketAddressMismatch);
    require_keys_eq!(ctx.accounts.pm_vault.key(), pm_amm_cpi::pda::collateral_vault(&market).0, RungsError::MarketAddressMismatch);

    // The vault's first deposit must follow in this transaction (same clock second).
    require_following_instruction(&ctx.accounts.instructions, &ids::AIRBAG_VAULT_ID, &SEED_RUNG_DISC, &ctx.accounts.rung.key())?;

    // validate_create checked the asset is enabled
    let asset = *ctx.accounts.config.asset(args.asset).ok_or(RungsError::AssetNotEnabled)?;
    // P1-L7 (P1-L1 follow-up): a rung joining an existing fixing must prove on
    // feeds the fixing settles on (its own terms freeze the current feeds)
    let f = &ctx.accounts.fixing;
    require!(
        logic::fixing_feeds_match(f.end_ts, &f.pyth_feed_id, &f.chainlink_stream_id, &asset),
        RungsError::FixingFeedMismatch
    );

    init_market_cpi(&ctx, &args)?;

    let rung_key = ctx.accounts.rung.key();
    let fixing_key = ctx.accounts.fixing.key();
    let terms = RungTerms::new(&ctx.accounts.config.params.policy, &asset);
    let f = &mut ctx.accounts.fixing;
    if f.end_ts == 0 {
        f.asset = args.asset;
        f.end_ts = args.end_ts;
        f.bump = ctx.bumps.fixing;
        // P1-L1: the fixing settles on the feeds in force when it was created
        f.pyth_feed_id = asset.pyth_feed_id;
        f.chainlink_stream_id = asset.chainlink_stream_id;
    }
    let r = &mut ctx.accounts.rung;
    r.asset = args.asset;
    r.direction = args.direction;
    r.barrier_e8 = args.barrier_e8;
    r.end_ts = args.end_ts;
    r.market = market;
    r.market_id = args.market_id;
    r.yes_mint = ctx.accounts.yes_mint.key();
    r.no_mint = ctx.accounts.no_mint.key();
    r.pm_vault = ctx.accounts.pm_vault.key();
    r.fixing = fixing_key;
    r.seed_price_bps = args.seed_price_bps;
    r.created_at = now;
    r.status = RUNG_LIVE;
    r.outcome = OUTCOME_NONE;
    r.settled_at = 0;
    r.settle_value_e18 = 0;
    r.settle_mode = 0;
    r.bump = ctx.bumps.rung;
    // O4: outages that ended before this rung existed never extend its deadline
    r.extension_at_create = ctx.accounts.config.proof_extension_s;
    r.class = args.class;
    // P1-L1: the claim terms are frozen for the rung's life
    r.terms = terms;
    ctx.accounts.config.rungs_created = ctx.accounts.config.rungs_created.saturating_add(1);

    emit!(RungCreated {
        rung: rung_key,
        market,
        market_id: args.market_id,
        fixing: fixing_key,
        asset: args.asset,
        direction: args.direction,
        barrier_e8: args.barrier_e8,
        end_ts: args.end_ts,
        seed_price_bps: args.seed_price_bps,
        class: args.class,
    });
    Ok(())
}

fn init_market_cpi(ctx: &Context<CreateRung>, args: &CreateRungArgs) -> Result<()> {
    let a = &ctx.accounts;
    let bump = [a.config.authority_bump];
    let seeds: &[&[u8]] = &[MARKET_AUTHORITY, &bump];
    let signer = &[seeds];
    let accounts = pm_amm_cpi::cpi::accounts::InitializeMarket {
        authority: a.market_authority.to_account_info(),
        market: a.market.to_account_info(),
        collateral_mint: a.collateral_mint.to_account_info(),
        yes_mint: a.yes_mint.to_account_info(),
        no_mint: a.no_mint.to_account_info(),
        vault: a.pm_vault.to_account_info(),
        yes_metadata: a.yes_metadata.to_account_info(),
        no_metadata: a.no_metadata.to_account_info(),
        token_metadata_program: a.token_metadata_program.to_account_info(),
        system_program: a.system_program.to_account_info(),
        token_program: a.token_program.to_account_info(),
        rent: a.rent.to_account_info(),
    };
    pm_amm_cpi::cpi::initialize_market(
        CpiContext::new_with_signer(pm_amm_cpi::ID, accounts, signer),
        args.market_id,
        args.end_ts,
        args.name.clone(),
        args.seed_price_bps,
    )
}
