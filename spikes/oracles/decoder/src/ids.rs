//! Program ids, feed ids and router keys used by the spike. Every value cites its source.
//!
//! Sources:
//! - Receiver / push-oracle / Wormhole-receiver ids: pyth-network/pyth-crosschain @
//!   de5612d4a7a9f86de1a84308578c204184e8b767, `target_chains/solana/pyth_solana_receiver_sdk/src/lib.rs`
//!   and `target_chains/solana/sdk/js/pyth_solana_receiver/src/address.ts`; existence, loader and
//!   last-deploy slots checked on mainnet (fixtures/program_probe.json).
//! - Feed ids: `hermes_id` from https://pyth.dourolabs.app/v1/symbols (fetched 2026-11-19).
//! - Router keys (guardian set index 1, 5 keys): read from mainnet account
//!   8d9szTd157GKCLcxBqiLUgB7mek3v65rbsy2ErRyjwQ5 (["GuardianSet", 1u32 BE] under HDwcJ...),
//!   see fixtures/program_probe.json.
//! - Emitter: receiver Config PDA DaWUKXCyXsnzcvLUyeJRWou8KTn7XtadgTsdhJ6RHS7b (valid_data_sources).

pub const RECEIVER_CORE: &str = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
pub const RECEIVER_PRO_COMPATIBLE: &str = "rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp";
pub const PUSH_ORACLE_CORE: &str = "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT";
pub const PUSH_ORACLE_PRO_COMPATIBLE: &str = "pyt2F414BA6dPttK6RddPZUdHfapoBN24GL5wbrPCou";
pub const WORMHOLE_RECEIVER_CORE: &str = "HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ";
pub const WORMHOLE_RECEIVER_PRO_COMPATIBLE: &str = "HDw2E7P8X1SkCyjvoGsfBGAVUutKcj874bXjHrpVYrVL";

pub const FEED_BTC_USD: &str = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
pub const FEED_ETH_USD: &str = "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";
pub const FEED_SOL_USD: &str = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

/// Pyth Pro router keys installed as Wormhole-receiver guardian set index 1 on mainnet
/// (both HDwcJ... and HDw2E7... hold the same set as of slot ~471.5M, 2026-11-19).
pub const ROUTER_SET_INDEX: u32 = 1;
pub const ROUTER_KEYS_SET1: [&str; 5] = [
    "41534bb176e461a3fb30479400f210549ecce638",
    "6502987b62f21cab7eb5ccd8f0173084b60d5b41",
    "44a3e8f6a382412cf6bb90a3f8106e68977476c9",
    "13edc776d3063549fdb0702af182edc905a539d4",
    "3af088854bb768065f4929e5bbdfa4cbb04c9af9",
];

/// Valid data source in the receiver Config: chain 26 ("Pythnet" chain id), emitter =
/// ASCII "PythnetPythnetPythnetPythnetPyth".
pub const EMITTER_CHAIN: u16 = 26;
pub const EMITTER_ADDRESS_HEX: &str = "507974686e6574507974686e6574507974686e6574507974686e657450797468";

pub fn feed_name(feed_id: &[u8; 32]) -> Option<&'static str> {
    let h = hex::encode(feed_id);
    match h.as_str() {
        FEED_BTC_USD => Some("BTC/USD"),
        FEED_ETH_USD => Some("ETH/USD"),
        FEED_SOL_USD => Some("SOL/USD"),
        _ => None,
    }
}

pub fn pubkey(b58: &str) -> [u8; 32] {
    let v = bs58::decode(b58).into_vec().expect("valid base58");
    v.try_into().expect("32 bytes")
}

pub fn feed_id(hex_str: &str) -> [u8; 32] {
    hex::decode(hex_str).expect("hex").try_into().expect("32 bytes")
}

pub fn router_keys_set1() -> Vec<[u8; 20]> {
    ROUTER_KEYS_SET1
        .iter()
        .map(|k| hex::decode(k).unwrap().try_into().unwrap())
        .collect()
}
