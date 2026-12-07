//! Phoenix's own localnet exchange inside this VM, next to our deployment.
//!
//! `tests/litesvm` cannot link the Rise fixture crate (`airbag_math` pins
//! `fixed = 1.28.0`, `phoenix-rise-math` 0.10.2 pins `1.29.0`), so
//! `spikes/phoenix/harness/tests/export_localnet.rs` builds the exchange on the
//! dumped mainnet Phoenix, Ember, Hawkeye and Flight ELFs and writes every
//! account it holds, plus the Flight orders it recorded, to
//! `spikes/phoenix/harness/fixtures/localnet/state.json` (git-ignored). This
//! module loads that export and the four ELFs (sha256-checked against the
//! harness manifest), derives the fixture's test keypairs from their public
//! seeds (`sha256("<base>-<seed>")`, phoenix-rise-litesvm-test `fixture.rs`),
//! and replays the fixture's oracle and spline templates at this VM's clock
//! (Phoenix refuses orders on a mark older than its staleness bound).

use base64::Engine;
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;

use crate::env::*;

pub const PHOENIX: Address = a(airbag_guard::ids::PHOENIX_PROGRAM_ID);
pub const EMBER: Address = Address::from_str_const("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");
pub const FLIGHT: Address = Address::from_str_const("F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W");
pub const LOG_AUTHORITY: Address = Address::from_str_const("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS");
/// `sha256("global:<name>")[..8]`.
pub fn disc(name: &str) -> [u8; 8] {
    Sha256::digest(format!("global:{name}").as_bytes())[..8].try_into().unwrap()
}

pub fn localnet_present() -> bool {
    let ok = repo_dir().join("spikes/phoenix/harness/fixtures/localnet/state.json").exists();
    if !ok {
        println!("SKIP: no Phoenix localnet export (cd spikes/phoenix/harness && cargo test --test export_localnet)");
    }
    ok
}

/// The exported exchange: addresses, fixture actors and recorded instructions.
pub struct Localnet {
    pub meta: serde_json::Value,
    pub base_seed: String,
}

pub fn decode_ix(v: &serde_json::Value) -> Instruction {
    Instruction {
        program_id: v["program_id"].as_str().unwrap().parse().unwrap(),
        accounts: v["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| AccountMeta { pubkey: m["pubkey"].as_str().unwrap().parse().unwrap(), is_signer: m["is_signer"].as_bool().unwrap(), is_writable: m["is_writable"].as_bool().unwrap() })
            .collect(),
        data: base64::engine::general_purpose::STANDARD.decode(v["data_base64"].as_str().unwrap()).unwrap(),
    }
}

impl Env {
    /// Phoenix, Ember, Hawkeye and Flight (mainnet ELFs, ProgramData at their
    /// mainnet deploy slots) and every account of the exported exchange.
    pub fn load_phoenix_localnet(&mut self) -> Localnet {
        let dir = repo_dir().join("spikes/phoenix/harness/fixtures");
        // fixtures/programs/<name>.json: id, mainnet deploy slot and sha256 (scripts/dump_programs.py)
        for name in ["phoenix", "hawkeye", "ember", "flight"] {
            let p: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join(format!("programs/{name}.json"))).unwrap()).unwrap();
            let id: Address = p["program_id"].as_str().unwrap().parse().unwrap();
            let bytes = std::fs::read(dir.join(p["file"].as_str().unwrap())).unwrap();
            assert_eq!(hex::encode(Sha256::digest(&bytes)), p["sha256"].as_str().unwrap(), "{name} ELF hash");
            self.svm.add_program(id, &bytes).unwrap();
            self.set_program_data(&id, p["last_deploy_slot"].as_u64().unwrap(), None);
        }

        let meta: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("localnet/state.json")).unwrap()).unwrap();
        for acc in meta["accounts"].as_array().unwrap() {
            let key: Address = acc["pubkey"].as_str().unwrap().parse().unwrap();
            let owner: Address = acc["owner"].as_str().unwrap().parse().unwrap();
            let data = base64::engine::general_purpose::STANDARD.decode(acc["data_base64"].as_str().unwrap()).unwrap();
            self.svm.set_account(key, Account { lamports: acc["lamports"].as_u64().unwrap(), data, owner, executable: false, rent_epoch: 0 }).unwrap();
        }
        let base_seed = meta["keypair_base_seed"].as_str().unwrap().to_string();
        Localnet { meta, base_seed }
    }
}

