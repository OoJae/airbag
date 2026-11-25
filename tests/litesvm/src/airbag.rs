//! Addresses and instruction builders for our three programs, through the
//! generated Anchor client types (`accounts::*` + `instruction::*`), so the
//! account order and the Borsh arguments are the ones the IDL describes.

use airbag_guard::ids;
use airbag_guard::ids::seeds::*;
use anchor_lang::{InstructionData, ToAccountMetas};
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;

use crate::env::*;

pub fn ix<A: ToAccountMetas, D: InstructionData>(program: Address, accounts: A, data: D) -> Instruction {
    Instruction { program_id: program, accounts: accounts.to_account_metas(None), data: data.data() }
}

/// The roles (all throwaway keys; `deployer` is the programs' upgrade authority).
pub struct Actors {
    pub deployer: Keypair,
    pub admin: Keypair,
    pub guardian: Keypair,
    pub factory: Keypair,
    pub keeper: Keypair,
    pub treasury_owner: Keypair,
    pub prover: Keypair,
    pub cranker: Keypair,
}

impl Actors {
    pub fn new() -> Actors {
        Actors {
            deployer: kp("deployer"),
            admin: kp("admin"),
            guardian: kp("guardian"),
            factory: kp("rung-factory"),
            keeper: kp("keeper"),
            treasury_owner: kp("treasury"),
            prover: kp("prover"),
            cranker: kp("cranker"),
        }
    }
}

impl Default for Actors {
    fn default() -> Self {
        Self::new()
    }
}

/// Static PDAs of the three programs.
pub struct Keys {
    pub config: Address,
    pub pending_config: Address,
    /// The staging buffers of `stage_write` (review P1-H1): config, tables.
    pub stage_config: Address,
    pub stage_tables: Address,
    pub pending_repin: Address,
    pub market_authority: Address,
    pub creator_usdc: Address,
    pub vault: Address,
    pub vault_authority: Address,
    pub reserve: Address,
    pub fee_pool: Address,
    pub bounty_pool: Address,
    pub captains_pool: Address,
    pub claims_authority: Address,
    pub treasury_usdc: Address,
    pub dao_usdc: Address,
}

impl Keys {
    pub fn new(actors: &Actors) -> Keys {
        let market_authority = pda(&[MARKET_AUTHORITY], &RUNGS_ID);
        let vault_authority = pda(&[VAULT_AUTHORITY], &VAULT_ID);
        Keys {
            config: pda(&[CONFIG], &RUNGS_ID),
            pending_config: pda(&[PENDING_CONFIG], &RUNGS_ID),
            stage_config: pda(&[STAGE, &[airbag_rungs::STAGE_KIND_CONFIG]], &RUNGS_ID),
            stage_tables: pda(&[STAGE, &[airbag_rungs::STAGE_KIND_TABLES]], &RUNGS_ID),
            pending_repin: pda(&[PENDING_REPIN], &RUNGS_ID),
            market_authority,
            creator_usdc: ata(&market_authority, &USDC),
            vault: pda(&[b"vault"], &VAULT_ID),
            vault_authority,
            reserve: ata(&vault_authority, &USDC),
            fee_pool: pda(&[FEE_POOL], &VAULT_ID),
            bounty_pool: pda(&[BOUNTY_POOL], &VAULT_ID),
            captains_pool: pda(&[CAPTAINS_POOL], &VAULT_ID),
            claims_authority: pda(&[CLAIMS_AUTHORITY], &CLAIMS_ID),
            treasury_usdc: ata(&actors.treasury_owner.pubkey(), &USDC),
            dao_usdc: ata(&PROTOCOL_DAO, &USDC),
        }
    }

    pub fn tables(version: u16) -> Address {
        pda(&[TABLES, &version.to_le_bytes()], &RUNGS_ID)
    }

    pub fn vol(asset: u8) -> Address {
        pda(&[VOL, &asset.to_le_bytes()], &RUNGS_ID)
    }
}

/// The ProgramData accounts a print owned by `receiver` is pin-checked against
/// (receiver, then the Wormhole receiver it verifies with; R1).
pub fn print_pin_accounts(receiver: &Address) -> (Address, Address) {
    if *receiver == REC_CORE {
        (a(ids::PYTH_RECEIVER_CORE_PROGRAM_DATA), a(ids::PYTH_WORMHOLE_CORE_PROGRAM_DATA))
    } else {
        (a(ids::PYTH_RECEIVER_PRO_PROGRAM_DATA), a(ids::PYTH_WORMHOLE_PRO_PROGRAM_DATA))
    }
}

/// Every address of one rung.
#[derive(Clone, Debug)]
pub struct RungKeys {
    /// Product class the rung is created with (0 cover, 1 ladder).
    pub class: u8,
    pub asset: u8,
    pub direction: u8,
    pub barrier_e8: i64,
    pub end_ts: i64,
    pub market_id: u64,
    pub rung: Address,
    pub fixing: Address,
    pub market: Address,
    pub yes_mint: Address,
    pub no_mint: Address,
    pub pm_vault: Address,
    pub yes_metadata: Address,
    pub no_metadata: Address,
    pub inventory: Address,
    pub lp_position: Address,
    pub escrow: Address,
    pub escrow_yes: Address,
    pub escrow_no: Address,
    pub escrow_usdc: Address,
    pub vault_yes: Address,
    pub vault_no: Address,
}

