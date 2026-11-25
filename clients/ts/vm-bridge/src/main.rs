//! VM bridge: runs transactions built by @airbag/sdk inside the deployment the
//! LiteSVM suite uses (`airbag_litesvm::world::World`: our SBF programs from
//! `target/deploy` at the real program ids, the mainnet-dumped pm-AMM, SPL, Metaplex,
//! Pyth, Wormhole and Chainlink ELFs, pinned ProgramData slots, a booted config,
//! vault, tables and samplers).
//!
//! Protocol: one JSON object per line on stdin, one JSON reply per line on stdout.
//! Every reply carries `ok` (bool) and, on failure, `error`. Commands:
//!
//! | cmd | in | out |
//! |---|---|---|
//! | `boot` | `start` | clock, actors (throwaway keypairs, 64-byte secrets), keys, deployment ALT |
//! | `clock` | — | `now`, `slot`, `blockhash` |
//! | `set_time` | `ts` | as `clock` |
//! | `inject_print` | `label, feed (hex), price_e8, conf_bps?, publish_time, prev_publish_time?` | `address` (a Full PriceUpdateV2 owned by rec2HHDD) |
//! | `accounts` | `addresses[]` | `accounts[]` (`null` or `{owner, lamports, data}` base64) |
//! | `fund` / `give_usdc` | `address, lamports` / `owner, amount` | — / `ata` |
//! | `create_alt` | `label, addresses[]` | `address` |
//! | `send` | `tx` (base64 wire) | `success, error, custom_code, failed_ix, cu, size, logs, tx` (a `getTransaction`-shaped JSON) |
//! | `world_quote` | `rung, spot_e8, cover` | the suite's own Rust gate + quote + `buy_cost` |
//! | `world_spot` | `rung, z? \| dstar?` | the suite's `spot_matching_pool` / `spot_for_dstar` |
//! | `rung_alt` | `rung` | the suite's `rung_alt_addresses` |
//!
//! Nothing here is sent anywhere: LiteSVM is an in-process VM.

use std::io::{BufRead, Write};

use airbag_litesvm::airbag::RungKeys;
use airbag_litesvm::env::*;
use airbag_litesvm::flows::rung_alt_addresses;
use airbag_litesvm::pyth::Print;
use airbag_litesvm::world::World;
use airbag_math::pm_amm::{self, Direction};
use base64::Engine;
use serde_json::{json, Value};
use solana_address::Address;
use solana_message::VersionedMessage;
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;

fn b64(d: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(d)
}

fn addr(v: &Value) -> Result<Address, String> {
    v.as_str().ok_or("address expected")?.parse().map_err(|e| format!("{e:?}"))
}

fn i64v(v: &Value) -> Result<i64, String> {
    match v {
        Value::String(s) => s.parse().map_err(|e| format!("{e}")),
        _ => v.as_i64().ok_or_else(|| format!("integer expected, got {v}")),
    }
}

fn u64v(v: &Value) -> Result<u64, String> {
    match v {
        Value::String(s) => s.parse().map_err(|e| format!("{e}")),
        _ => v.as_u64().ok_or_else(|| format!("integer expected, got {v}")),
    }
}

fn rung_keys(v: &Value) -> Result<RungKeys, String> {
    Ok(RungKeys::new(
        u64v(&v["asset"])? as u8,
        u64v(&v["direction"])? as u8,
        i64v(&v["barrier_e8"])?,
        i64v(&v["end_ts"])?,
        u64v(&v["market_id"])?,
    ))
}

fn clock(w: &World) -> Value {
    json!({ "now": w.env.now(), "slot": w.env.slot(), "blockhash": w.env.svm.latest_blockhash().to_string() })
}