impl Localnet {
    pub fn addr(&self, name: &str) -> Address {
        self.meta["addresses"][name].as_str().unwrap_or_else(|| panic!("address {name}")).parse().unwrap()
    }
    pub fn addrs(&self, name: &str) -> Vec<Address> {
        self.meta["addresses"][name].as_array().unwrap().iter().map(|s| s.as_str().unwrap().parse().unwrap()).collect()
    }
    /// A fixture keypair from its public seed (test keys only).
    pub fn keypair(&self, seed: &str) -> Keypair {
        let s: [u8; 32] = Sha256::digest(format!("{}-{seed}", self.base_seed).as_bytes()).into();
        Keypair::new_from_array(s)
    }
    pub fn actor(&self, name: &str) -> Keypair {
        let k = self.keypair(self.meta["actors"][name]["seed"].as_str().unwrap());
        assert_eq!(k.pubkey().to_string(), self.meta["actors"][name]["pubkey"].as_str().unwrap(), "derived {name}");
        k
    }
    pub fn actor_addr(&self, name: &str, field: &str) -> Address {
        self.meta["actors"][name][field].as_str().unwrap().parse().unwrap()
    }
    /// The isolated BTC trader account (subaccount 1) of a fixture taker.
    pub fn isolated(&self, name: &str) -> Address {
        self.actor_addr(name, "isolated_trader_account")
    }
    pub fn btc_asset_id(&self) -> u32 {
        self.meta["btc_asset_id"].as_u64().unwrap() as u32
    }
    /// The recorded Flight `proxy_instruction(place_market_order)` of `name` (BTC bid).
    pub fn flight_order(&self, name: &str) -> Instruction {
        decode_ix(&self.meta["orders"][name]["ix"])
    }

    /// Replay the fixture's oracle and spline templates (BTC 100,000) at the
    /// VM's current slot, signed by the fixture's price and spline signers.
    pub fn refresh_marks(&self, env: &mut Env) {
        let signers: Vec<Keypair> = self.meta["signers"].as_object().unwrap().values().map(|s| self.keypair(s["seed"].as_str().unwrap())).collect();
        for t in ["oracleSetPrices", "splineUpdatePrices"] {
            for i in self.meta["templates"][t].as_array().unwrap() {
                let ix = decode_ix(&i["ix"]);
                let signer = ix.accounts.iter().find(|m| m.is_signer).map(|m| m.pubkey).unwrap();
                let kp = signers.iter().find(|k| k.pubkey() == signer).unwrap_or_else(|| panic!("fixture signer {signer}")).insecure_clone();
                env.fund(&kp.pubkey(), 1_000_000_000);
                env.send(&format!("Phoenix fixture {t}:{} (test keys)", i["name"].as_str().unwrap()), &[ix], &kp, &[]).expect_ok();
            }
        }
    }

    /// Hawkeye trader-view accounts after `[hawkeye, hawkeye_program_data]`:
    /// `[phoenix, global_config, gti.., atb.., perp_asset_map, trader]`.
    pub fn hawkeye_accounts(&self, trader: &Address) -> Vec<AccountMeta> {
        let mut v = vec![
            AccountMeta::new_readonly(HAWKEYE, false),
            AccountMeta::new_readonly(program_data_of(&HAWKEYE), false),
            AccountMeta::new_readonly(PHOENIX, false),
            AccountMeta::new_readonly(self.addr("global_config"), false),
        ];
        v.extend(self.addrs("global_trader_index").into_iter().map(|k| AccountMeta::new_readonly(k, false)));
        v.extend(self.addrs("active_trader_buffer").into_iter().map(|k| AccountMeta::new_readonly(k, false)));
        v.push(AccountMeta::new_readonly(self.addr("perp_asset_map"), false));
        v.push(AccountMeta::new_readonly(*trader, false));
        v
    }

    /// Phoenix `quote_lot_collateral` of a trader account (header offset 88).
    pub fn collateral(env: &Env, trader: &Address) -> i64 {
        let d = env.data(trader);
        i64::from_le_bytes(d[88..96].try_into().unwrap())
    }
}
