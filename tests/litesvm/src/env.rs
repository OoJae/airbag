//! LiteSVM environment: our three SBF programs (target/deploy) next to the
//! mainnet-dumped ELFs of every dependency, the pinned ProgramData headers,
//! clock control, token helpers, legacy and v0 (ALT) transactions, and a
//! per-frame compute-unit trace of every transaction.
//!
//! Loaders copied from the P0 spikes, not rewritten:
//! - `spikes/pm-amm/harness/src/env.rs` (Token, ATA, Metaplex, pm-AMM; USDC at
//!   its mainnet address with a throwaway mint authority; DAO fee ATA);
//! - `spikes/oracles/replay/src/lib.rs` (Pyth receivers, Wormhole receivers,
//!   Chainlink verifier and their config / guardian-set accounts);
//! - `spikes/phoenix/harness/src/lib.rs` (Hawkeye, Phoenix and the one-slot
//!   trader snapshot; loaded only by the attached-cover suite).

use std::path::{Path, PathBuf};

use airbag_guard::ids;
use airbag_guard::program_data::{encode_header, ProgramDataHeader};
use base64::Engine;
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_address::Address;
use solana_address_lookup_table_interface::state::{AddressLookupTable, LookupTableMeta};
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::{v0, AddressLookupTableAccount, Message, VersionedMessage};
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;
use solana_transaction::Transaction;

// ---------------------------------------------------------------------------
// Ids (each cites airbag_guard::ids, which cites the spike that read it)
// ---------------------------------------------------------------------------
pub const fn a(k: ids::Key) -> Address {
    Address::new_from_array(k)
}
pub const PM_AMM: Address = a(ids::PM_AMM_PROGRAM_ID);
pub const TOKEN: Address = a(ids::TOKEN_PROGRAM_ID);
pub const ATA_PROGRAM: Address = a(ids::ASSOCIATED_TOKEN_PROGRAM_ID);
pub const METAPLEX: Address = a(ids::TOKEN_METADATA_PROGRAM_ID);
pub const SYSTEM: Address = a(ids::SYSTEM_PROGRAM_ID);
pub const LOADER_V3: Address = a(ids::BPF_LOADER_UPGRADEABLE_ID);
pub const BPF_LOADER_2: Address = Address::from_str_const("BPFLoader2111111111111111111111111111111111");
pub const COMPUTE_BUDGET: Address = Address::from_str_const("ComputeBudget111111111111111111111111111111");
pub const SYSVAR_INSTRUCTIONS: Address = a(ids::SYSVAR_INSTRUCTIONS_ID);
pub const SYSVAR_RENT: Address = Address::from_str_const("SysvarRent111111111111111111111111111111111");
pub const USDC: Address = a(ids::USDC_MINT_MAINNET);
pub const PROTOCOL_DAO: Address = a(ids::PM_AMM_PROTOCOL_DAO);
pub const REC_CORE: Address = a(ids::PYTH_RECEIVER_CORE);
pub const REC_PRO: Address = a(ids::PYTH_RECEIVER_PRO);
pub const WH_CORE: Address = a(ids::PYTH_WORMHOLE_CORE);
pub const WH_PRO: Address = a(ids::PYTH_WORMHOLE_PRO);
pub const CHAINLINK: Address = a(ids::CHAINLINK_VERIFIER);
pub const HAWKEYE: Address = a(ids::HAWKEYE_PROGRAM_ID);
pub const RUNGS_ID: Address = airbag_rungs::ID;
pub const VAULT_ID: Address = airbag_vault::ID;
pub const CLAIMS_ID: Address = airbag_claims::ID;

/// Base slot: above every pinned deploy slot (Hawkeye 466,314,629 is the
/// highest pin) and close to mainnet at the time of the spikes.
pub const SLOT0: u64 = 471_600_000;

pub fn repo_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").canonicalize().expect("repo root")
}

/// Deterministic throwaway keypair (test-only; never funded on any network).
pub fn kp(label: &str) -> Keypair {
    let mut h = Sha256::new();
    h.update(b"airbag-litesvm/");
    h.update(label.as_bytes());
    Keypair::new_from_array(h.finalize().into())
}

pub fn pda(seeds: &[&[u8]], program: &Address) -> Address {
    Address::find_program_address(seeds, program).0
}

pub fn program_data_of(program: &Address) -> Address {
    pda(&[program.as_ref()], &LOADER_V3)
}