impl RungKeys {
    pub fn new(asset: u8, direction: u8, barrier_e8: i64, end_ts: i64, market_id: u64) -> RungKeys {
        let rung = pda(&[RUNG, &asset.to_le_bytes(), &direction.to_le_bytes(), &barrier_e8.to_le_bytes(), &end_ts.to_le_bytes()], &RUNGS_ID);
        let market = pda(&[b"market", &market_id.to_le_bytes()], &PM_AMM);
        let yes_mint = pda(&[b"yes_mint", market.as_ref()], &PM_AMM);
        let no_mint = pda(&[b"no_mint", market.as_ref()], &PM_AMM);
        let pm_vault = pda(&[b"vault", market.as_ref()], &PM_AMM);
        let vault_authority = pda(&[VAULT_AUTHORITY], &VAULT_ID);
        let escrow = pda(&[ESCROW, rung.as_ref()], &CLAIMS_ID);
        RungKeys {
            class: 0,
            asset,
            direction,
            barrier_e8,
            end_ts,
            market_id,
            rung,
            fixing: pda(&[FIXING, &asset.to_le_bytes(), &end_ts.to_le_bytes()], &RUNGS_ID),
            market,
            yes_mint,
            no_mint,
            pm_vault,
            yes_metadata: metadata_pda(&yes_mint),
            no_metadata: metadata_pda(&no_mint),
            inventory: pda(&[INVENTORY, rung.as_ref()], &VAULT_ID),
            lp_position: pda(&[b"lp", market.as_ref(), vault_authority.as_ref()], &PM_AMM),
            escrow,
            escrow_yes: ata(&escrow, &yes_mint),
            escrow_no: ata(&escrow, &no_mint),
            escrow_usdc: ata(&escrow, &USDC),
            vault_yes: ata(&vault_authority, &yes_mint),
            vault_no: ata(&vault_authority, &no_mint),
        }
    }

    /// The same rung keys with another product class.
    pub fn with_class(mut self, class: u8) -> RungKeys {
        self.class = class;
        self
    }

    pub fn claim(&self, owner: &Address, nonce: u64) -> Address {
        pda(&[CLAIM, self.rung.as_ref(), owner.as_ref(), &nonce.to_le_bytes()], &CLAIMS_ID)
    }
}

pub struct Ix<'a> {
    pub k: &'a Keys,
    pub actors: &'a Actors,
}

impl<'a> Ix<'a> {
    pub fn new(k: &'a Keys, actors: &'a Actors) -> Self {
        Ix { k, actors }
    }

    // ----------------------------------------------------------------- rungs admin
    /// `stage_write(kind, offset, data)` signed by `writer` (review P1-H1).
    pub fn stage_write(&self, writer: &Address, kind: u8, offset: u16, data: &[u8]) -> Instruction {
        use airbag_rungs::accounts::StageWrite as A;
        let stage = if kind == airbag_rungs::STAGE_KIND_CONFIG { self.k.stage_config } else { self.k.stage_tables };
        ix(
            RUNGS_ID,
            A {
                writer: *writer,
                stage,
                config: self.k.config,
                program_data: program_data_of(&RUNGS_ID),
                instructions: SYSVAR_INSTRUCTIONS,
                system_program: SYSTEM,
            },
            airbag_rungs::instruction::StageWrite { kind, offset, data: data.to_vec() },
        )
    }

    /// The `stage_write` chunks (<= `STAGE_CHUNK_MAX` bytes) of `bytes`, in order.
    pub fn stage_chunks(&self, writer: &Address, kind: u8, bytes: &[u8]) -> Vec<Instruction> {
        bytes
            .chunks(airbag_rungs::STAGE_CHUNK_MAX)
            .enumerate()
            .map(|(i, c)| self.stage_write(writer, kind, (i * airbag_rungs::STAGE_CHUNK_MAX) as u16, c))
            .collect()
    }

    pub fn initialize_config(&self, params_hash: [u8; 32]) -> Instruction {
        use airbag_rungs::accounts::InitializeConfig as A;
        ix(
            RUNGS_ID,
            A {
                deployer: self.actors.deployer.pubkey(),
                program_data: program_data_of(&RUNGS_ID),
                config: self.k.config,
                stage: self.k.stage_config,
                market_authority: self.k.market_authority,
                usdc_mint: USDC,
                fee_account: self.k.creator_usdc,
                instructions: SYSVAR_INSTRUCTIONS,
                token_program: TOKEN,
                associated_token_program: ATA_PROGRAM,
                system_program: SYSTEM,
            },
            airbag_rungs::instruction::InitializeConfig { params_hash },
        )
    }

    pub fn propose_config(&self, admin: &Address, params_hash: [u8; 32]) -> Instruction {
        use airbag_rungs::accounts::ProposeConfig as A;
        ix(
            RUNGS_ID,
            A {
                admin: *admin,
                config: self.k.config,
                pending: self.k.pending_config,
                stage: self.k.stage_config,
                instructions: SYSVAR_INSTRUCTIONS,
                system_program: SYSTEM,
            },
            airbag_rungs::instruction::ProposeConfig { params_hash },
        )
    }

    pub fn apply_config(&self) -> Instruction {
        use airbag_rungs::accounts::ApplyConfig as A;
        ix(
            RUNGS_ID,
            A {
                config: self.k.config,
                pending: self.k.pending_config,
                pyth_core_program_data: a(ids::PYTH_RECEIVER_CORE_PROGRAM_DATA),
                pyth_pro_program_data: a(ids::PYTH_RECEIVER_PRO_PROGRAM_DATA),
                wormhole_core_program_data: a(ids::PYTH_WORMHOLE_CORE_PROGRAM_DATA),
                wormhole_pro_program_data: a(ids::PYTH_WORMHOLE_PRO_PROGRAM_DATA),
            },
            airbag_rungs::instruction::ApplyConfig {},
        )
    }

