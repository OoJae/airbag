//! LiteSVM environment: loads the mainnet-dumped ELFs, creates mints / token
//! accounts, sends transactions and extracts per-program compute units.

use std::path::{Path, PathBuf};

use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

// ---------------------------------------------------------------------------
// Program / account ids (each verified against mainnet via getAccountInfo, see INTERFACE.md)
// ---------------------------------------------------------------------------
pub const PM_AMM_ID: Address = Address::from_str_const("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
pub const TOKEN_PROGRAM_ID: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const ATA_PROGRAM_ID: Address = Address::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const METAPLEX_ID: Address = Address::from_str_const("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
pub const SYSTEM_PROGRAM_ID: Address = Address::from_str_const("11111111111111111111111111111111");
pub const COMPUTE_BUDGET_ID: Address = Address::from_str_const("ComputeBudget111111111111111111111111111111");
pub const RENT_SYSVAR_ID: Address = Address::from_str_const("SysvarRent111111111111111111111111111111111");
pub const BPF_LOADER_2_ID: Address = Address::from_str_const("BPFLoader2111111111111111111111111111111111");
/// Mainnet USDC mint (Circle). The program does NOT hardcode it (any SPL mint works);
/// we recreate it at the real address with a throwaway test mint authority.
pub const USDC_MINT: Address = Address::from_str_const("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
/// `PROTOCOL_DAO` compiled into swap.rs.
pub const PROTOCOL_DAO: Address = Address::from_str_const("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");

/// 2026-11-19T00:00:00Z — deterministic base clock for every run.
pub const T0: i64 = 1_795_046_400;
/// Base slot (close to mainnet at the time of the spike; value is arbitrary).
pub const SLOT0: u64 = 471_500_000;

pub fn spike_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

/// Deterministic throwaway keypair (test-only; never funded on any real network).
pub fn test_keypair(label: &str) -> Keypair {
    let mut h = Sha256::new();
    h.update(b"airbag-pm-amm-spike/");
    h.update(label.as_bytes());
    let seed: [u8; 32] = h.finalize().into();
    Keypair::new_from_array(seed)
}

pub fn anchor_discriminator(namespace: &str, name: &str) -> [u8; 8] {
    let mut h = Sha256::new();
    h.update(format!("{namespace}:{name}").as_bytes());
    let d = h.finalize();
    d[..8].try_into().unwrap()
}

pub fn ata(owner: &Address, mint: &Address) -> Address {
    Address::find_program_address(&[owner.as_ref(), TOKEN_PROGRAM_ID.as_ref(), mint.as_ref()], &ATA_PROGRAM_ID).0
}

pub fn metadata_pda(mint: &Address) -> Address {
    Address::find_program_address(&[b"metadata", METAPLEX_ID.as_ref(), mint.as_ref()], &METAPLEX_ID).0
}

// ---------------------------------------------------------------------------
// SPL Token state packing (classic Token program layout: Mint 82 B, Account 165 B)
// ---------------------------------------------------------------------------
pub fn pack_mint(mint_authority: Option<&Address>, supply: u64, decimals: u8) -> Vec<u8> {
    let mut d = vec![0u8; 82];
    if let Some(a) = mint_authority {
        d[0..4].copy_from_slice(&1u32.to_le_bytes());
        d[4..36].copy_from_slice(a.as_ref());
    }
    d[36..44].copy_from_slice(&supply.to_le_bytes());
    d[44] = decimals;
    d[45] = 1; // is_initialized
    d
}

pub fn pack_token_account(mint: &Address, owner: &Address, amount: u64) -> Vec<u8> {
    let mut d = vec![0u8; 165];
    d[0..32].copy_from_slice(mint.as_ref());
    d[32..64].copy_from_slice(owner.as_ref());
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1; // AccountState::Initialized
    d
}

#[derive(Clone, Copy, Debug)]
pub struct TokenAccountView {
    pub mint: Address,
    pub owner: Address,
    pub amount: u64,
}

pub fn read_token_account(data: &[u8]) -> TokenAccountView {
    TokenAccountView {
        mint: Address::new_from_array(data[0..32].try_into().unwrap()),
        owner: Address::new_from_array(data[32..64].try_into().unwrap()),
        amount: u64::from_le_bytes(data[64..72].try_into().unwrap()),
    }
}

pub fn read_mint_supply(data: &[u8]) -> u64 {
    u64::from_le_bytes(data[36..44].try_into().unwrap())
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------
pub struct Env {
    pub svm: LiteSVM,
    pub usdc_mint_authority: Keypair,
    pub dao_usdc: Address,
}

#[derive(Clone, Debug)]
pub struct TxOutcome {
    pub ok: bool,
    /// Total transaction compute units (includes ComputeBudget ixs).
    pub tx_cu: u64,
    /// CU consumed by each top-level instruction of `program`, from the
    /// "Program <id> consumed N of M compute units" logs at invoke depth 1.
    pub program_cu: Vec<u64>,
    pub logs: Vec<String>,
    pub error: Option<String>,
    /// Anchor/custom error code when the failure is `InstructionError(_, Custom(n))`.
    pub custom_code: Option<u32>,
    pub failed_ix_index: Option<u8>,
    pub fee_lamports: u64,
}

pub fn depth1_cu(logs: &[String], program: &Address) -> Vec<u64> {
    // Track invoke depth; record "consumed" lines of `program` that close a depth-1 invoke.
    let prog = program.to_string();
    let mut stack: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for l in logs {
        if let Some(rest) = l.strip_prefix("Program ") {
            if let Some((id, tail)) = rest.split_once(' ') {
                if tail.starts_with("invoke [") {
                    stack.push(id.to_string());
                } else if tail.starts_with("consumed ") {
                    if stack.len() == 1 && id == prog {
                        let n: u64 = tail
                            .trim_start_matches("consumed ")
                            .split(' ')
                            .next()
                            .unwrap()
                            .parse()
                            .unwrap();
                        out.push(n);
                    }
                } else if tail == "success" || tail.starts_with("failed") {
                    stack.pop();
                }
            }
        }
    }
    out
}

fn outcome_ok(meta: TransactionMetadata, program: &Address) -> TxOutcome {
    TxOutcome {
        ok: true,
        tx_cu: meta.compute_units_consumed,
        program_cu: depth1_cu(&meta.logs, program),
        logs: meta.logs,
        error: None,
        custom_code: None,
        failed_ix_index: None,
        fee_lamports: meta.fee,
    }
}

fn outcome_err(f: FailedTransactionMetadata, program: &Address) -> TxOutcome {
    use solana_instruction_error::InstructionError;
    use solana_transaction_error::TransactionError;
    let (custom_code, idx) = match &f.err {
        TransactionError::InstructionError(i, InstructionError::Custom(c)) => (Some(*c), Some(*i)),
        TransactionError::InstructionError(i, _) => (None, Some(*i)),
        _ => (None, None),
    };
    TxOutcome {
        ok: false,
        tx_cu: f.meta.compute_units_consumed,
        program_cu: depth1_cu(&f.meta.logs, program),
        logs: f.meta.logs,
        error: Some(format!("{:?}", f.err)),
        custom_code,
        failed_ix_index: idx,
        fee_lamports: f.meta.fee,
    }
}

impl Env {
    /// LiteSVM with litesvm's mainnet feature set (sourced 2026-09-27), then the
    /// Token, ATA and Metaplex programs replaced by the ELFs dumped from mainnet
    /// and the pm-AMM ELF loaded at its real id.
    pub fn new() -> Env {
        Env::new_with_sigverify(true)
    }

    pub fn new_with_sigverify(sigverify: bool) -> Env {
        let mut svm = LiteSVM::new().with_sigverify(sigverify).with_transaction_history(0);
        let dir = spike_dir();
        let read = |p: &str| std::fs::read(dir.join(p)).unwrap_or_else(|e| panic!("read {p}: {e}"));
        // Mainnet owners: Tokenkeg = BPFLoaderUpgradeable (p-token since slot 419,472,000),
        // ATA = BPFLoader2, Metaplex = BPFLoaderUpgradeable, pm-AMM = BPFLoaderUpgradeable.
        svm.add_program(TOKEN_PROGRAM_ID, &read("deps/spl_token.so")).expect("load token");
        svm.add_program_with_loader(ATA_PROGRAM_ID, &read("deps/spl_associated_token_account.so"), BPF_LOADER_2_ID)
            .expect("load ata");
        svm.add_program(METAPLEX_ID, &read("deps/mpl_token_metadata.so")).expect("load metaplex");
        svm.add_program(PM_AMM_ID, &read("pm_amm.so")).expect("load pm_amm");

        let mut clock: Clock = svm.get_sysvar();
        clock.slot = SLOT0;
        clock.unix_timestamp = T0;
        clock.epoch_start_timestamp = T0;
        svm.set_sysvar(&clock);

        let usdc_mint_authority = test_keypair("usdc-mint-authority");
        let rent_mint = svm.minimum_balance_for_rent_exemption(82);
        svm.set_account(
            USDC_MINT,
            Account {
                lamports: rent_mint,
                data: pack_mint(Some(&usdc_mint_authority.pubkey()), 0, 6),
                owner: TOKEN_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
        let mut env = Env { svm, usdc_mint_authority, dao_usdc: ata(&PROTOCOL_DAO, &USDC_MINT) };
        // DAO fee account at its real ATA address (HdLPMNJ9..., verified on mainnet).
        let dao = env.dao_usdc;
        env.put_token_account(&dao, &USDC_MINT, &PROTOCOL_DAO, 0);
        env
    }

    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    pub fn set_time(&mut self, unix_ts: i64) {
        let mut clock: Clock = self.svm.get_sysvar();
        let dt = unix_ts - clock.unix_timestamp;
        // ~400 ms slots are irrelevant here; keep slots strictly increasing.
        clock.slot += (dt.max(1) as u64).saturating_mul(2);
        clock.unix_timestamp = unix_ts;
        self.svm.set_sysvar(&clock);
        self.svm.expire_blockhash();
    }

    pub fn fund(&mut self, who: &Address, lamports: u64) {
        let mut acc = self.svm.get_account(who).unwrap_or(Account {
            lamports: 0,
            data: vec![],
            owner: SYSTEM_PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
        });
        acc.lamports += lamports;
        self.svm.set_account(*who, acc).unwrap();
    }

    /// Write a token account directly and keep the mint supply consistent.
    pub fn put_token_account(&mut self, addr: &Address, mint: &Address, owner: &Address, amount: u64) {
        let rent = self.svm.minimum_balance_for_rent_exemption(165);
        let prev = self.svm.get_account(addr).map(|a| read_token_account(&a.data).amount).unwrap_or(0);
        self.svm
            .set_account(
                *addr,
                Account { lamports: rent, data: pack_token_account(mint, owner, amount), owner: TOKEN_PROGRAM_ID, executable: false, rent_epoch: 0 },
            )
            .unwrap();
        let mut m = self.svm.get_account(mint).unwrap();
        let supply = read_mint_supply(&m.data) + amount - prev;
        m.data[36..44].copy_from_slice(&supply.to_le_bytes());
        self.svm.set_account(*mint, m).unwrap();
    }

    /// Give `owner` an ATA for USDC with `amount` base units (6 dp).
    pub fn give_usdc(&mut self, owner: &Address, amount: u64) -> Address {
        let a = ata(owner, &USDC_MINT);
        let prev = self.token_balance(&a);
        self.put_token_account(&a, &USDC_MINT, owner, prev + amount);
        a
    }

    pub fn token_balance(&self, addr: &Address) -> u64 {
        self.svm.get_account(addr).filter(|a| a.data.len() >= 72).map(|a| read_token_account(&a.data).amount).unwrap_or(0)
    }

    pub fn account_exists(&self, addr: &Address) -> bool {
        self.svm.get_account(addr).map(|a| a.lamports > 0).unwrap_or(false)
    }

    pub fn mint_supply(&self, mint: &Address) -> u64 {
        self.svm.get_account(mint).filter(|a| a.data.len() >= 82).map(|a| read_mint_supply(&a.data)).unwrap_or(0)
    }

    pub fn lamports(&self, addr: &Address) -> u64 {
        self.svm.get_balance(addr).unwrap_or(0)
    }

    fn build_tx(&self, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair], cu_limit: u32) -> Transaction {
        let mut all = vec![set_compute_unit_limit_ix(cu_limit)];
        all.extend_from_slice(ixs);
        let msg = Message::new(&all, Some(&payer.pubkey()));
        let mut tx = Transaction::new_unsigned(msg);
        let mut signers: Vec<&Keypair> = vec![payer];
        for k in extra {
            if k.pubkey() != payer.pubkey() {
                signers.push(k);
            }
        }
        tx.partial_sign(&signers, self.svm.latest_blockhash());
        tx
    }

    /// Send `ixs` (prefixed with SetComputeUnitLimit(1.4M)) and commit on success.
    pub fn send(&mut self, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> TxOutcome {
        self.svm.expire_blockhash();
        let tx = self.build_tx(ixs, payer, extra, 1_400_000);
        match self.svm.send_transaction(tx) {
            Ok(m) => outcome_ok(m, &PM_AMM_ID),
            Err(f) => outcome_err(f, &PM_AMM_ID),
        }
    }

    /// Simulate without committing; returns the outcome and the post-state of the
    /// accounts the transaction touched.
    pub fn simulate(&self, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> (TxOutcome, Vec<(Address, Account)>) {
        let tx = self.build_tx(ixs, payer, extra, 1_400_000);
        match self.svm.simulate_transaction(tx) {
            Ok(info) => {
                let post = info.post_accounts.into_iter().map(|(a, s)| (a, Account::from(s))).collect();
                (outcome_ok(info.meta, &PM_AMM_ID), post)
            }
            Err(f) => (outcome_err(f, &PM_AMM_ID), vec![]),
        }
    }
}

/// ComputeBudgetInstruction::SetComputeUnitLimit (tag 2, u32 LE).
pub fn set_compute_unit_limit_ix(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction { program_id: COMPUTE_BUDGET_ID, accounts: vec![], data }
}

/// Instruction that creates an ATA through the real (mainnet-dumped) ATA program.
pub fn create_ata_idempotent_ix(payer: &Address, owner: &Address, mint: &Address) -> Instruction {
    Instruction {
        program_id: ATA_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*payer, true),
            AccountMeta::new(ata(owner, mint), false),
            AccountMeta::new_readonly(*owner, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
        ],
        data: vec![1], // CreateIdempotent
    }
}

/// SPL Token Transfer (instruction 3).
pub fn token_transfer_ix(from: &Address, to: &Address, authority: &Address, amount: u64) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![AccountMeta::new(*from, false), AccountMeta::new(*to, false), AccountMeta::new_readonly(*authority, true)],
        data,
    }
}