pub fn ata(owner: &Address, mint: &Address) -> Address {
    pda(&[owner.as_ref(), TOKEN.as_ref(), mint.as_ref()], &ATA_PROGRAM)
}

pub fn metadata_pda(mint: &Address) -> Address {
    pda(&[b"metadata", METAPLEX.as_ref(), mint.as_ref()], &METAPLEX)
}

// ---------------------------------------------------------------------------
// SPL Token packing (classic layout: Mint 82 B, Account 165 B)
// ---------------------------------------------------------------------------
pub fn pack_mint(mint_authority: Option<&Address>, supply: u64, decimals: u8) -> Vec<u8> {
    let mut d = vec![0u8; 82];
    if let Some(a) = mint_authority {
        d[0..4].copy_from_slice(&1u32.to_le_bytes());
        d[4..36].copy_from_slice(a.as_ref());
    }
    d[36..44].copy_from_slice(&supply.to_le_bytes());
    d[44] = decimals;
    d[45] = 1;
    d
}

pub fn pack_token_account(mint: &Address, owner: &Address, amount: u64) -> Vec<u8> {
    let mut d = vec![0u8; 165];
    d[0..32].copy_from_slice(mint.as_ref());
    d[32..64].copy_from_slice(owner.as_ref());
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1;
    d
}

// ---------------------------------------------------------------------------
// Compute-unit trace
// ---------------------------------------------------------------------------

/// One program invocation in a transaction's log, top-level (depth 1) or inner.
#[derive(Clone, Debug, serde::Serialize)]
pub struct Frame {
    pub depth: usize,
    pub program: String,
    /// Anchor's "Instruction: <Name>" log line (also printed by SPL Token).
    pub ix: String,
    /// CU consumed by this invocation, inner invocations included.
    pub cu: u64,
    /// `cu` minus the CU of its direct children.
    pub self_cu: u64,
    pub ok: bool,
}

/// Rebuild the invocation tree from runtime logs ("Program X invoke [d]" …
/// "Program X consumed N of M compute units" … "Program X success|failed").
pub fn frames(logs: &[String]) -> Vec<Frame> {
    let mut out: Vec<Frame> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    let mut child_cu: Vec<u64> = Vec::new();
    for l in logs {
        let Some(rest) = l.strip_prefix("Program ") else { continue };
        if let Some(i) = rest.find(" invoke [") {
            let depth: usize = rest[i + 9..rest.len() - 1].parse().unwrap_or(stack.len() + 1);
            out.push(Frame { depth, program: rest[..i].to_string(), ix: String::new(), cu: 0, self_cu: 0, ok: false });
            stack.push(out.len() - 1);
            child_cu.push(0);
            continue;
        }
        if let Some(name) = rest.strip_prefix("log: Instruction: ") {
            if let Some(&top) = stack.last() {
                if out[top].ix.is_empty() {
                    out[top].ix = name.trim().to_string();
                }
            }
            continue;
        }
        if let Some(i) = rest.find(" consumed ") {
            if let Some(&top) = stack.last() {
                let n: u64 = rest[i + 10..].split(' ').next().unwrap_or("0").parse().unwrap_or(0);
                out[top].cu = n;
                out[top].self_cu = n.saturating_sub(*child_cu.last().unwrap());
            }
            continue;
        }
        let success = rest.ends_with(" success");
        if success || rest.contains(" failed") {
            if let Some(top) = stack.pop() {
                out[top].ok = success;
                let used = out[top].cu;
                child_cu.pop();
                if let Some(parent) = child_cu.last_mut() {
                    *parent += used;
                }
            }
        }
    }
    out
}

pub fn program_label(p: &str) -> String {
    let known: &[(&Address, &str)] = &[
        (&RUNGS_ID, "airbag_rungs"),
        (&VAULT_ID, "airbag_vault"),
        (&CLAIMS_ID, "airbag_claims"),
        (&PM_AMM, "pm-AMM"),
        (&TOKEN, "SPL Token"),
        (&ATA_PROGRAM, "ATA"),
        (&METAPLEX, "Metaplex"),
        (&SYSTEM, "System"),
        (&COMPUTE_BUDGET, "ComputeBudget"),
        (&REC_CORE, "Pyth receiver (Core)"),
        (&REC_PRO, "Pyth receiver (Pro-compat)"),
        (&WH_CORE, "Wormhole receiver (Core)"),
        (&WH_PRO, "Wormhole receiver (Pro-compat)"),
        (&CHAINLINK, "Chainlink verifier"),
        (&HAWKEYE, "Hawkeye"),
        (&crate::phoenix::PHOENIX, "Phoenix"),
        (&crate::phoenix::FLIGHT, "Flight"),
        (&crate::phoenix::EMBER, "Ember"),
    ];
    for (k, n) in known {
        if k.to_string() == p {
            return n.to_string();
        }
    }
    p.to_string()
}