    pub fn propose_repin(&self, mask: u8, slots: [u64; 6], shown: &[Address]) -> Instruction {
        use airbag_rungs::accounts::ProposeRepin as A;
        let mut i = ix(
            RUNGS_ID,
            A {
                admin: self.actors.admin.pubkey(),
                config: self.k.config,
                pending: self.k.pending_repin,
                instructions: SYSVAR_INSTRUCTIONS,
                system_program: SYSTEM,
            },
            airbag_rungs::instruction::ProposeRepin { mask, slots },
        );
        i.accounts.extend(shown.iter().map(|k| AccountMeta::new_readonly(*k, false)));
        i
    }

    pub fn apply_repin(&self) -> Instruction {
        use airbag_rungs::accounts::ApplyRepin as A;
        ix(
            RUNGS_ID,
            A {
                config: self.k.config,
                pending: self.k.pending_repin,
                pyth_core_program_data: a(ids::PYTH_RECEIVER_CORE_PROGRAM_DATA),
                pyth_pro_program_data: a(ids::PYTH_RECEIVER_PRO_PROGRAM_DATA),
                wormhole_core_program_data: a(ids::PYTH_WORMHOLE_CORE_PROGRAM_DATA),
                wormhole_pro_program_data: a(ids::PYTH_WORMHOLE_PRO_PROGRAM_DATA),
            },
            airbag_rungs::instruction::ApplyRepin {},
        )
    }

    pub fn flag_dependency_change(&self, pin_index: u8, program_data: Address) -> Instruction {
        use airbag_rungs::accounts::FlagDependencyChange as A;
        ix(RUNGS_ID, A { config: self.k.config, program_data }, airbag_rungs::instruction::FlagDependencyChange { pin_index })
    }

    pub fn set_pause(&self, signer: &Address, sales_paused: bool, reanchor_paused: bool) -> Instruction {
        use airbag_rungs::accounts::SetPause as A;
        ix(
            RUNGS_ID,
            A { signer: *signer, config: self.k.config, instructions: SYSVAR_INSTRUCTIONS },
            airbag_rungs::instruction::SetPause { sales_paused, reanchor_paused },
        )
    }

    pub fn init_vol(&self, asset: u8, initial_sigma_bps: u64) -> Instruction {
        use airbag_rungs::accounts::InitVol as A;
        ix(
            RUNGS_ID,
            A { admin: self.actors.admin.pubkey(), config: self.k.config, vol: Keys::vol(asset), instructions: SYSVAR_INSTRUCTIONS, system_program: SYSTEM },
            airbag_rungs::instruction::InitVol { asset, initial_sigma_bps },
        )
    }

    pub fn update_tables(&self, version: u16, params_hash: [u8; 32]) -> Instruction {
        use airbag_rungs::accounts::UpdateTables as A;
        ix(
            RUNGS_ID,
            A {
                admin: self.actors.admin.pubkey(),
                config: self.k.config,
                tables: Keys::tables(version),
                stage: self.k.stage_tables,
                instructions: SYSVAR_INSTRUCTIONS,
                system_program: SYSTEM,
            },
            airbag_rungs::instruction::UpdateTables { version, params_hash },
        )
    }

    pub fn activate_tables(&self, version: u16) -> Instruction {
        use airbag_rungs::accounts::ActivateTables as A;
        ix(RUNGS_ID, A { config: self.k.config, tables: Keys::tables(version) }, airbag_rungs::instruction::ActivateTables {})
    }

    // ----------------------------------------------------------------- rungs permissionless
    pub fn create_rung(&self, r: &RungKeys, seed_price_bps: u16, name: &str) -> Instruction {
        use airbag_rungs::accounts::CreateRung as A;
        ix(
            RUNGS_ID,
            A {
                factory: self.actors.factory.pubkey(),
                config: self.k.config,
                market_authority: self.k.market_authority,
                rung: r.rung,
                fixing: r.fixing,
                market: r.market,
                collateral_mint: USDC,
                yes_mint: r.yes_mint,
                no_mint: r.no_mint,
                pm_vault: r.pm_vault,
                yes_metadata: r.yes_metadata,
                no_metadata: r.no_metadata,
                token_metadata_program: METAPLEX,
                pm_amm_program: PM_AMM,
                pm_amm_program_data: program_data_of(&PM_AMM),
                instructions: SYSVAR_INSTRUCTIONS,
                system_program: SYSTEM,
                token_program: TOKEN,
                rent: SYSVAR_RENT,
            },
            airbag_rungs::instruction::CreateRung {
                args: airbag_rungs::CreateRungArgs {
                    asset: r.asset,
                    direction: r.direction,
                    barrier_e8: r.barrier_e8,
                    end_ts: r.end_ts,
                    market_id: r.market_id,
                    seed_price_bps,
                    name: name.to_string(),
                    class: r.class,
                },
            },
        )
    }

    pub fn vol_sample(&self, asset: u8, version: u16, price_update: &Address, receiver: &Address) -> Instruction {
        use airbag_rungs::accounts::VolSample as A;
        let (rpd, wpd) = print_pin_accounts(receiver);
        ix(
            RUNGS_ID,
            A {
                config: self.k.config,
                tables: Keys::tables(version),
                vol: Keys::vol(asset),
                price_update: *price_update,
                receiver_program_data: rpd,
                wormhole_program_data: wpd,
            },
            airbag_rungs::instruction::VolSample {},
        )
    }

