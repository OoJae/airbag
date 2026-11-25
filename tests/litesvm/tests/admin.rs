//! Admin and timelock instructions not exercised elsewhere (cancel paths,
//! team withdrawals), the front-run of the one-time initialisation, and the
//! vault's claims-PDA-only entry points called directly.

use airbag_guard::onchain::GuardCode;
use airbag_litesvm::airbag::*;
use airbag_litesvm::env::*;
use airbag_litesvm::report;
use airbag_litesvm::world::*;
use airbag_rungs::errors::RungsError;
use airbag_vault::errors::VaultError;
use anchor_lang::{InstructionData, ToAccountMetas};
use solana_instruction::Instruction;
use solana_signer::Signer;

const B: i64 = 6_200_000_000_000;

#[test]
fn initialisation_cannot_be_front_run() {
    let mut env = Env::new();
    env.set_time(P_BTC - 5 * 86_400);
    let actors = Actors::new();
    let k = Keys::new(&actors);
    let ix = Ix::new(&k, &actors);
    let attacker = kp("init-attacker");
    env.fund(&attacker.pubkey(), 10_000_000_000);
    // the attacker's own params, signed by the attacker, not the upgrade authority:
    // before initialisation only the upgrade authority may write the config stage
    // (review P1-H1), and initialize_config itself checks the upgrade authority
    let params = airbag_rungs::logic::default_config_params(attacker.pubkey(), attacker.pubkey(), attacker.pubkey());
    let bytes = borsh_bytes(&params);
    let i = ix.stage_write(&attacker.pubkey(), airbag_rungs::STAGE_KIND_CONFIG, 0, &bytes[..airbag_rungs::STAGE_CHUNK_MAX]);
    env.send("stage_write (config) by a non-upgrade-authority", &[i], &attacker, &[]).expect(rungs_err(RungsError::StageNotAuthorized));
    // with no stage at all, Anchor refuses the missing stage account (3012)
    let mut i = ix.initialize_config(airbag_rungs::logic::stage_hash(&bytes));
    i.accounts[0].pubkey = attacker.pubkey();
    env.send("initialize_config by a non-upgrade-authority, no stage", &[i], &attacker, &[]).expect_code(3012);
    let vp = airbag_vault::VaultParams::starter(attacker.pubkey(), attacker.pubkey(), attacker.pubkey(), k.treasury_usdc);
    let mut i = ix.initialize_vault(vp);
    i.accounts[0].pubkey = attacker.pubkey();
    env.send("initialize_vault by a non-upgrade-authority", &[i], &attacker, &[]).expect(vault_err(VaultError::InvalidParams));
    // a sub-72 h timelock is refused even from the deployer (mainnet build)
    let deployer = actors.deployer.insecure_clone();
    env.fund(&deployer.pubkey(), 10_000_000_000);
    // no tables stage before the config exists (its writer is the admin)
    let t = borsh_bytes(&suite_tables());
    let i = ix.stage_write(&deployer.pubkey(), airbag_rungs::STAGE_KIND_TABLES, 0, &t[..100]);
    env.send("stage_write (tables) before initialisation", &[i], &deployer, &[]).expect(rungs_err(RungsError::StageInvalid));
    let mut p = airbag_rungs::logic::default_config_params(actors.admin.pubkey(), actors.guardian.pubkey(), actors.factory.pubkey());
    p.timelock_s = 3_600;
    let bytes = borsh_bytes(&p);
    let chunks = ix.stage_chunks(&deployer.pubkey(), airbag_rungs::STAGE_KIND_CONFIG, &bytes);
    // half a stage: the hash of the full object does not match
    env.send("stage_write (config chunk 0, deployer)", &chunks[..1], &deployer, &[]).expect_ok();
    env.send("initialize_config from an incomplete stage", &[ix.initialize_config(airbag_rungs::logic::stage_hash(&bytes))], &deployer, &[])
        .expect(rungs_err(RungsError::StageHashMismatch));
    for (n, c) in chunks.iter().enumerate().skip(1) {
        env.send(&format!("stage_write (config chunk {n}, deployer)"), std::slice::from_ref(c), &deployer, &[]).expect_ok();
    }
    env.send("initialize_config naming another hash", &[ix.initialize_config([7; 32])], &deployer, &[]).expect(rungs_err(RungsError::StageHashMismatch));
    // the deployer's complete stage cannot be consumed by anyone else
    let mut i = ix.initialize_config(airbag_rungs::logic::stage_hash(&bytes));
    i.accounts[0].pubkey = attacker.pubkey();
    env.send("initialize_config by a non-upgrade-authority from the deployer's stage", &[i], &attacker, &[]).expect(rungs_err(RungsError::InvalidParams));
    env.send("initialize_config with a 1 h timelock", &[ix.initialize_config(airbag_rungs::logic::stage_hash(&bytes))], &deployer, &[])
        .expect(rungs_err(RungsError::InvalidParams));
    report::write(&env, "admin_init");
}