/// An expected Anchor error: number and variant name.
#[derive(Clone, Debug)]
pub struct ErrSpec(pub u32, pub String);

pub fn guard_err(c: airbag_guard::onchain::GuardCode) -> ErrSpec {
    ErrSpec(7_000 + c as u32, format!("{c:?}"))
}
pub fn rungs_err(e: airbag_rungs::errors::RungsError) -> ErrSpec {
    ErrSpec(6_000 + e as u32, format!("{e:?}"))
}
pub fn claims_err(e: airbag_claims::errors::ClaimsError) -> ErrSpec {
    ErrSpec(6_000 + e as u32, format!("{e:?}"))
}
pub fn vault_err(e: airbag_vault::errors::VaultError) -> ErrSpec {
    ErrSpec(6_000 + e as u32, format!("{e:?}"))
}

/// Everything measured about one transaction.
#[derive(Clone, Debug, serde::Serialize)]
pub struct TxReport {
    pub label: String,
    pub ok: bool,
    pub error: Option<String>,
    pub custom_code: Option<u32>,
    pub failed_ix: Option<u8>,
    /// Total transaction CU (ComputeBudget instructions included).
    pub tx_cu: u64,
    /// Wire size of the signed transaction, bytes (legacy limit 1,232).
    pub size: usize,
    /// Account keys: static keys in the message, keys loaded from lookup
    /// tables, and the total (the runtime limit is 64 for a transaction).
    pub static_keys: usize,
    pub alt_keys: usize,
    pub signatures: usize,
    pub version: &'static str,
    pub frames: Vec<Frame>,
    #[serde(skip)]
    pub logs: Vec<String>,
}

impl TxReport {
    pub fn total_keys(&self) -> usize {
        self.static_keys + self.alt_keys
    }

    /// CU of the top-level instructions of `program` (in order).
    pub fn top(&self, program: &Address) -> Vec<u64> {
        let p = program.to_string();
        self.frames.iter().filter(|f| f.depth == 1 && f.program == p).map(|f| f.cu).collect()
    }

    pub fn expect_ok(&self) -> &Self {
        assert!(self.ok, "{} failed: {:?} (code {:?}, ix {:?})\n{}", self.label, self.error, self.custom_code, self.failed_ix, self.logs.join("\n"));
        self
    }

    /// Assert the transaction failed with Anchor/custom error `code`.
    pub fn expect_code(&self, code: u32) -> &Self {
        assert!(!self.ok, "{} unexpectedly succeeded\n{}", self.label, self.logs.join("\n"));
        assert_eq!(self.custom_code, Some(code), "{}: {:?}\n{}", self.label, self.error, self.logs.join("\n"));
        self
    }

    /// Assert an Anchor error by number AND name (several enums share numbers:
    /// e.g. 6002 is both `ClaimsError::TooLate` and `VaultError::SalesHalted`).
    pub fn expect(&self, e: ErrSpec) -> &Self {
        self.expect_code(e.0);
        assert!(
            self.log_contains(&format!("Error Code: {}.", e.1)),
            "{}: expected error {} ({}), logs:\n{}",
            self.label,
            e.1,
            e.0,
            self.logs.join("\n")
        );
        self
    }

    pub fn expect_err(&self) -> &Self {
        assert!(!self.ok, "{} unexpectedly succeeded\n{}", self.label, self.logs.join("\n"));
        self
    }

    pub fn log_contains(&self, s: &str) -> bool {
        self.logs.iter().any(|l| l.contains(s))
    }