    pub fn record_checkpoint(&self, fixing: &Address, recorder: &Address, slot: u8, price_update: &Address, receiver: &Address, challenge: bool) -> Instruction {
        use airbag_rungs::accounts::RecordCheckpoint as A;
        let (rpd, wpd) = print_pin_accounts(receiver);
        let acc = A {
            recorder: *recorder,
            config: self.k.config,
            fixing: *fixing,
            price_update: *price_update,
            receiver_program_data: rpd,
            wormhole_program_data: wpd,
        };
        if challenge {
            ix(RUNGS_ID, acc, airbag_rungs::instruction::ChallengeCheckpoint { slot })
        } else {
            ix(RUNGS_ID, acc, airbag_rungs::instruction::RecordCheckpoint { slot })
        }
    }

    pub fn settle_rungs(&self, fixing: &Address, rungs: &[&RungKeys], fallback: bool) -> Instruction {
        use airbag_rungs::accounts::SettleRungs as A;
        let acc = A {
            config: self.k.config,
            fixing: *fixing,
            market_authority: self.k.market_authority,
            pm_amm_program: PM_AMM,
            pm_amm_program_data: program_data_of(&PM_AMM),
        };
        let mut i = if fallback {
            ix(RUNGS_ID, acc, airbag_rungs::instruction::FallbackSettle {})
        } else {
            ix(RUNGS_ID, acc, airbag_rungs::instruction::SettleRungs {})
        };
        for r in rungs {
            i.accounts.push(AccountMeta::new(r.rung, false));
            i.accounts.push(AccountMeta::new(r.market, false));
        }
        i
    }

    pub fn forward_creator_fees(&self) -> Instruction {
        use airbag_rungs::accounts::ForwardCreatorFees as A;
        ix(
            RUNGS_ID,
            A {
                config: self.k.config,
                market_authority: self.k.market_authority,
                fee_account: self.k.creator_usdc,
                vault_fee_pool: self.k.fee_pool,
                token_program: TOKEN,
            },
            airbag_rungs::instruction::ForwardCreatorFees {},
        )
    }

    // ----------------------------------------------------------------- vault
    pub fn initialize_vault(&self, params: airbag_vault::VaultParams) -> Instruction {
        use airbag_vault::accounts::InitializeVault as A;
        ix(
            VAULT_ID,
            A {
                deployer: self.actors.deployer.pubkey(),
                program_data: program_data_of(&VAULT_ID),
                vault: self.k.vault,
                vault_authority: self.k.vault_authority,
                usdc_mint: USDC,
                reserve: self.k.reserve,
                fee_pool: self.k.fee_pool,
                bounty_pool: self.k.bounty_pool,
                captains_pool: self.k.captains_pool,
                instructions: SYSVAR_INSTRUCTIONS,
                token_program: TOKEN,
                associated_token_program: ATA_PROGRAM,
                system_program: SYSTEM,
            },
            airbag_vault::instruction::InitializeVault { params },
        )
    }

    pub fn team_deposit(&self, source: &Address, amount: u64) -> Instruction {
        use airbag_vault::accounts::TeamDeposit as A;
        ix(
            VAULT_ID,
            A {
                admin: self.actors.admin.pubkey(),
                vault: self.k.vault,
                source: *source,
                reserve: self.k.reserve,
                instructions: SYSVAR_INSTRUCTIONS,
                token_program: TOKEN,
            },
            airbag_vault::instruction::TeamDeposit { amount },
        )
    }

    pub fn queue_params(&self, params: airbag_vault::VaultParams) -> Instruction {
        use airbag_vault::accounts::VaultAdmin as A;
        ix(
            VAULT_ID,
            A { admin: self.actors.admin.pubkey(), vault: self.k.vault, instructions: SYSVAR_INSTRUCTIONS },
            airbag_vault::instruction::QueueParams { params },
        )
    }

    pub fn apply_params(&self) -> Instruction {
        use airbag_vault::accounts::ApplyParams as A;
        ix(
            VAULT_ID,
            A { vault: self.k.vault, config: self.k.config, pm_amm_program_data: program_data_of(&PM_AMM) },
            airbag_vault::instruction::ApplyParams {},
        )
    }

    /// `seed_rung` with the fresh print its anchor check reads (P1-M2).
    pub fn clear_pm_amm_halt(&self) -> Instruction {
        use airbag_vault::accounts::ClearPmAmmHalt as A;
        ix(
            VAULT_ID,
            A { vault: self.k.vault, config: self.k.config, pm_amm_program_data: program_data_of(&PM_AMM) },
            airbag_vault::instruction::ClearPmAmmHalt {},
        )
    }