#[test]
fn cancel_paths_withdrawals_and_vault_entry_points() {
    let mut w = World::boot(P_BTC - 4 * 86_400 - 3_600);
    let admin = w.actors.admin.insecure_clone();
    let guardian = w.actors.guardian.insecure_clone();
    let c = w.actors.cranker.insecure_clone();
    // config queue: propose, cancel, apply refused
    let params = airbag_rungs::logic::default_config_params(admin.pubkey(), guardian.pubkey(), w.actors.factory.pubkey());
    w.stage_and_propose_config(&params).expect_ok();
    let i = Instruction {
        program_id: RUNGS_ID,
        accounts: airbag_rungs::accounts::CancelConfig { admin: admin.pubkey(), config: w.k.config, pending: w.k.pending_config, instructions: SYSVAR_INSTRUCTIONS }.to_account_metas(None),
        data: airbag_rungs::instruction::CancelConfig {}.data(),
    };
    w.env.send("cancel_config", &[i], &admin, &[]).expect_ok();
    w.env.set_time(w.env.now() + 72 * 3_600 + 1);
    let i = w.ix().apply_config();
    w.env.send("apply_config after a cancel", &[i], &c, &[]).expect(guard_err(GuardCode::TimelockNotElapsed));
    // tables queue: stage v2, cancel, activation refused
    w.stage_tables_and_update(2, &suite_tables()).expect_ok();
    let i = Instruction {
        program_id: RUNGS_ID,
        accounts: airbag_rungs::accounts::CancelTables { admin: admin.pubkey(), config: w.k.config, tables: Keys::tables(2), instructions: SYSVAR_INSTRUCTIONS }.to_account_metas(None),
        data: airbag_rungs::instruction::CancelTables {}.data(),
    };
    w.env.send("cancel_tables (v2)", &[i], &admin, &[]).expect_ok();
    w.env.set_time(w.env.now() + 72 * 3_600 + 1);
    let i = w.ix().activate_tables(2);
    w.env.send("activate_tables of a cancelled version", &[i], &c, &[]).expect(rungs_err(RungsError::TablesNotStaged));
    // re-pin queue: propose (after a redeploy) and cancel
    w.env.set_program_data(&REC_CORE, SLOT0 - 77, None);
    let mut slots = [0u64; 6];
    slots[0] = SLOT0 - 77;
    let i = w.ix().propose_repin(1, slots, &[program_data_of(&REC_CORE)]);
    w.env.send("propose_repin (Core receiver)", &[i], &admin, &[]).expect_ok();
    let i = Instruction {
        program_id: RUNGS_ID,
        accounts: airbag_rungs::accounts::CancelRepin { admin: admin.pubkey(), config: w.k.config, pending: w.k.pending_repin, instructions: SYSVAR_INSTRUCTIONS }.to_account_metas(None),
        data: airbag_rungs::instruction::CancelRepin {}.data(),
    };
    w.env.send("cancel_repin", &[i], &admin, &[]).expect_ok();
    w.env.set_program_data(&REC_CORE, airbag_guard::ids::PYTH_RECEIVER_CORE_DEPLOY_SLOT, None);
    // vault params: queue, cancel
    let vp = w.read::<airbag_vault::Vault>(&w.k.vault).params;
    let i = w.ix().queue_params(vp);
    w.env.send("queue_params", &[i], &admin, &[]).expect_ok();
    let i = Instruction {
        program_id: VAULT_ID,
        accounts: airbag_vault::accounts::VaultAdmin { admin: admin.pubkey(), vault: w.k.vault, instructions: SYSVAR_INSTRUCTIONS }.to_account_metas(None),
        data: airbag_vault::instruction::CancelParams {}.data(),
    };
    w.env.send("cancel_params", &[i], &admin, &[]).expect_ok();
    // team withdrawal: request, guardian cancel, request again, execute after the timelock (free reserve only)
    let dest = w.team_wallet;
    let req = |w: &World, amount: u64| Instruction {
        program_id: VAULT_ID,
        accounts: airbag_vault::accounts::VaultAdmin { admin: admin.pubkey(), vault: w.k.vault, instructions: SYSVAR_INSTRUCTIONS }.to_account_metas(None),
        data: airbag_vault::instruction::RequestWithdrawal { amount, destination: dest }.data(),
    };
    let i = req(&w, 5_000 * USD);
    w.env.send("request_withdrawal ($5,000)", &[i], &admin, &[]).expect_ok();
    let i = Instruction {
        program_id: VAULT_ID,
        accounts: airbag_vault::accounts::CancelWithdrawal { signer: guardian.pubkey(), vault: w.k.vault }.to_account_metas(None),
        data: airbag_vault::instruction::CancelWithdrawal {}.data(),
    };
    w.env.send("cancel_withdrawal (guardian)", &[i], &guardian, &[]).expect_ok();
    let i = req(&w, 5_000 * USD);
    w.env.send("request_withdrawal ($5,000) again", &[i], &admin, &[]).expect_ok();
    let exec = |w: &World| Instruction {
        program_id: VAULT_ID,
        accounts: airbag_vault::accounts::ExecuteWithdrawal {
            vault: w.k.vault,
            vault_authority: w.k.vault_authority,
            reserve: w.k.reserve,
            destination: dest,
            token_program: TOKEN,
        }
        .to_account_metas(None),
        data: airbag_vault::instruction::ExecuteWithdrawal {}.data(),
    };
    let i = exec(&w);
    w.env.send("execute_withdrawal before the ETA", &[i], &c, &[]).expect(guard_err(GuardCode::TimelockNotElapsed));
    w.env.set_time(w.env.now() + 72 * 3_600 + 1);
    let before = w.usdc(&dest);
    let i = exec(&w);
    w.env.send("execute_withdrawal after 72 h (anyone)", &[i], &c, &[]).expect_ok();
    assert_eq!(w.usdc(&dest), before + 5_000 * USD);
    w.check_usdc();
    // lock / pay / bounty accept only the claims PDA as signer
    let g1 = w.env.now() / 60 * 60 + 60;
    w.vol_sample(BTC, FEED_BTC_TEST, 6_290_000_000_000, g1, "vol_sample").expect_ok();
    let r = RungKeys::new(BTC, DOWN, B, w.env.now() + 7_200, market_id("admin/entry"));
    w.create_and_seed(&r, 437, 10_000 * USD, "create_rung + seed_rung").expect_ok();
    let thief = kp("thief");
    w.env.fund(&thief.pubkey(), 1_000_000_000);
    let thief_usdc = w.env.give_usdc(&thief.pubkey(), 0);
    let i = Instruction {
        program_id: VAULT_ID,
        accounts: airbag_vault::accounts::PayClaim {
            claims_authority: thief.pubkey(),
            vault: w.k.vault,
            vault_authority: w.k.vault_authority,
            reserve: w.k.reserve,
            destination: thief_usdc,
            rung: r.rung,
            inventory: r.inventory,
            token_program: TOKEN,
        }
        .to_account_metas(None),
        data: airbag_vault::instruction::PayClaim { cover: 100 * USD }.data(),
    };
    w.env.send("pay_claim signed by a non-claims key", &[i], &thief, &[]).expect_code(2006); // ConstraintSeeds
    let i = Instruction {
        program_id: VAULT_ID,
        accounts: airbag_vault::accounts::ReleaseReserve { claims_authority: thief.pubkey(), vault: w.k.vault, rung: r.rung, inventory: r.inventory }.to_account_metas(None),
        data: airbag_vault::instruction::ReleaseReserve { cover: 0, claims: 0 }.data(),
    };
    w.env.send("release_reserve signed by a non-claims key", &[i], &thief, &[]).expect_code(2006);
    report::write(&w.env, "admin_misc");
}

const FEED_BTC_TEST: [u8; 32] = airbag_guard::ids::FEED_BTC_USD;