    pub fn print(&self) {
        println!(
            "[{}] {} | tx CU {} | {} B {} | keys {}+{} | sigs {}",
            self.label,
            if self.ok { "ok" } else { "FAILED" },
            self.tx_cu,
            self.size,
            self.version,
            self.static_keys,
            self.alt_keys,
            self.signatures
        );
        for f in &self.frames {
            println!(
                "    {:indent$}{} {} {} CU (self {})",
                "",
                program_label(&f.program),
                f.ix,
                f.cu,
                f.self_cu,
                indent = 2 * (f.depth - 1)
            );
        }
        if !self.ok {
            println!("    error: {:?} code {:?}", self.error, self.custom_code);
        }
    }
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------
pub struct Env {
    pub svm: LiteSVM,
    pub usdc_mint_authority: Keypair,
    /// Every transaction sent, for the CU table.
    pub reports: Vec<TxReport>,
    /// Label prefix for subsequent transactions (`scope`).
    pub verbose: bool,
}

/// Where our SBF programs are read from: `target/deploy` (the deploy build,
/// docs/SBF_BUILD.md) or a feature build in `tests/litesvm/sbf-features/`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Build {
    Deploy,
    Features,
}

impl Env {
    pub fn new() -> Env {
        Env::with_options(Build::Deploy, true)
    }

    pub fn with_options(build: Build, sigverify: bool) -> Env {
        let mut svm = LiteSVM::new()
            .with_sigverify(sigverify)
            .with_transaction_history(0)
            .with_log_bytes_limit(None);
        let root = repo_dir();
        let read = |p: &str| std::fs::read(root.join(p)).unwrap_or_else(|e| panic!("read {p}: {e}"));

        // spikes/pm-amm/harness/src/env.rs: Tokenkeg and Metaplex and the pm-AMM
        // are BPFLoaderUpgradeable programs on mainnet, ATA is BPFLoader2.
        svm.add_program(TOKEN, &read("spikes/pm-amm/deps/spl_token.so")).expect("token");
        svm.add_program_with_loader(ATA_PROGRAM, &read("spikes/pm-amm/deps/spl_associated_token_account.so"), BPF_LOADER_2)
            .expect("ata");
        svm.add_program(METAPLEX, &read("spikes/pm-amm/deps/mpl_token_metadata.so")).expect("metaplex");
        svm.add_program(PM_AMM, &read("spikes/pm-amm/pm_amm.so")).expect("pm-amm");
        // spikes/oracles/replay/src/lib.rs
        for p in [REC_CORE, REC_PRO, WH_CORE, WH_PRO, CHAINLINK] {
            let f = format!("spikes/oracles/replay/state/programs/{p}.so");
            svm.add_program(p, &read(&f)).unwrap_or_else(|e| panic!("{f}: {e:?}"));
        }
        let accounts = root.join("spikes/oracles/replay/state/accounts");
        for entry in std::fs::read_dir(&accounts).expect("oracle replay state (run spikes/oracles/tools/dump_for_replay.py)") {
            let p = entry.unwrap().path();
            let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap();
            let data = base64::engine::general_purpose::STANDARD.decode(v["data_base64"].as_str().unwrap()).unwrap();
            let key: Address = v["pubkey"].as_str().unwrap().parse().unwrap();
            let owner: Address = v["owner"].as_str().unwrap().parse().unwrap();
            svm.set_account(key, Account { lamports: v["lamports"].as_u64().unwrap(), data, owner, executable: false, rent_epoch: 0 })
                .unwrap();
        }
        // Our programs, at their program ids (docs/SBF_BUILD.md §4).
        // `AIRBAG_SBF_DIR` (repo-relative) replaces `target/deploy` for the deploy build: the
        // SBPF v3 builds of scripts/devnet/build-v3.sh run the same suite (devnet refuses v0
        // deploys since SIMD-0500, docs/SBF_BUILD.md §8).
        let dir = match build {
            Build::Deploy => std::env::var("AIRBAG_SBF_DIR").unwrap_or_else(|_| "target/deploy".to_string()),
            Build::Features => "tests/litesvm/sbf-features".to_string(),
        };
        for (id, name) in [(RUNGS_ID, "airbag_rungs"), (VAULT_ID, "airbag_vault"), (CLAIMS_ID, "airbag_claims")] {
            let f = format!("{dir}/{name}.so");
            let bytes = std::fs::read(root.join(&f)).unwrap_or_else(|e| panic!("{f}: {e} (build: docs/SBF_BUILD.md §2)"));
            svm.add_program(id, &bytes).unwrap_or_else(|e| panic!("{f}: {e:?}"));
        }

        let mut env = Env { svm, usdc_mint_authority: kp("usdc-mint-authority"), reports: Vec::new(), verbose: false };
        // Pinned ProgramData headers: the deploy slots the spikes read from
        // mainnet (airbag_guard::program_data::ProgramPin), so every pin check
        // runs against the real address with the real slot.
        use airbag_guard::program_data::ProgramPin as P;
        for pin in [P::PM_AMM, P::PYTH_RECEIVER_CORE, P::PYTH_RECEIVER_PRO, P::PYTH_WORMHOLE_CORE, P::PYTH_WORMHOLE_PRO, P::CHAINLINK_VERIFIER] {
            env.set_program_data(&a(pin.program), pin.slot, None);
        }
        // Our programs: deployed by `deployer`, which initialize_config and
        // initialize_vault require as the upgrade authority.
        let deployer = kp("deployer").pubkey();
        for p in [RUNGS_ID, VAULT_ID, CLAIMS_ID] {
            env.set_program_data(&p, SLOT0 - 1_000, Some(deployer));
        }

        let mut clock: Clock = env.svm.get_sysvar();
        clock.slot = SLOT0;
        clock.unix_timestamp = 1_795_046_400;
        clock.epoch_start_timestamp = clock.unix_timestamp;
        env.svm.set_sysvar(&clock);

        let mint_auth = env.usdc_mint_authority.pubkey();
        let rent_mint = env.svm.minimum_balance_for_rent_exemption(82);
        env.svm
            .set_account(USDC, Account { lamports: rent_mint, data: pack_mint(Some(&mint_auth), 0, 6), owner: TOKEN, executable: false, rent_epoch: 0 })
            .unwrap();
        // pm-AMM DAO fee account at its real ATA address (HdLPMNJ9…).
        let dao = ata(&PROTOCOL_DAO, &USDC);
        assert_eq!(dao, a(ids::PM_AMM_DAO_USDC_ATA_MAINNET));
        env.put_token_account(&dao, &USDC, &PROTOCOL_DAO, 0);
        env
    }

