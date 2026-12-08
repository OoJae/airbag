//! A Squads v4 2-of-3 multisig runs Airbag's admin flows end to end, on the mainnet Squads ELF
//! (`SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`, dumped read-only by
//! `scripts/dump_squads.py` into `tests/litesvm/squads/`, sha256-checked against the committed
//! `squads/manifest.json`; without the dump the test prints SKIP).
//!
//! 1. `multisig_create_v2`: three members with every permission, threshold 2, a 1 h Squads time
//!    lock (execution right after the approval is refused, `TimeLockNotReleased`).
//! 2. Hand-over: the boot admin key stages a config whose admin is the multisig's vault 0 PDA,
//!    proposes it, queues vault params with the same admin, and after the 72 h timelocks anyone
//!    applies both: `Config.admin` and `Vault.admin` are the multisig's vault.
//! 3. A config change through Squads: the two `stage_write` chunks and `propose_config`, each a
//!    `vault_transaction_create` + `proposal_create` + two `proposal_approve` +
//!    `vault_transaction_execute`; refused before the second approval (`InvalidProposalStatus`)
//!    and for a non-member (`NotAMember`); a vault `queue_params` proposal (the $250 tier); after
//!    72 h `apply_config` and `apply_params` (anyone) rotate the guardian and the tier.
//! 4. The new guardian pauses sales and re-anchoring directly (one key, no proposal); the
//!    multisig lifts the pause through a proposal (`set_pause` signed by the vault).
//!
//! Every transaction's CU and wire size go to `results/squads_exec.json`; the proposal sizes are
//! compared with the computed ones of docs/CU_TABLE.md §7 (`Squads::proposal_size`).

use airbag_litesvm::env::*;
use airbag_litesvm::report;
use airbag_litesvm::squads::{Squads, SQUADS_V4};
use airbag_litesvm::world::*;
use anchor_lang::AnchorSerialize;
use base64::Engine;
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;

/// The multisig's own time lock between approval and execution (seconds).
const SQUADS_TIME_LOCK: u32 = 3_600;

fn disc(name: &str) -> [u8; 8] {
    Sha256::digest(format!("global:{name}").as_bytes())[..8].try_into().unwrap()
}

fn squads_dir() -> std::path::PathBuf {
    repo_dir().join("tests/litesvm/squads")
}

fn squads_present() -> bool {
    let ok = squads_dir().join("squads_v4.so").exists() && squads_dir().join("accounts/program_config.json").exists();
    if !ok {
        println!("SKIP: no Squads v4 dump in tests/litesvm/squads (run python3 tests/litesvm/scripts/dump_squads.py)");
    }
    ok
}

/// Load the dumped Squads v4 ELF (sha256 against the manifest) and its ProgramConfig account.
fn load_squads(env: &mut Env) {
    let m: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(squads_dir().join("manifest.json")).unwrap()).unwrap();
    assert_eq!(m["program_id"].as_str().unwrap(), SQUADS_V4.to_string());
    let elf = std::fs::read(squads_dir().join("squads_v4.so")).unwrap();
    assert_eq!(hex::encode(Sha256::digest(&elf)), m["sha256"].as_str().unwrap(), "Squads ELF sha256");
    env.svm.add_program(SQUADS_V4, &elf).expect("load Squads v4");
    let a: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(squads_dir().join("accounts/program_config.json")).unwrap()).unwrap();
    let data = base64::engine::general_purpose::STANDARD.decode(a["data_base64"].as_str().unwrap()).unwrap();
    assert_eq!(hex::encode(Sha256::digest(&data)), m["program_config"]["sha256"].as_str().unwrap(), "ProgramConfig sha256");
    let key: Address = a["pubkey"].as_str().unwrap().parse().unwrap();
    assert_eq!(key, pda(&[b"multisig", b"program_config"], &SQUADS_V4));
    env.svm.set_account(key, Account { lamports: a["lamports"].as_u64().unwrap(), data, owner: SQUADS_V4, executable: false, rent_epoch: 0 }).unwrap();
}

/// A 2-of-3 Squads v4 multisig and its vault 0.
struct Ms {
    create_key: Keypair,
    multisig: Address,
    vault: Address,
    members: Vec<Keypair>,
    program_config: Address,
    treasury: Address,
}

