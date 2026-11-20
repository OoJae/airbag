//! Host-side LiteSVM harness for Phoenix's Hawkeye view program.
//!
//! It loads the mainnet Hawkeye and Phoenix Eternal ELF bytes plus a one-slot
//! snapshot of the Phoenix accounts that a view reads (see
//! `scripts/dump_fixtures.py`), runs a Hawkeye view as a top-level
//! instruction, and returns the raw return data, the return-data program id
//! and the compute units. No network access happens here.
//!
//! Interface facts used below, with sources:
//! - Hawkeye program id `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj`:
//!   rise-public `rust/ix/src/hawkeye.rs` @ f67e8b45 (crates.io phoenix-rise-ix 0.10.2).
//! - Account order `[phoenix_program, global_config, global_trader_index..,
//!   active_trader_buffer.., perp_asset_map, trader]` (BBO: `.., perp_asset_map,
//!   orderbook, spline_collection`): same file, `push_hawkeye_base_accounts`.
//! - Return structs `ViewMarginReturn` etc.: same file. The harness decodes with
//!   the SDK and, independently, with [`onchain::parse_view_margin`].

pub mod onchain;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use litesvm::LiteSVM;
use phoenix_rise_ix::constants::PROD_PHOENIX_PROGRAM_ID;
use phoenix_rise_ix::hawkeye::{HawkeyeBboViewAccounts, HawkeyeTraderViewAccounts};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_clock::Clock;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;
use solana_transaction::Transaction;

pub use phoenix_rise_ix::HAWKEYE_PROGRAM_ID;
pub const PHOENIX_PROGRAM_ID: Pubkey = PROD_PHOENIX_PROGRAM_ID;
const COMPUTE_BUDGET_PROGRAM_ID: Pubkey =
    solana_pubkey::pubkey!("ComputeBudget111111111111111111111111111111");