    /// Load Hawkeye + Phoenix and the one-slot trader snapshot
    /// (spikes/phoenix/harness/fixtures, sha256-checked by that harness).
    pub fn load_phoenix(&mut self) -> serde_json::Value {
        let dir = repo_dir().join("spikes/phoenix/harness/fixtures");
        let m: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("manifest.json")).unwrap()).unwrap();
        for (name, p) in m["programs"].as_object().unwrap() {
            let id: Address = p["program_id"].as_str().unwrap().parse().unwrap();
            let bytes = std::fs::read(dir.join(p["file"].as_str().unwrap())).unwrap();
            let sha = hex::encode(Sha256::digest(&bytes));
            assert_eq!(sha, p["sha256"].as_str().unwrap(), "{name} ELF hash");
            self.svm.add_program(id, &bytes).unwrap();
            self.set_program_data(&id, p["last_deploy_slot"].as_u64().unwrap(), None);
        }
        for (name, acc) in m["accounts"].as_object().unwrap() {
            let bytes = std::fs::read(dir.join(acc["file"].as_str().unwrap())).unwrap();
            assert_eq!(hex::encode(Sha256::digest(&bytes)), acc["sha256"].as_str().unwrap(), "{name}");
            let key: Address = acc["pubkey"].as_str().unwrap().parse().unwrap();
            let owner: Address = acc["owner"].as_str().unwrap().parse().unwrap();
            self.svm
                .set_account(key, Account { lamports: acc["lamports"].as_u64().unwrap(), data: bytes, owner, executable: false, rent_epoch: 0 })
                .unwrap();
        }
        m
    }

    /// An independent copy of the whole VM state (counterfactual runs).
    pub fn fork(&self) -> Env {
        Env { svm: self.svm.clone(), usdc_mint_authority: self.usdc_mint_authority.insecure_clone(), reports: Vec::new(), verbose: self.verbose }
    }

    /// Legacy transaction with an explicit recent blockhash (durable-nonce
    /// transactions use the nonce value), no ComputeBudget prefix.
    pub fn send_with_blockhash(
        &mut self,
        label: &str,
        ixs: &[Instruction],
        payer: &Keypair,
        extra: &[&Keypair],
        blockhash: solana_hash::Hash,
    ) -> TxReport {
        // a new latest blockhash, so the stored nonce is advanceable
        self.svm.expire_blockhash();
        let msg = Message::new(ixs, Some(&payer.pubkey()));
        let static_keys = msg.account_keys.len();
        let mut tx = Transaction::new_unsigned(msg);
        let mut signers: Vec<&Keypair> = vec![payer];
        for k in extra {
            if !signers.iter().any(|s| s.pubkey() == k.pubkey()) {
                signers.push(k);
            }
        }
        tx.partial_sign(&signers, blockhash);
        let size = 1 + 64 * tx.signatures.len() + tx.message.serialize().len();
        let sigs = tx.signatures.len();
        let r = self.svm.send_transaction(tx);
        self.record(label, r, size, static_keys, 0, sigs, "legacy")
    }

    /// Rewrite a ProgramData header (deploy slot, upgrade authority), keeping the ELF.
    pub fn set_program_data(&mut self, program: &Address, slot: u64, authority: Option<Address>) {
        let pd = program_data_of(program);
        let mut acc = self.svm.get_account(&pd).unwrap_or_else(|| panic!("no ProgramData for {program}"));
        let h = encode_header(&ProgramDataHeader { slot, upgrade_authority: authority.map(|k| k.to_bytes()) });
        acc.data[..h.len()].copy_from_slice(&h);
        self.svm.set_account(pd, acc).unwrap();
    }

    pub fn program_data_slot(&self, program: &Address) -> u64 {
        let d = self.svm.get_account(&program_data_of(program)).unwrap().data;
        u64::from_le_bytes(d[4..12].try_into().unwrap())
    }

    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    pub fn slot(&self) -> u64 {
        self.svm.get_sysvar::<Clock>().slot
    }

    /// Move the clock to `ts` (slots advance 2.5 per second, never backwards).
    pub fn set_time(&mut self, ts: i64) {
        let mut clock: Clock = self.svm.get_sysvar();
        let dt = (ts - clock.unix_timestamp).max(1) as u64;
        clock.slot += dt * 5 / 2 + 1;
        clock.unix_timestamp = ts;
        self.svm.set_sysvar(&clock);
        self.svm.expire_blockhash();
    }

    pub fn fund(&mut self, who: &Address, lamports: u64) {
        let mut acc = self
            .svm
            .get_account(who)
            .unwrap_or(Account { lamports: 0, data: vec![], owner: SYSTEM, executable: false, rent_epoch: 0 });
        acc.lamports += lamports;
        self.svm.set_account(*who, acc).unwrap();
    }

    /// Write a token account directly and keep the mint supply consistent
    /// (test setup only: wallets start with USDC, as on mainnet).
    pub fn put_token_account(&mut self, addr: &Address, mint: &Address, owner: &Address, amount: u64) {
        let rent = self.svm.minimum_balance_for_rent_exemption(165);
        let prev = self.token_balance(addr);
        self.svm
            .set_account(*addr, Account { lamports: rent, data: pack_token_account(mint, owner, amount), owner: TOKEN, executable: false, rent_epoch: 0 })
            .unwrap();
        let mut m = self.svm.get_account(mint).unwrap();
        let supply = u64::from_le_bytes(m.data[36..44].try_into().unwrap()) + amount - prev;
        m.data[36..44].copy_from_slice(&supply.to_le_bytes());
        self.svm.set_account(*mint, m).unwrap();
    }

    /// Give `owner` an ATA for USDC with `amount` more base units.
    pub fn give_usdc(&mut self, owner: &Address, amount: u64) -> Address {
        let k = ata(owner, &USDC);
        let prev = self.token_balance(&k);
        self.put_token_account(&k, &USDC, owner, prev + amount);
        k
    }

    pub fn token_balance(&self, addr: &Address) -> u64 {
        self.svm
            .get_account(addr)
            .filter(|a| a.owner == TOKEN && a.data.len() >= 72)
            .map(|a| u64::from_le_bytes(a.data[64..72].try_into().unwrap()))
            .unwrap_or(0)
    }

    pub fn mint_supply(&self, mint: &Address) -> u64 {
        self.svm.get_account(mint).filter(|a| a.data.len() >= 82).map(|a| u64::from_le_bytes(a.data[36..44].try_into().unwrap())).unwrap_or(0)
    }

    pub fn exists(&self, addr: &Address) -> bool {
        self.svm.get_account(addr).is_some_and(|a| a.lamports > 0)
    }

    pub fn data(&self, addr: &Address) -> Vec<u8> {
        self.svm.get_account(addr).map(|a| a.data).unwrap_or_default()
    }

    pub fn lamports(&self, addr: &Address) -> u64 {
        self.svm.get_balance(addr).unwrap_or(0)
    }

    /// An address lookup table holding `addresses`, active from the current slot.
    pub fn create_alt(&mut self, label: &str, addresses: &[Address]) -> AddressLookupTableAccount {
        let key = kp(&format!("alt/{label}")).pubkey();
        let table = AddressLookupTable {
            meta: LookupTableMeta {
                deactivation_slot: u64::MAX,
                last_extended_slot: self.slot().saturating_sub(10),
                last_extended_slot_start_index: 0,
                authority: Some(kp("alt-authority").pubkey()),
                _padding: 0,
            },
            addresses: std::borrow::Cow::Owned(addresses.to_vec()),
        };
        let data = table.serialize_for_tests().expect("ALT serializes");
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm
            .set_account(
                key,
                Account { lamports, data, owner: solana_address_lookup_table_interface::program::ID, executable: false, rent_epoch: 0 },
            )
            .unwrap();
        AddressLookupTableAccount { key, addresses: addresses.to_vec() }
    }

    fn with_budget(ixs: &[Instruction], cu_limit: u32) -> Vec<Instruction> {
        let mut all = vec![set_compute_unit_limit_ix(cu_limit)];
        all.extend_from_slice(ixs);
        all
    }

    /// Legacy transaction, prefixed with SetComputeUnitLimit(1.4M).
    pub fn send(&mut self, label: &str, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> TxReport {
        self.send_raw(label, &Self::with_budget(ixs, 1_400_000), payer, extra)
    }

    /// Legacy transaction exactly as given (no ComputeBudget prefix).
    pub fn send_raw(&mut self, label: &str, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> TxReport {
        self.svm.expire_blockhash();
        let msg = Message::new(ixs, Some(&payer.pubkey()));
        let static_keys = msg.account_keys.len();
        let mut tx = Transaction::new_unsigned(msg);
        let mut signers: Vec<&Keypair> = vec![payer];
        for k in extra {
            if !signers.iter().any(|s| s.pubkey() == k.pubkey()) {
                signers.push(k);
            }
        }
        tx.partial_sign(&signers, self.svm.latest_blockhash());
        let size = 1 + 64 * tx.signatures.len() + tx.message.serialize().len();
        let sigs = tx.signatures.len();
        let r = self.svm.send_transaction(tx);
        self.record(label, r, size, static_keys, 0, sigs, "legacy")
    }

    /// v0 transaction resolving keys through `alts`, prefixed with
    /// SetComputeUnitLimit(1.4M).
    pub fn send_v0(&mut self, label: &str, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair], alts: &[AddressLookupTableAccount]) -> TxReport {
        self.svm.expire_blockhash();
        let all = Self::with_budget(ixs, 1_400_000);
        let msg = v0::Message::try_compile(&payer.pubkey(), &all, alts, self.svm.latest_blockhash()).expect("v0 compile");
        let static_keys = msg.account_keys.len();
        let alt_keys: usize = msg.address_table_lookups.iter().map(|l| l.writable_indexes.len() + l.readonly_indexes.len()).sum();
        let vmsg = VersionedMessage::V0(msg);
        let mut signers: Vec<&Keypair> = vec![payer];
        for k in extra {
            if !signers.iter().any(|s| s.pubkey() == k.pubkey()) {
                signers.push(k);
            }
        }
        let size_msg = vmsg.serialize().len();
        let tx = VersionedTransaction::try_new(vmsg, &signers).expect("sign v0");
        let sigs = tx.signatures.len();
        let size = 1 + 64 * sigs + size_msg;
        let r = self.svm.send_transaction(tx);
        self.record(label, r, size, static_keys, alt_keys, sigs, "v0")
    }

    /// v0 transaction with placeholder signatures (only for a VM built with
    /// `sigverify = false`): lets a test act as a real mainnet wallet whose key
    /// it does not have (the Phoenix trader of the Hawkeye snapshot).
    pub fn send_v0_as(&mut self, label: &str, ixs: &[Instruction], payer: &Address, alts: &[AddressLookupTableAccount]) -> TxReport {
        self.svm.expire_blockhash();
        let all = Self::with_budget(ixs, 1_400_000);
        let msg = v0::Message::try_compile(payer, &all, alts, self.svm.latest_blockhash()).expect("v0 compile");
        let static_keys = msg.account_keys.len();
        let alt_keys: usize = msg.address_table_lookups.iter().map(|l| l.writable_indexes.len() + l.readonly_indexes.len()).sum();
        let n = msg.header.num_required_signatures as usize;
        let vmsg = VersionedMessage::V0(msg);
        let size = 1 + 64 * n + vmsg.serialize().len();
        let tx = VersionedTransaction { signatures: vec![Default::default(); n], message: vmsg };
        let r = self.svm.send_transaction(tx);
        self.record(label, r, size, static_keys, alt_keys, n, "v0")
    }

    #[allow(clippy::too_many_arguments)]
    fn record(
        &mut self,
        label: &str,
        r: Result<TransactionMetadata, FailedTransactionMetadata>,
        size: usize,
        static_keys: usize,
        alt_keys: usize,
        signatures: usize,
        version: &'static str,
    ) -> TxReport {
        use solana_instruction_error::InstructionError;
        use solana_transaction_error::TransactionError;
        let rep = match r {
            Ok(m) => TxReport {
                label: label.to_string(),
                ok: true,
                error: None,
                custom_code: None,
                failed_ix: None,
                tx_cu: m.compute_units_consumed,
                size,
                static_keys,
                alt_keys,
                signatures,
                version,
                frames: frames(&m.logs),
                logs: m.logs,
            },
            Err(f) => {
                let (custom_code, failed_ix) = match &f.err {
                    TransactionError::InstructionError(i, InstructionError::Custom(c)) => (Some(*c), Some(*i)),
                    TransactionError::InstructionError(i, _) => (None, Some(*i)),
                    _ => (None, None),
                };
                TxReport {
                    label: label.to_string(),
                    ok: false,
                    error: Some(format!("{:?}", f.err)),
                    custom_code,
                    failed_ix,
                    tx_cu: f.meta.compute_units_consumed,
                    size,
                    static_keys,
                    alt_keys,
                    signatures,
                    version,
                    frames: frames(&f.meta.logs),
                    logs: f.meta.logs,
                }
            }
        };
        if self.verbose {
            rep.print();
        }
        self.reports.push(rep.clone());
        check_packet_size(&rep);
        rep
    }
}