/// The `getTransaction(json)` shape the SDK's decoders read, rebuilt from the
/// message (ALT keys resolved from the VM's own lookup-table accounts) and
/// LiteSVM's inner-instruction list.
fn tx_json(w: &World, tx: &VersionedTransaction, meta: Option<&litesvm::types::TransactionMetadata>) -> Value {
    let (keys, ixs, loaded) = match &tx.message {
        VersionedMessage::Legacy(m) => (m.account_keys.clone(), m.instructions.clone(), (vec![], vec![])),
        VersionedMessage::V0(m) => {
            let (mut wr, mut ro) = (Vec::new(), Vec::new());
            for l in &m.address_table_lookups {
                let data = w.env.data(&l.account_key);
                let t = solana_address_lookup_table_interface::state::AddressLookupTable::deserialize(&data).expect("ALT");
                wr.extend(l.writable_indexes.iter().map(|i| t.addresses[*i as usize]));
                ro.extend(l.readonly_indexes.iter().map(|i| t.addresses[*i as usize]));
            }
            (m.account_keys.clone(), m.instructions.clone(), (wr, ro))
        }
        // v1 (4 KB) messages are not built by the SDK
        _ => (vec![], vec![], (vec![], vec![])),
    };
    let enc = |c: &solana_message::compiled_instruction::CompiledInstruction| {
        json!({ "programIdIndex": c.program_id_index, "accounts": c.accounts, "data": bs58::encode(&c.data).into_string() })
    };
    let inner: Vec<Value> = meta
        .map(|m| {
            m.inner_instructions
                .iter()
                .enumerate()
                .filter(|(_, v)| !v.is_empty())
                .map(|(i, v)| {
                    let list: Vec<Value> = v
                        .iter()
                        .map(|ii| {
                            let mut j = enc(&ii.instruction);
                            j["stackHeight"] = json!(ii.stack_height);
                            j
                        })
                        .collect();
                    json!({ "index": i, "instructions": list })
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "slot": w.env.slot(),
        "transaction": { "message": {
            "accountKeys": keys.iter().map(|k| k.to_string()).collect::<Vec<_>>(),
            "instructions": ixs.iter().map(enc).collect::<Vec<_>>(),
        }},
        "meta": {
            "err": if meta.is_some() { Value::Null } else { json!("failed") },
            "innerInstructions": inner,
            "loadedAddresses": {
                "writable": loaded.0.iter().map(|k| k.to_string()).collect::<Vec<_>>(),
                "readonly": loaded.1.iter().map(|k| k.to_string()).collect::<Vec<_>>(),
            },
            "logMessages": meta.map(|m| m.logs.clone()).unwrap_or_default(),
        },
    })
}

fn handle(world: &mut Option<World>, req: &Value) -> Result<Value, String> {
    let cmd = req["cmd"].as_str().ok_or("cmd")?;
    if cmd == "boot" {
        let w = World::boot(i64v(&req["start"])?);
        let a = &w.actors;
        let actors: serde_json::Map<String, Value> = [
            ("deployer", &a.deployer),
            ("admin", &a.admin),
            ("guardian", &a.guardian),
            ("factory", &a.factory),
            ("keeper", &a.keeper),
            ("treasury_owner", &a.treasury_owner),
            ("prover", &a.prover),
            ("cranker", &a.cranker),
        ]
        .iter()
        .map(|(n, k)| (n.to_string(), json!({ "pubkey": k.pubkey().to_string(), "secret": k.to_bytes().to_vec() })))
        .collect();
        let k = &w.k;
        let keys = json!({
            "config": k.config.to_string(), "pending_config": k.pending_config.to_string(),
            "stage_config": k.stage_config.to_string(), "stage_tables": k.stage_tables.to_string(),
            "pending_repin": k.pending_repin.to_string(), "market_authority": k.market_authority.to_string(),
            "creator_usdc": k.creator_usdc.to_string(), "vault": k.vault.to_string(),
            "vault_authority": k.vault_authority.to_string(), "reserve": k.reserve.to_string(),
            "fee_pool": k.fee_pool.to_string(), "bounty_pool": k.bounty_pool.to_string(),
            "captains_pool": k.captains_pool.to_string(), "claims_authority": k.claims_authority.to_string(),
            "treasury_usdc": k.treasury_usdc.to_string(), "dao_usdc": k.dao_usdc.to_string(),
            "tables": airbag_litesvm::airbag::Keys::tables(airbag_litesvm::world::TABLES_V).to_string(),
            "vol_btc": airbag_litesvm::airbag::Keys::vol(1).to_string(),
            "vol_sol": airbag_litesvm::airbag::Keys::vol(0).to_string(),
        });
        let alt = json!({ "address": w.alt.key.to_string(), "addresses": w.alt.addresses.iter().map(|x| x.to_string()).collect::<Vec<_>>() });
        let out = json!({ "clock": clock(&w), "actors": actors, "keys": keys, "deployment_alt": alt, "team_wallet": w.team_wallet.to_string() });
        *world = Some(w);
        return Ok(out);
    }
    let w = world.as_mut().ok_or("boot first")?;
    match cmd {
        "clock" => Ok(clock(w)),
        "set_time" => {
            w.env.set_time(i64v(&req["ts"])?);
            Ok(clock(w))
        }
        "inject_print" => {
            let feed: [u8; 32] = hex::decode(req["feed"].as_str().ok_or("feed")?).map_err(|e| e.to_string())?.try_into().map_err(|_| "feed: 32 bytes")?;
            let publish = i64v(&req["publish_time"])?;
            let mut p = Print::new(feed, i64v(&req["price_e8"])?, publish);
            if !req["conf_bps"].is_null() {
                p.conf_bps = u64v(&req["conf_bps"])?;
            }
            if !req["prev_publish_time"].is_null() {
                p.prev_publish_time = Some(i64v(&req["prev_publish_time"])?);
            }
            let a = w.env.inject_print(req["label"].as_str().ok_or("label")?, p);
            Ok(json!({ "address": a.to_string() }))
        }
        "accounts" => {
            let list = req["addresses"].as_array().ok_or("addresses")?;
            let mut out = Vec::new();
            for v in list {
                let a = addr(v)?;
                out.push(match w.env.svm.get_account(&a) {
                    Some(acc) if acc.lamports > 0 => json!({ "owner": acc.owner.to_string(), "lamports": acc.lamports, "data": b64(&acc.data) }),
                    _ => Value::Null,
                });
            }
            Ok(json!({ "accounts": out }))
        }
        "fund" => {
            w.env.fund(&addr(&req["address"])?, u64v(&req["lamports"])?);
            Ok(json!({}))
        }
        "give_usdc" => {
            let owner = addr(&req["owner"])?;
            let a = w.env.give_usdc(&owner, u64v(&req["amount"])?);
            w.usdc_supply0 = w.env.mint_supply(&USDC);
            w.track(&format!("sdk {owner}"), a);
            Ok(json!({ "ata": a.to_string() }))
        }
        "create_alt" => {
            let addrs: Vec<Address> = req["addresses"].as_array().ok_or("addresses")?.iter().map(addr).collect::<Result<_, _>>()?;
            let t = w.env.create_alt(req["label"].as_str().ok_or("label")?, &addrs);
            Ok(json!({ "address": t.key.to_string() }))
        }
        "send" => {
            let bytes = base64::engine::general_purpose::STANDARD.decode(req["tx"].as_str().ok_or("tx")?).map_err(|e| e.to_string())?;
            let tx: VersionedTransaction = bincode::deserialize(&bytes).map_err(|e| format!("decode tx: {e}"))?;
            let r = w.env.svm.send_transaction(tx.clone());
            w.env.svm.expire_blockhash();
            let out = match &r {
                Ok(m) => json!({
                    "success": true, "cu": m.compute_units_consumed, "logs": m.logs,
                    "tx": tx_json(w, &tx, Some(m)),
                }),
                Err(f) => {
                    use solana_instruction_error::InstructionError;
                    use solana_transaction_error::TransactionError;
                    let (code, ix) = match &f.err {
                        TransactionError::InstructionError(i, InstructionError::Custom(c)) => (Some(*c), Some(*i)),
                        TransactionError::InstructionError(i, _) => (None, Some(*i)),
                        _ => (None, None),
                    };
                    json!({ "success": false, "error": format!("{:?}", f.err), "custom_code": code, "failed_ix": ix, "cu": f.meta.compute_units_consumed, "logs": f.meta.logs })
                }
            };
            let mut out = out;
            out["size"] = json!(bytes.len());
            out["clock"] = clock(w);
            Ok(out)
        }
        "world_quote" => {
            let r = rung_keys(&req["rung"])?;
            let spot = i64v(&req["spot_e8"])?;
            let cover = u64v(&req["cover"])?;
            let now = w.env.now();
            let (g, q) = w.quote(&r, spot, cover);
            let mut m = w.market(&r);
            let s = pm_amm::swap(&mut m, now, Direction::UsdcToYes, q.amount_in, 2 * cover, Some(&w.guards(&r))).map_err(|e| format!("{e:?}"))?;
            let c = airbag_guard::pricing::buy_cost(cover, q.amount_in, s.output, g.dstar, &g.params).map_err(|e| format!("{e:?}"))?;
            Ok(json!({
                "dstar_bits": g.dstar.to_bits().to_string(), "m_e4": g.m_e4,
                "amount_in": q.amount_in.to_string(), "tokens_out": s.output.to_string(),
                "premium": c.total.to_string(), "loading": c.loading.to_string(),
            }))
        }
        "world_spot" => {
            let r = rung_keys(&req["rung"])?;
            let now = w.env.now();
            let spot = if !req["dstar"].is_null() { w.spot_for_dstar(&r, now, req["dstar"].as_f64().ok_or("dstar")?) } else { w.spot_matching_pool(&r, now) };
            Ok(json!({ "spot_e8": spot }))
        }
        "rung_alt" => {
            let r = rung_keys(&req["rung"])?;
            Ok(json!({ "addresses": rung_alt_addresses(w, &r).iter().map(|x| x.to_string()).collect::<Vec<_>>() }))
        }
        other => Err(format!("unknown cmd {other}")),
    }
}

fn main() {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    let mut world: Option<World> = None;
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) if !l.trim().is_empty() => l,
            Ok(_) => continue,
            Err(_) => break,
        };
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(req) => {
                let id = req["id"].clone();
                match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handle(&mut world, &req))) {
                    Ok(Ok(mut v)) => {
                        v["ok"] = json!(true);
                        v["id"] = id;
                        v
                    }
                    Ok(Err(e)) => json!({ "ok": false, "error": e, "id": id }),
                    Err(p) => json!({ "ok": false, "error": format!("panic: {:?}", p.downcast_ref::<String>().cloned().or_else(|| p.downcast_ref::<&str>().map(|s| s.to_string()))), "id": id }),
                }
            }
            Err(e) => json!({ "ok": false, "error": format!("bad json: {e}") }),
        };
        writeln!(stdout, "{reply}").unwrap();
        stdout.flush().unwrap();
    }
}