    pub fn seed_rung(&self, r: &RungKeys, amount: u64, price_update: &Address, receiver: &Address) -> Instruction {
        use airbag_vault::accounts::SeedRung as A;
        let (rpd, wpd) = print_pin_accounts(receiver);
        ix(
            VAULT_ID,
            A {
                keeper: self.actors.keeper.pubkey(),
                vault: self.k.vault,
                vault_authority: self.k.vault_authority,
                reserve: self.k.reserve,
                config: self.k.config,
                tables: Keys::tables(crate::world::TABLES_V),
                vol: Keys::vol(r.asset),
                rung: r.rung,
                inventory: r.inventory,
                price_update: *price_update,
                receiver_program_data: rpd,
                wormhole_program_data: wpd,
                market: r.market,
                collateral_mint: USDC,
                pm_vault: r.pm_vault,
                lp_position: r.lp_position,
                pm_amm_program: PM_AMM,
                pm_amm_program_data: program_data_of(&PM_AMM),
                system_program: SYSTEM,
                token_program: TOKEN,
            },
            airbag_vault::instruction::SeedRung { amount },
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn reanchor(&self, r: &RungKeys, version: u16, price_update: &Address, receiver: &Address, direction: u8, amount_in: u64, min_output: u64) -> Instruction {
        use airbag_vault::accounts::Reanchor as A;
        let (rpd, wpd) = print_pin_accounts(receiver);
        ix(
            VAULT_ID,
            A {
                keeper: self.actors.keeper.pubkey(),
                vault: self.k.vault,
                vault_authority: self.k.vault_authority,
                config: self.k.config,
                tables: Keys::tables(version),
                vol: Keys::vol(r.asset),
                rung: r.rung,
                inventory: r.inventory,
                price_update: *price_update,
                receiver_program_data: rpd,
                wormhole_program_data: wpd,
                market: r.market,
                collateral_mint: USDC,
                yes_mint: r.yes_mint,
                no_mint: r.no_mint,
                pm_vault: r.pm_vault,
                reserve: self.k.reserve,
                vault_yes: r.vault_yes,
                vault_no: r.vault_no,
                dao_usdc: self.k.dao_usdc,
                creator_usdc: self.k.creator_usdc,
                pm_amm_program: PM_AMM,
                pm_amm_program_data: program_data_of(&PM_AMM),
                token_program: TOKEN,
            },
            airbag_vault::instruction::Reanchor { direction, amount_in, min_output },
        )
    }

    fn lp_exit(&self, r: &RungKeys, payer: &Address) -> airbag_vault::accounts::LpExit {
        airbag_vault::accounts::LpExit {
            payer: *payer,
            vault: self.k.vault,
            vault_authority: self.k.vault_authority,
            config: self.k.config,
            rung: r.rung,
            inventory: r.inventory,
            market: r.market,
            collateral_mint: USDC,
            yes_mint: r.yes_mint,
            no_mint: r.no_mint,
            lp_position: r.lp_position,
            vault_yes: r.vault_yes,
            vault_no: r.vault_no,
            pm_amm_program: PM_AMM,
            pm_amm_program_data: program_data_of(&PM_AMM),
            token_program: TOKEN,
            associated_token_program: ATA_PROGRAM,
            system_program: SYSTEM,
        }
    }

    pub fn final_lock(&self, r: &RungKeys, payer: &Address) -> Instruction {
        ix(VAULT_ID, self.lp_exit(r, payer), airbag_vault::instruction::FinalLock {})
    }

    pub fn claim_residuals(&self, r: &RungKeys) -> Instruction {
        ix(VAULT_ID, self.lp_exit(r, &self.actors.keeper.pubkey()), airbag_vault::instruction::ClaimResiduals {})
    }

    pub fn collect(&self, r: &RungKeys, payer: &Address) -> Instruction {
        use airbag_vault::accounts::Collect as A;
        ix(
            VAULT_ID,
            A {
                payer: *payer,
                vault: self.k.vault,
                vault_authority: self.k.vault_authority,
                config: self.k.config,
                rung: r.rung,
                inventory: r.inventory,
                market: r.market,
                collateral_mint: USDC,
                yes_mint: r.yes_mint,
                no_mint: r.no_mint,
                pm_vault: r.pm_vault,
                vault_yes: r.vault_yes,
                vault_no: r.vault_no,
                reserve: self.k.reserve,
                pm_amm_program: PM_AMM,
                pm_amm_program_data: program_data_of(&PM_AMM),
                token_program: TOKEN,
                associated_token_program: ATA_PROGRAM,
                system_program: SYSTEM,
            },
            airbag_vault::instruction::Collect {},
        )
    }

    pub fn sweep_fees(&self) -> Instruction {
        use airbag_vault::accounts::SweepFees as A;
        ix(
            VAULT_ID,
            A {
                vault: self.k.vault,
                vault_authority: self.k.vault_authority,
                fee_pool: self.k.fee_pool,
                reserve: self.k.reserve,
                bounty_pool: self.k.bounty_pool,
                captains_pool: self.k.captains_pool,
                treasury: self.k.treasury_usdc,
                token_program: TOKEN,
            },
            airbag_vault::instruction::SweepFees {},
        )
    }

    /// kind 0: pm-AMM upgraded (only `pm_amm_program_data`); kinds 1/2: two
    /// prints (a earlier, b later) of `vol.asset`; kind 3: drawdown.
    pub fn trip_breaker(&self, kind: u8, asset: Option<u8>, prints: Option<((Address, Address), (Address, Address))>, pm_amm_pd: bool) -> Instruction {
        use airbag_vault::accounts::TripBreaker as A;
        let (pa, pb, rpa, rpb, wpa, wpb) = match prints {
            Some(((pa, ra), (pb, rb))) => {
                let (rpa, wpa) = print_pin_accounts(&ra);
                let (rpb, wpb) = print_pin_accounts(&rb);
                (Some(pa), Some(pb), Some(rpa), Some(rpb), Some(wpa), Some(wpb))
            }
            None => (None, None, None, None, None, None),
        };
        ix(
            VAULT_ID,
            A {
                vault: self.k.vault,
                config: self.k.config,
                vol: asset.map(Keys::vol),
                price_a: pa,
                price_b: pb,
                receiver_program_data_a: rpa,
                receiver_program_data_b: rpb,
                wormhole_program_data_a: wpa,
                wormhole_program_data_b: wpb,
                pm_amm_program_data: pm_amm_pd.then(|| program_data_of(&PM_AMM)),
            },
            airbag_vault::instruction::TripBreaker { kind },
        )
    }

    // ----------------------------------------------------------------- claims
    pub fn init_rung_escrow(&self, r: &RungKeys, payer: &Address) -> Instruction {
        use airbag_claims::accounts::InitRungEscrow as A;
        ix(
            CLAIMS_ID,
            A {
                payer: *payer,
                config: self.k.config,
                rung: r.rung,
                escrow: r.escrow,
                yes_mint: r.yes_mint,
                no_mint: r.no_mint,
                usdc_mint: USDC,
                escrow_yes: r.escrow_yes,
                escrow_no: r.escrow_no,
                escrow_usdc: r.escrow_usdc,
                token_program: TOKEN,
                associated_token_program: ATA_PROGRAM,
                system_program: SYSTEM,
            },
            airbag_claims::instruction::InitRungEscrow {},
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn buy_claim(&self, r: &RungKeys, version: u16, buyer: &Address, args: airbag_claims::BuyArgs, price_update: &Address, receiver: &Address) -> Instruction {
        self.buy_claim_with_reserve(r, version, buyer, args, price_update, receiver, &self.k.reserve)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn buy_claim_with_reserve(
        &self,
        r: &RungKeys,
        version: u16,
        buyer: &Address,
        args: airbag_claims::BuyArgs,
        price_update: &Address,
        receiver: &Address,
        reserve: &Address,
    ) -> Instruction {
        use airbag_claims::accounts::BuyClaim as A;
        let (rpd, wpd) = print_pin_accounts(receiver);
        ix(
            CLAIMS_ID,
            A {
                buyer: *buyer,
                config: self.k.config,
                tables: Keys::tables(version),
                vol: Keys::vol(r.asset),
                rung: r.rung,
                escrow: r.escrow,
                claim: r.claim(buyer, args.nonce),
                price_update: *price_update,
                receiver_program_data: rpd,
                wormhole_program_data: wpd,
                market: r.market,
                collateral_mint: USDC,
                yes_mint: r.yes_mint,
                no_mint: r.no_mint,
                pm_vault: r.pm_vault,
                buyer_usdc: ata(buyer, &USDC),
                buyer_yes: ata(buyer, &r.yes_mint),
                buyer_no: ata(buyer, &r.no_mint),
                dao_usdc: self.k.dao_usdc,
                creator_usdc: self.k.creator_usdc,
                escrow_yes: r.escrow_yes,
                vault: self.k.vault,
                reserve: *reserve,
                inventory: r.inventory,
                claims_authority: self.k.claims_authority,
                vault_program: VAULT_ID,
                pm_amm_program: PM_AMM,
                pm_amm_program_data: program_data_of(&PM_AMM),
                token_program: TOKEN,
                associated_token_program: ATA_PROGRAM,
                system_program: SYSTEM,
            },
            airbag_claims::instruction::BuyClaim { args },
        )
    }

    /// `prints`: price_a (and price_b for rule 1) with their receivers.
    /// `claims`: (claim, owner USDC account) pairs, in order.
    #[allow(clippy::too_many_arguments)]
    pub fn prove_touch(
        &self,
        r: &RungKeys,
        version: u16,
        prover: &Address,
        rule: u8,
        price_a: (&Address, &Address),
        price_b: Option<(&Address, &Address)>,
        bounty_destination: Option<Address>,
        claims: &[(Address, Address)],
    ) -> Instruction {
        use airbag_claims::accounts::ProveTouch as A;
        let (rpa, wpa) = print_pin_accounts(price_a.1);
        let (pb, rpb, wpb) = match price_b {
            Some((p, rcv)) => {
                let (x, y) = print_pin_accounts(rcv);
                (Some(*p), Some(x), Some(y))
            }
            None => (None, None, None),
        };
        let mut i = ix(
            CLAIMS_ID,
            A {
                prover: *prover,
                config: self.k.config,
                tables: Keys::tables(version),
                rung: r.rung,
                escrow: r.escrow,
                price_a: *price_a.0,
                receiver_program_data_a: rpa,
                wormhole_program_data_a: wpa,
                price_b: pb,
                receiver_program_data_b: rpb,
                wormhole_program_data_b: wpb,
                escrow_yes: r.escrow_yes,
                yes_mint: r.yes_mint,
                vault_authority: self.k.vault_authority,
                vault_yes: r.vault_yes,
                vault: self.k.vault,
                reserve: self.k.reserve,
                inventory: r.inventory,
                bounty_pool: self.k.bounty_pool,
                bounty_destination,
                claims_authority: self.k.claims_authority,
                vault_program: VAULT_ID,
                cl_verifier_program: None,
                cl_verifier_program_data: None,
                cl_verifier_account: None,
                cl_access_controller: None,
                cl_config_account: None,
                cl_user: None,
                token_program: TOKEN,
                associated_token_program: ATA_PROGRAM,
                system_program: SYSTEM,
            },
            airbag_claims::instruction::ProveTouch { rule, chainlink_report: vec![] },
        );
        for (c, dest) in claims {
            i.accounts.push(AccountMeta::new(*c, false));
            i.accounts.push(AccountMeta::new(*dest, false));
        }
        i
    }

    /// `prove_touch` rule (c): a Chainlink Data Streams report verified by CPI
    /// (feature `chainlink`). `price_a` is unused by rule (c) but is a fixed
    /// account slot.
    pub fn prove_touch_chainlink(&self, r: &RungKeys, version: u16, prover: &Address, report: Vec<u8>, cl_config: &Address, claims: &[(Address, Address)]) -> Instruction {
        use airbag_claims::accounts::ProveTouch as A;
        let (rpa, wpa) = print_pin_accounts(&REC_PRO);
        let mut i = ix(
            CLAIMS_ID,
            A {
                prover: *prover,
                config: self.k.config,
                tables: Keys::tables(version),
                rung: r.rung,
                escrow: r.escrow,
                price_a: SYSTEM,
                receiver_program_data_a: rpa,
                wormhole_program_data_a: wpa,
                price_b: None,
                receiver_program_data_b: None,
                wormhole_program_data_b: None,
                escrow_yes: r.escrow_yes,
                yes_mint: r.yes_mint,
                vault_authority: self.k.vault_authority,
                vault_yes: r.vault_yes,
                vault: self.k.vault,
                reserve: self.k.reserve,
                inventory: r.inventory,
                bounty_pool: self.k.bounty_pool,
                bounty_destination: None,
                claims_authority: self.k.claims_authority,
                vault_program: VAULT_ID,
                cl_verifier_program: Some(CHAINLINK),
                cl_verifier_program_data: Some(program_data_of(&CHAINLINK)),
                cl_verifier_account: Some(a(ids::CHAINLINK_VERIFIER_ACCOUNT)),
                cl_access_controller: Some(a(ids::CHAINLINK_ACCESS_CONTROLLER)),
                cl_config_account: Some(*cl_config),
                cl_user: Some(pda(&[CHAINLINK_USER], &CLAIMS_ID)),
                token_program: TOKEN,
                associated_token_program: ATA_PROGRAM,
                system_program: SYSTEM,
            },
            airbag_claims::instruction::ProveTouch { rule: 2, chainlink_report: report },
        );
        for (c, dest) in claims {
            i.accounts.push(AccountMeta::new(*c, false));
            i.accounts.push(AccountMeta::new(*dest, false));
        }
        i
    }

    pub fn record_chainlink_checkpoint(&self, fixing: &Address, recorder: &Address, slot: u8, report: Vec<u8>, cl_config: &Address) -> Instruction {
        use airbag_rungs::accounts::RecordChainlinkCheckpoint as A;
        ix(
            RUNGS_ID,
            A {
                recorder: *recorder,
                config: self.k.config,
                fixing: *fixing,
                verifier_program: CHAINLINK,
                verifier_program_data: program_data_of(&CHAINLINK),
                verifier_account: a(ids::CHAINLINK_VERIFIER_ACCOUNT),
                access_controller: a(ids::CHAINLINK_ACCESS_CONTROLLER),
                config_account: *cl_config,
                cl_user: pda(&[CHAINLINK_USER], &RUNGS_ID),
            },
            airbag_rungs::instruction::RecordChainlinkCheckpoint { slot, compressed_report: report },
        )
    }

    pub fn sell_back(&self, r: &RungKeys, owner: &Address, nonce: u64, min_usdc_out: u64) -> Instruction {
        use airbag_claims::accounts::SellBack as A;
        ix(
            CLAIMS_ID,
            A {
                owner: *owner,
                config: self.k.config,
                rung: r.rung,
                escrow: r.escrow,
                claim: r.claim(owner, nonce),
                market: r.market,
                collateral_mint: USDC,
                yes_mint: r.yes_mint,
                no_mint: r.no_mint,
                pm_vault: r.pm_vault,
                escrow_yes: r.escrow_yes,
                escrow_no: r.escrow_no,
                escrow_usdc: r.escrow_usdc,
                owner_usdc: ata(owner, &USDC),
                dao_usdc: self.k.dao_usdc,
                creator_usdc: self.k.creator_usdc,
                vault: self.k.vault,
                inventory: r.inventory,
                claims_authority: self.k.claims_authority,
                vault_program: VAULT_ID,
                pm_amm_program: PM_AMM,
                pm_amm_program_data: program_data_of(&PM_AMM),
                token_program: TOKEN,
            },
            airbag_claims::instruction::SellBack { min_usdc_out },
        )
    }

    pub fn expire_batch(&self, r: &RungKeys, cranker: &Address, claims: &[Address]) -> Instruction {
        use airbag_claims::accounts::ExpireBatch as A;
        let mut i = ix(
            CLAIMS_ID,
            A {
                cranker: *cranker,
                config: self.k.config,
                rung: r.rung,
                escrow: r.escrow,
                escrow_yes: r.escrow_yes,
                yes_mint: r.yes_mint,
                vault_authority: self.k.vault_authority,
                vault_yes: r.vault_yes,
                vault: self.k.vault,
                inventory: r.inventory,
                claims_authority: self.k.claims_authority,
                pyth_core_program_data: a(ids::PYTH_RECEIVER_CORE_PROGRAM_DATA),
                pyth_pro_program_data: a(ids::PYTH_RECEIVER_PRO_PROGRAM_DATA),
                wormhole_core_program_data: a(ids::PYTH_WORMHOLE_CORE_PROGRAM_DATA),
                wormhole_pro_program_data: a(ids::PYTH_WORMHOLE_PRO_PROGRAM_DATA),
                vault_program: VAULT_ID,
                token_program: TOKEN,
                associated_token_program: ATA_PROGRAM,
                system_program: SYSTEM,
            },
            airbag_claims::instruction::ExpireBatch {},
        );
        i.accounts.extend(claims.iter().map(|c| AccountMeta::new(*c, false)));
        i
    }

    pub fn close_claim(&self, owner: &Address, claim: &Address) -> Instruction {
        use airbag_claims::accounts::CloseClaim as A;
        ix(CLAIMS_ID, A { owner: *owner, claim: *claim }, airbag_claims::instruction::CloseClaim {})
    }
}

// --------------------------------------------------------------------- pm-AMM raw
// Builders copied from spikes/pm-amm/harness/src/pm_ix.rs (account order per
// idls/pm_amm.json; discriminators checked in crates/pm_amm_cpi tests).

fn disc(name: &str) -> [u8; 8] {
    use sha2::{Digest, Sha256};
    Sha256::digest(format!("global:{name}").as_bytes())[..8].try_into().unwrap()
}

/// pm-AMM `swap` signed by `signer` directly (not through our programs).
/// Directions: 0 UsdcToYes, 1 UsdcToNo, 2 YesToUsdc, 3 NoToUsdc, 4 YesToNo, 5 NoToYes.
pub fn pm_swap(signer: &Address, r: &RungKeys, k: &Keys, direction: u8, amount_in: u64, min_output: u64) -> Instruction {
    let mut data = disc("swap").to_vec();
    data.push(direction);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&min_output.to_le_bytes());
    Instruction {
        program_id: PM_AMM,
        accounts: vec![
            AccountMeta::new(*signer, true),
            AccountMeta::new(r.market, false),
            AccountMeta::new_readonly(USDC, false),
            AccountMeta::new(r.yes_mint, false),
            AccountMeta::new(r.no_mint, false),
            AccountMeta::new(r.pm_vault, false),
            AccountMeta::new(ata(signer, &USDC), false),
            AccountMeta::new(ata(signer, &r.yes_mint), false),
            AccountMeta::new(ata(signer, &r.no_mint), false),
            AccountMeta::new(k.dao_usdc, false),
            AccountMeta::new(k.creator_usdc, false),
            AccountMeta::new_readonly(TOKEN, false),
        ],
        data,
    }
}

/// pm-AMM `accrue` (permissionless, market only).
pub fn pm_accrue(r: &RungKeys) -> Instruction {
    Instruction { program_id: PM_AMM, accounts: vec![AccountMeta::new(r.market, false)], data: disc("accrue").to_vec() }
}

/// pm-AMM `claim_winnings` for a holder (burns both sides, pays the winner 1:1).
pub fn pm_claim_winnings(signer: &Address, r: &RungKeys) -> Instruction {
    let mut data = disc("claim_winnings").to_vec();
    data.extend_from_slice(&0u64.to_le_bytes());
    Instruction {
        program_id: PM_AMM,
        accounts: vec![
            AccountMeta::new(*signer, true),
            AccountMeta::new(r.market, false),
            AccountMeta::new_readonly(USDC, false),
            AccountMeta::new(r.yes_mint, false),
            AccountMeta::new(r.no_mint, false),
            AccountMeta::new(r.pm_vault, false),
            AccountMeta::new(ata(signer, &r.yes_mint), false),
            AccountMeta::new(ata(signer, &r.no_mint), false),
            AccountMeta::new(ata(signer, &USDC), false),
            AccountMeta::new_readonly(TOKEN, false),
        ],
        data,
    }
}

/// pm-AMM `initialize_market` signed directly (a squatter's front-run).
pub fn pm_initialize_market(authority: &Address, r: &RungKeys, name: &str, initial_price_bps: u16) -> Instruction {
    let mut data = disc("initialize_market").to_vec();
    data.extend_from_slice(&r.market_id.to_le_bytes());
    data.extend_from_slice(&r.end_ts.to_le_bytes());
    data.extend_from_slice(&(name.len() as u32).to_le_bytes());
    data.extend_from_slice(name.as_bytes());
    data.extend_from_slice(&initial_price_bps.to_le_bytes());
    Instruction {
        program_id: PM_AMM,
        accounts: vec![
            AccountMeta::new(*authority, true),
            AccountMeta::new(r.market, false),
            AccountMeta::new_readonly(USDC, false),
            AccountMeta::new(r.yes_mint, false),
            AccountMeta::new(r.no_mint, false),
            AccountMeta::new(r.pm_vault, false),
            AccountMeta::new(r.yes_metadata, false),
            AccountMeta::new(r.no_metadata, false),
            AccountMeta::new_readonly(METAPLEX, false),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(TOKEN, false),
            AccountMeta::new_readonly(SYSVAR_RENT, false),
        ],
        data,
    }
}

/// pm-AMM `deposit_liquidity(amount)` signed directly by an outside LP (account
/// order per idls/pm_amm.json: signer, market, collateral_mint, vault,
/// user_collateral, lp_position, system_program, token_program).
pub fn pm_deposit_liquidity(signer: &Address, r: &RungKeys, amount: u64) -> Instruction {
    let mut data = disc("deposit_liquidity").to_vec();
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: PM_AMM,
        accounts: vec![
            AccountMeta::new(*signer, true),
            AccountMeta::new(r.market, false),
            AccountMeta::new_readonly(USDC, false),
            AccountMeta::new(r.pm_vault, false),
            AccountMeta::new(ata(signer, &USDC), false),
            AccountMeta::new(pda(&[b"lp", r.market.as_ref(), signer.as_ref()], &PM_AMM), false),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(TOKEN, false),
        ],
        data,
    }
}