/// `PACKET_DATA_SIZE`: the most a validator accepts for one serialized
/// transaction. LiteSVM does not enforce it, so without this check a suite can
/// pass on transactions no cluster would ever accept (docs/REVIEW-p1.md V3).
pub const PACKET_DATA_SIZE: usize = 1_232;

/// Transactions the suites send although they exceed [`PACKET_DATA_SIZE`],
/// each with its reason. Anything else over the limit fails the test.
pub const KNOWN_OVERSIZE: &[(&str, &str)] = &[
    // P1-H1 is fixed: `ConfigParams` and `TablesParams` are staged in chunks
    // (`stage_write`), so no admin transaction is listed here any more.
    // deliberate measurements of the legacy encoding (docs/CU_TABLE.md §4)
    ("(64-byte name + priority fee, legacy)", "size measurement: needs v0 + ALT"),
    ("(B, legacy transaction, pending accrual)", "size measurement: buy_claim needs v0 + ALT"),
];

fn check_packet_size(rep: &TxReport) {
    if rep.size <= PACKET_DATA_SIZE {
        return;
    }
    let known = KNOWN_OVERSIZE.iter().any(|(pat, _)| rep.label.starts_with(pat) || rep.label.contains(pat));
    assert!(
        known,
        "{}: {}-byte {} transaction exceeds the {}-byte packet limit, which LiteSVM does not enforce; \
         send it as v0 + ALT or list it in KNOWN_OVERSIZE with a reason (docs/REVIEW-p1.md V3)",
        rep.label, rep.size, rep.version, PACKET_DATA_SIZE
    );
}

impl Default for Env {
    fn default() -> Self {
        Env::new()
    }
}

/// ComputeBudgetInstruction::SetComputeUnitLimit (tag 2, u32 LE).
pub fn set_compute_unit_limit_ix(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction { program_id: COMPUTE_BUDGET, accounts: vec![], data }
}

/// ATA CreateIdempotent through the real (mainnet-dumped) ATA program.
pub fn create_ata_idempotent_ix(payer: &Address, owner: &Address, mint: &Address) -> Instruction {
    Instruction {
        program_id: ATA_PROGRAM,
        accounts: vec![
            AccountMeta::new(*payer, true),
            AccountMeta::new(ata(owner, mint), false),
            AccountMeta::new_readonly(*owner, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(TOKEN, false),
        ],
        data: vec![1],
    }
}

/// SPL Token Transfer (instruction 3).
pub fn token_transfer_ix(from: &Address, to: &Address, authority: &Address, amount: u64) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: TOKEN,
        accounts: vec![AccountMeta::new(*from, false), AccountMeta::new(*to, false), AccountMeta::new_readonly(*authority, true)],
        data,
    }
}