#[derive(Debug, Clone, Deserialize)]
pub struct Manifest {
    pub snapshot: SnapshotInfo,
    pub programs: BTreeMap<String, ProgramEntry>,
    pub accounts: BTreeMap<String, AccountEntry>,
    pub trader: TraderInfo,
    pub market: MarketInfo,
    pub api_cross_check: serde_json::Value,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SnapshotInfo {
    pub slot: u64,
    pub block_time: i64,
    pub epoch: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProgramEntry {
    pub program_id: String,
    pub programdata: String,
    pub last_deploy_slot: u64,
    pub upgrade_authority: Option<String>,
    pub elf_len: usize,
    pub sha256: String,
    pub file: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AccountEntry {
    pub pubkey: String,
    pub owner: String,
    pub lamports: u64,
    pub executable: bool,
    pub rent_epoch: u64,
    pub data_len: usize,
    pub sha256: String,
    pub file: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TraderInfo {
    pub trader_account: String,
    pub authority: Option<String>,
    pub trader_pda_index: Option<u8>,
    pub trader_subaccount_index: Option<u8>,
    pub symbol: String,
    pub asset_id: u32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MarketInfo {
    pub symbol: String,
    pub asset_id: u32,
    pub tick_size: u64,
    pub base_lots_decimals: i32,
    pub quote_lot_decimals: i32,
    pub risk_factors: serde_json::Value,
}

/// A verified on-disk snapshot: manifest plus every file it lists, with
/// sha256 checked against the manifest.
pub struct Snapshot {
    pub dir: PathBuf,
    pub manifest: Manifest,
    program_bytes: BTreeMap<String, Vec<u8>>,
    account_bytes: BTreeMap<String, Vec<u8>>,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn pk(s: &str) -> Pubkey {
    s.parse().unwrap_or_else(|e| panic!("bad pubkey {s}: {e:?}"))
}

impl Snapshot {
    /// `$PHX_FIXTURES` or `<crate>/fixtures`.
    pub fn default_dir() -> PathBuf {
        std::env::var_os("PHX_FIXTURES")
            .map(PathBuf::from)
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures"))
    }

    pub fn load() -> Result<Self, String> {
        Self::load_from(&Self::default_dir())
    }

    pub fn load_from(dir: &Path) -> Result<Self, String> {
        let manifest_path = dir.join("manifest.json");
        let raw = std::fs::read(&manifest_path).map_err(|e| {
            format!(
                "cannot read {}: {e}. Dump fixtures first: python3 scripts/dump_fixtures.py",
                manifest_path.display()
            )
        })?;
        let manifest: Manifest =
            serde_json::from_slice(&raw).map_err(|e| format!("bad manifest: {e}"))?;
        let read_checked = |file: &str, sha: &str| -> Result<Vec<u8>, String> {
            let path = dir.join(file);
            let bytes = std::fs::read(&path).map_err(|e| {
                format!(
                    "cannot read {}: {e}. Re-dump: python3 scripts/dump_fixtures.py",
                    path.display()
                )
            })?;
            let got = sha256_hex(&bytes);
            if got != sha {
                return Err(format!("sha256 mismatch for {file}: manifest {sha}, file {got}"));
            }
            Ok(bytes)
        };
        let mut program_bytes = BTreeMap::new();
        for (name, p) in &manifest.programs {
            program_bytes.insert(name.clone(), read_checked(&p.file, &p.sha256)?);
        }
        let mut account_bytes = BTreeMap::new();
        for (name, a) in &manifest.accounts {
            account_bytes.insert(name.clone(), read_checked(&a.file, &a.sha256)?);
        }
        Ok(Self {
            dir: dir.to_path_buf(),
            manifest,
            program_bytes,
            account_bytes,
        })
    }

    pub fn account_pubkey(&self, name: &str) -> Pubkey {
        pk(&self.manifest.accounts[name].pubkey)
    }

    pub fn account_data(&self, name: &str) -> &[u8] {
        &self.account_bytes[name]
    }

    fn indexed(&self, prefix: &str) -> Vec<Pubkey> {
        let mut out: Vec<(usize, Pubkey)> = self
            .manifest
            .accounts
            .iter()
            .filter_map(|(name, a)| {
                name.strip_prefix(prefix)
                    .and_then(|i| i.parse::<usize>().ok())
                    .map(|i| (i, pk(&a.pubkey)))
            })
            .collect();
        out.sort_by_key(|(i, _)| *i);
        out.into_iter().map(|(_, k)| k).collect()
    }

    pub fn trader_view_accounts(&self) -> HawkeyeTraderViewAccounts {
        HawkeyeTraderViewAccounts {
            phoenix_program_id: PHOENIX_PROGRAM_ID,
            global_config: self.account_pubkey("global_config"),
            global_trader_index: self.indexed("global_trader_index_"),
            active_trader_buffer: self.indexed("active_trader_buffer_"),
            perp_asset_map: self.account_pubkey("perp_asset_map"),
            trader: self.account_pubkey("trader"),
        }
    }

    pub fn bbo_view_accounts(&self) -> HawkeyeBboViewAccounts {
        HawkeyeBboViewAccounts {
            phoenix_program_id: PHOENIX_PROGRAM_ID,
            global_config: self.account_pubkey("global_config"),
            global_trader_index: self.indexed("global_trader_index_"),
            active_trader_buffer: self.indexed("active_trader_buffer_"),
            perp_asset_map: self.account_pubkey("perp_asset_map"),
            orderbook: self.account_pubkey("orderbook"),
            spline_collection: self.account_pubkey("spline_collection"),
        }
    }

    /// USD per tick = tick_size * 10^base_lot_decimals / 10^quote_lot_decimals
    /// (rise-public `rust/math/src/market_math.rs::ticks_to_price` @ f67e8b45).
    pub fn ticks_to_usd(&self, ticks: u64) -> f64 {
        let m = &self.manifest.market;
        ticks as f64 * m.tick_size as f64 * 10f64.powi(m.base_lots_decimals)
            / 10f64.powi(m.quote_lot_decimals)
    }

    pub fn quote_lots_to_usd(&self, lots: i64) -> f64 {
        lots as f64 / 10f64.powi(self.manifest.market.quote_lot_decimals)
    }
}

/// Result of one Hawkeye view executed in LiteSVM.
#[derive(Debug, Clone)]
pub struct ViewRun {
    pub return_program: Pubkey,
    pub return_data: Vec<u8>,
    /// Transaction-level compute units (includes a ComputeBudget ix if used).
    pub tx_compute_units: u64,
    /// Units charged to Hawkeye itself, parsed from "Program <id> consumed N of M".
    pub hawkeye_compute_units: Option<u64>,
    pub logs: Vec<String>,
}

pub struct Harness {
    pub svm: LiteSVM,
    payer: Keypair,
}

impl Harness {
    /// Fresh LiteSVM (mainnet feature set), both programs under the upgradeable
    /// loader, all snapshot accounts written verbatim, Clock set to the snapshot
    /// slot and block time.
    pub fn new(snap: &Snapshot) -> Self {
        let mut svm = LiteSVM::new();
        for (name, p) in &snap.manifest.programs {
            svm.add_program(pk(&p.program_id), &snap.program_bytes[name])
                .unwrap_or_else(|e| panic!("load {name}: {e:?}"));
        }
        for (name, a) in &snap.manifest.accounts {
            svm.set_account(
                pk(&a.pubkey),
                Account {
                    lamports: a.lamports,
                    data: snap.account_bytes[name].clone(),
                    owner: pk(&a.owner),
                    executable: a.executable,
                    rent_epoch: a.rent_epoch,
                },
            )
            .unwrap_or_else(|e| panic!("set {name}: {e:?}"));
        }
        let s = &snap.manifest.snapshot;
        let mut clock: Clock = svm.get_sysvar();
        clock.slot = s.slot;
        clock.unix_timestamp = s.block_time;
        clock.epoch = s.epoch;
        clock.leader_schedule_epoch = s.epoch + 1;
        clock.epoch_start_timestamp = s.block_time;
        svm.set_sysvar(&clock);

        let payer = Keypair::new(); // throwaway, in-memory only
        svm.airdrop(&payer.pubkey(), 10_000_000_000)
            .expect("airdrop to throwaway payer");
        Self { svm, payer }
    }

    /// Execute `ix` as the only instruction (plus an optional compute-unit-limit
    /// ix). Returns Err with logs if the transaction fails.
    pub fn run(&mut self, ix: Instruction, cu_limit: Option<u32>) -> Result<ViewRun, String> {
        let mut ixs = Vec::new();
        if let Some(limit) = cu_limit {
            // ComputeBudgetInstruction::SetComputeUnitLimit = enum tag 2 + u32 LE.
            let mut data = vec![2u8];
            data.extend_from_slice(&limit.to_le_bytes());
            ixs.push(Instruction {
                program_id: COMPUTE_BUDGET_PROGRAM_ID,
                accounts: vec![],
                data,
            });
        }
        ixs.push(ix);
        self.svm.expire_blockhash();
        let tx = Transaction::new_signed_with_payer(
            &ixs,
            Some(&self.payer.pubkey()),
            &[&self.payer],
            self.svm.latest_blockhash(),
        );
        match self.svm.send_transaction(tx) {
            Ok(meta) => {
                let needle = format!("Program {} consumed ", HAWKEYE_PROGRAM_ID);
                let hawkeye_compute_units = meta.logs.iter().find_map(|l| {
                    l.strip_prefix(&needle)
                        .and_then(|rest| rest.split_whitespace().next())
                        .and_then(|n| n.parse::<u64>().ok())
                });
                Ok(ViewRun {
                    return_program: meta.return_data.program_id,
                    return_data: meta.return_data.data.clone(),
                    tx_compute_units: meta.compute_units_consumed,
                    hawkeye_compute_units,
                    logs: meta.logs,
                })
            }
            Err(failed) => Err(format!(
                "transaction failed: {:?}\n{}",
                failed.err,
                failed.meta.logs.join("\n")
            )),
        }
    }
}