impl Ms {
    fn new(label: &str) -> Ms {
        let create_key = kp(&format!("squads-create/{label}"));
        let multisig = pda(&[b"multisig", b"multisig", create_key.pubkey().as_ref()], &SQUADS_V4);
        let vault = pda(&[b"multisig", multisig.as_ref(), b"vault", &[0u8]], &SQUADS_V4);
        let members = (0..3).map(|i| kp(&format!("squads-member/{label}/{i}"))).collect();
        let m: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(squads_dir().join("manifest.json")).unwrap()).unwrap();
        let treasury: Address = m["program_config"]["treasury"].as_str().unwrap().parse().unwrap();
        Ms { create_key, multisig, vault, members, program_config: pda(&[b"multisig", b"program_config"], &SQUADS_V4), treasury }
    }

    fn transaction(&self, index: u64) -> Address {
        pda(&[b"multisig", self.multisig.as_ref(), b"transaction", &index.to_le_bytes()], &SQUADS_V4)
    }

    fn proposal(&self, index: u64) -> Address {
        pda(&[b"multisig", self.multisig.as_ref(), b"transaction", &index.to_le_bytes(), b"proposal"], &SQUADS_V4)
    }

    /// `multisig_create_v2(MultisigCreateArgsV2 { config_authority: None, threshold, members
    /// (every permission: Initiate | Vote | Execute = 7), time_lock, rent_collector: None, memo: None })`.
    fn create_ix(&self, creator: &Address, threshold: u16, time_lock: u32) -> Instruction {
        let mut data = disc("multisig_create_v2").to_vec();
        data.push(0); // config_authority: None
        data.extend_from_slice(&threshold.to_le_bytes());
        data.extend_from_slice(&(self.members.len() as u32).to_le_bytes());
        for m in &self.members {
            data.extend_from_slice(m.pubkey().as_ref());
            data.push(7);
        }
        data.extend_from_slice(&time_lock.to_le_bytes());
        data.push(0); // rent_collector: None
        data.push(0); // memo: None
        Instruction {
            program_id: SQUADS_V4,
            accounts: vec![
                AccountMeta::new_readonly(self.program_config, false),
                AccountMeta::new(self.treasury, false),
                AccountMeta::new(self.multisig, false),
                AccountMeta::new_readonly(self.create_key.pubkey(), true),
                AccountMeta::new(*creator, true),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
            data,
        }
    }

    /// The Squads `TransactionMessage` of `ixs` (src/squads.rs) and its account keys in message
    /// order with the message's flags (the vault is a PDA: not a signer outside).
    fn message(&self, ixs: &[Instruction]) -> (Vec<u8>, Vec<AccountMeta>) {
        let sq = Squads { multisig: self.multisig, vault: self.vault, member: self.members[0].pubkey() };
        let bytes = sq.transaction_message(ixs);
        let (n_signers, n_ws, n_wns) = (bytes[0] as usize, bytes[1] as usize, bytes[2] as usize);
        let n = bytes[3] as usize;
        let keys: Vec<Address> = (0..n).map(|i| Address::try_from(&bytes[4 + 32 * i..4 + 32 * (i + 1)]).unwrap()).collect();
        let metas = keys
            .iter()
            .enumerate()
            .map(|(i, k)| {
                let writable = if i < n_signers { i < n_ws } else { i - n_signers < n_wns };
                AccountMeta { pubkey: *k, is_signer: false, is_writable: writable }
            })
            .collect();
        (bytes, metas)
    }

    /// `vault_transaction_create` (args: vault_index 0, ephemeral_signers 0, the message, memo None).
    fn vault_tx_create_ix(&self, index: u64, member: &Address, ixs: &[Instruction]) -> Instruction {
        let (msg, _) = self.message(ixs);
        let mut data = disc("vault_transaction_create").to_vec();
        data.push(0);
        data.push(0);
        data.extend_from_slice(&(msg.len() as u32).to_le_bytes());
        data.extend_from_slice(&msg);
        data.push(0);
        Instruction {
            program_id: SQUADS_V4,
            accounts: vec![
                AccountMeta::new(self.multisig, false),
                AccountMeta::new(self.transaction(index), false),
                AccountMeta::new_readonly(*member, true),
                AccountMeta::new(*member, true),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
            data,
        }
    }

    fn proposal_create_ix(&self, index: u64, member: &Address) -> Instruction {
        let mut data = disc("proposal_create").to_vec();
        data.extend_from_slice(&index.to_le_bytes());
        data.push(0); // draft: false
        Instruction {
            program_id: SQUADS_V4,
            accounts: vec![
                AccountMeta::new_readonly(self.multisig, false),
                AccountMeta::new(self.proposal(index), false),
                AccountMeta::new_readonly(*member, true),
                AccountMeta::new(*member, true),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
            data,
        }
    }

    fn approve_ix(&self, index: u64, member: &Address) -> Instruction {
        let mut data = disc("proposal_approve").to_vec();
        data.push(0); // memo: None
        Instruction {
            program_id: SQUADS_V4,
            accounts: vec![AccountMeta::new_readonly(self.multisig, false), AccountMeta::new(*member, true), AccountMeta::new(self.proposal(index), false)],
            data,
        }
    }

    fn execute_ix(&self, index: u64, member: &Address, ixs: &[Instruction]) -> Instruction {
        let (_, metas) = self.message(ixs);
        let mut accounts = vec![
            AccountMeta::new_readonly(self.multisig, false),
            AccountMeta::new(self.proposal(index), false),
            AccountMeta::new_readonly(self.transaction(index), false),
            AccountMeta::new_readonly(*member, true),
        ];
        accounts.extend(metas);
        Instruction { program_id: SQUADS_V4, accounts, data: disc("vault_transaction_execute").to_vec() }
    }
}

/// Squads v4 account layouts read back (offsets from state/multisig.rs and state/proposal.rs).
fn multisig_tx_index(env: &Env, ms: &Ms) -> u64 {
    // discriminator 8, create_key 32, config_authority 32, threshold u16, time_lock u32, transaction_index u64
    let d = env.data(&ms.multisig);
    u64::from_le_bytes(d[78..86].try_into().unwrap())
}

/// `Proposal.status` variant: 0 Draft, 1 Active, 2 Rejected, 3 Approved, 4 Executing, 5 Executed, 6 Cancelled.
fn proposal_status(env: &Env, ms: &Ms, index: u64) -> u8 {
    // discriminator 8, multisig 32, transaction_index u64, status (enum tag)
    env.data(&ms.proposal(index))[48]
}

struct Row {
    what: String,
    computed: usize,
    computed_fee: usize,
    sent: usize,
    sent_fee: usize,
    create_cu: u64,
    execute_cu: u64,
    execute_size: usize,
}

/// One proposal through the multisig: create (sent twice, without and with priority-fee budget
/// instructions, on forks, to compare both sizes with §7), proposal, two approvals, execute.
fn propose_and_execute(w: &mut World, ms: &Ms, what: &str, ixs: &[Instruction], rows: &mut Vec<Row>) {
    let index = multisig_tx_index(&w.env, ms) + 1;
    let (m0, m1, m2) = (ms.members[0].insecure_clone(), ms.members[1].insecure_clone(), ms.members[2].insecure_clone());
    let sq = Squads { multisig: ms.multisig, vault: ms.vault, member: m0.pubkey() };
    let create = ms.vault_tx_create_ix(index, &m0.pubkey(), ixs);
    // with the two ComputeBudget instructions a wallet adds for a priority fee (§7 "+fee")
    let mut price = vec![3u8];
    price.extend_from_slice(&10_000u64.to_le_bytes());
    let budget = [set_compute_unit_limit_ix(200_000), Instruction { program_id: COMPUTE_BUDGET, accounts: vec![], data: price }];
    let mut fork = w.env.fork();
    let fee_rep = fork.send_raw(&format!("vault_transaction_create: {what} (+fee)"), &[budget[0].clone(), budget[1].clone(), create.clone()], &m0, &[]);
    fee_rep.expect_ok();
    let rep = w.env.send_raw(&format!("vault_transaction_create: {what}"), &[create], &m0, &[]);
    rep.expect_ok();
    assert_eq!(multisig_tx_index(&w.env, ms), index);
    let create_cu = rep.tx_cu;
    let (sent, sent_fee) = (rep.size, fee_rep.size);
    w.env.reports.push(fee_rep);
    w.env.send(&format!("proposal_create: {what}"), &[ms.proposal_create_ix(index, &m0.pubkey())], &m0, &[]).expect_ok();
    assert_eq!(proposal_status(&w.env, ms, index), 1, "Active");
    w.env.send(&format!("proposal_approve (1 of 2): {what}"), &[ms.approve_ix(index, &m0.pubkey())], &m0, &[]).expect_ok();
    // one approval is not enough
    let rep = w.env.send(&format!("vault_transaction_execute with 1 of 2 approvals: {what}"), &[ms.execute_ix(index, &m2.pubkey(), ixs)], &m2, &[]);
    assert!(rep.log_contains("Error Code: InvalidProposalStatus."), "execute before the threshold: {:?}", rep.error);
    w.env.send(&format!("proposal_approve (2 of 2): {what}"), &[ms.approve_ix(index, &m1.pubkey())], &m1, &[]).expect_ok();
    assert_eq!(proposal_status(&w.env, ms, index), 3, "Approved");
    // the multisig's own time lock (1 h) runs from the approval
    let rep = w.env.send(&format!("vault_transaction_execute inside the Squads time lock: {what}"), &[ms.execute_ix(index, &m2.pubkey(), ixs)], &m2, &[]);
    assert!(rep.log_contains("Error Code: TimeLockNotReleased."), "execute inside the time lock: {:?}", rep.error);
    w.env.set_time(w.env.now() + SQUADS_TIME_LOCK as i64);
    let rep = w.env.send(&format!("vault_transaction_execute: {what}"), &[ms.execute_ix(index, &m2.pubkey(), ixs)], &m2, &[]);
    rep.expect_ok();
    assert_eq!(proposal_status(&w.env, ms, index), 5, "Executed");
    assert!(rep.frames.iter().any(|f| f.depth == 2 && (f.program == RUNGS_ID.to_string() || f.program == VAULT_ID.to_string())), "the admin instruction ran by CPI");
    rows.push(Row {
        what: what.into(),
        computed: sq.proposal_size(ixs, false),
        computed_fee: sq.proposal_size(ixs, true),
        sent,
        sent_fee,
        create_cu,
        execute_cu: rep.tx_cu,
        execute_size: rep.size,
    });
}

#[test]
fn squads_2_of_3_runs_the_admin_flows() {
    if !squads_present() {
        return;
    }
    let mut w = World::boot(P_BTC - 4 * 86_400 - 3_600);
    load_squads(&mut w.env);
    let ms = Ms::new("airbag-admin");
    for m in &ms.members {
        w.env.fund(&m.pubkey(), 10_000_000_000);
    }
    // the vault PDA pays the rent of what the admin creates (stage and pending accounts)
    w.env.fund(&ms.vault, 2_000_000_000);
    let m0 = ms.members[0].insecure_clone();

    // ---- 1. a 2-of-3 multisig
    let ck = ms.create_key.insecure_clone();
    let rep = w.env.send("multisig_create_v2 (2 of 3, every permission, 1 h time lock)", &[ms.create_ix(&m0.pubkey(), 2, SQUADS_TIME_LOCK)], &m0, &[&ck]);
    rep.expect_ok();
    assert_eq!(w.env.svm.get_account(&ms.multisig).unwrap().owner, SQUADS_V4);
    assert_eq!(multisig_tx_index(&w.env, &ms), 0);

    // ---- 2. hand-over: the boot admin key makes the multisig's vault the admin (72 h timelock)
    let (guardian, factory) = (w.actors.guardian.pubkey(), w.actors.factory.pubkey());
    let to_vault = airbag_rungs::logic::default_config_params(ms.vault, guardian, factory);
    w.stage_and_propose_config(&to_vault).expect_ok();
    // the vault program's admin too (its own 72 h queue, `queue_params` / `apply_params`)
    let admin = w.actors.admin.insecure_clone();
    let vp0 = w.read::<airbag_vault::Vault>(&w.k.vault).params;
    let vp = airbag_vault::VaultParams { admin: ms.vault, ..vp0 };
    w.env.send("vault queue_params (hand-over to the Squads vault)", &[w.ix().queue_params(vp)], &admin, &[]).expect_ok();
    w.env.set_time(w.env.now() + 72 * 3_600 + 1);
    let c = w.actors.cranker.insecure_clone();
    w.env.send("apply_config (hand-over to the Squads vault)", &[w.ix().apply_config()], &c, &[]).expect_ok();
    w.env.send("vault apply_params (hand-over to the Squads vault)", &[w.ix().apply_params()], &c, &[]).expect_ok();
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    assert_eq!(cfg.admin, ms.vault, "the Squads vault is the rungs admin");
    assert_eq!(w.read::<airbag_vault::Vault>(&w.k.vault).admin, ms.vault, "the Squads vault is the vault admin");
    // the old key is no longer the admin
    let rep = w.env.send("set_pause by the old admin key (refused)", &[w.ix().set_pause(&admin.pubkey(), true, true)], &admin, &[]);
    rep.expect(rungs_err(airbag_rungs::errors::RungsError::NotGuardian));

    // ---- 3. a config change through Squads: rotate the guardian
    let new_guardian = kp("squads/new-guardian");
    w.env.fund(&new_guardian.pubkey(), 1_000_000_000);
    let params = airbag_rungs::logic::default_config_params(ms.vault, new_guardian.pubkey(), factory);
    let mut bytes = Vec::new();
    params.serialize(&mut bytes).unwrap();
    let mut rows: Vec<Row> = Vec::new();
    // a non-member cannot approve (checked on the first proposal)
    let chunks = w.ix().stage_chunks(&ms.vault, airbag_rungs::STAGE_KIND_CONFIG, &bytes);
    assert_eq!(chunks.len(), 2);
    for (i, ch) in chunks.iter().enumerate() {
        propose_and_execute(&mut w, &ms, &format!("stage_write config chunk {i} ({} B)", ch.data.len() - 8 - 1 - 2 - 4), std::slice::from_ref(ch), &mut rows);
        if i == 0 {
            let outsider = kp("squads/outsider");
            w.env.fund(&outsider.pubkey(), 1_000_000_000);
            let rep = w.env.send("proposal_approve by a non-member (refused)", &[ms.approve_ix(1, &outsider.pubkey())], &outsider, &[]);
            assert!(rep.log_contains("Error Code: NotAMember."), "{:?}", rep.error);
        }
    }
    let propose = w.ix().propose_config(&ms.vault, airbag_rungs::logic::stage_hash(&bytes));
    propose_and_execute(&mut w, &ms, "propose_config", std::slice::from_ref(&propose), &mut rows);
    // and a vault change in the same window: the $250 tier (queue_params signed by the vault)
    let sq = Squads { multisig: ms.multisig, vault: ms.vault, member: ms.members[0].pubkey() };
    let vp1 = airbag_vault::VaultParams { tier: 1, guardian: new_guardian.pubkey(), ..vp };
    let queue = sq.as_vault(&admin.pubkey(), &w.ix().queue_params(vp1));
    propose_and_execute(&mut w, &ms, "vault queue_params", std::slice::from_ref(&queue), &mut rows);
    let rep = w.env.send("apply_config before the 72 h timelock (refused)", &[w.ix().apply_config()], &c, &[]);
    rep.expect(guard_err(airbag_guard::onchain::GuardCode::TimelockNotElapsed));
    w.env.set_time(w.env.now() + 72 * 3_600 + 1);
    w.env.send("apply_config (anyone, after 72 h)", &[w.ix().apply_config()], &c, &[]).expect_ok();
    w.env.send("vault apply_params (anyone, after 72 h)", &[w.ix().apply_params()], &c, &[]).expect_ok();
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    assert_eq!((cfg.admin, cfg.params.guardian), (ms.vault, new_guardian.pubkey()), "the multisig's change applied");
    let v: airbag_vault::Vault = w.read(&w.k.vault);
    assert_eq!((v.admin, v.params.tier, v.params.guardian), (ms.vault, 1, new_guardian.pubkey()), "the multisig's vault change applied");

    // ---- 4. the new guardian pauses at once; the multisig lifts the pause
    let ng = new_guardian.insecure_clone();
    w.env.send("set_pause by the guardian (one key, no proposal)", &[w.ix().set_pause(&ng.pubkey(), true, true)], &ng, &[]).expect_ok();
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    assert!(cfg.sales_paused && cfg.reanchor_paused);
    let rep = w.env.send("set_pause(false) by the guardian (refused)", &[w.ix().set_pause(&ng.pubkey(), false, false)], &ng, &[]);
    rep.expect(rungs_err(airbag_rungs::errors::RungsError::NotGuardian));
    let unpause = w.ix().set_pause(&ms.vault, false, false);
    propose_and_execute(&mut w, &ms, "set_pause(false) (admin)", std::slice::from_ref(&unpause), &mut rows);
    let cfg: airbag_rungs::Config = w.read(&w.k.config);
    assert!(!cfg.sales_paused && !cfg.reanchor_paused, "the multisig lifted the pause");

    // ---- sizes and CU against docs/CU_TABLE.md §7
    println!("\n{:<44} {:>9} {:>9} {:>11} {:>11} {:>10} {:>11} {:>8}", "proposal", "computed", "sent", "computed+fee", "sent+fee", "create CU", "execute CU", "exec B");
    for r in &rows {
        println!(
            "{:<44} {:>9} {:>9} {:>11} {:>11} {:>10} {:>11} {:>8}",
            r.what, r.computed, r.sent, r.computed_fee, r.sent_fee, r.create_cu, r.execute_cu, r.execute_size
        );
        assert_eq!((r.sent, r.sent_fee), (r.computed, r.computed_fee), "{}: the §7 computed size is the real one", r.what);
        assert!(r.sent_fee <= PACKET_DATA_SIZE && r.execute_size <= PACKET_DATA_SIZE);
    }
    report::write(&w.env, "squads_exec");
}
