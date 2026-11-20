//! Replays the Chainlink Data Streams `verify` call from a real mainnet transaction
//! (Jupiter Forecast resolve F7t8WvTL..., fixtures/chainlink_verify_example.json) through the
//! mainnet verifier bytecode Gt9S41... in LiteSVM, with a FRESH random keypair as `user`.
//!
//! Shows: (1) verification is not restricted to allowlisted users today (the mainnet access
//! controller 7mSn5Mo... has an empty access list); (2) CU cost; (3) the return data is the
//! 288-byte ABI-encoded ReportDataV3 (feedId, validFrom, observations, nativeFee, linkFee,
//! expiresAt, price, bid, ask) and can be decoded without the Chainlink SDK.

use oracle_spike_replay::*;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction::Transaction;

fn word(b: &[u8], i: usize) -> &[u8] {
    &b[32 * i..32 * (i + 1)]
}
fn u(b: &[u8]) -> u128 {
    u128::from_be_bytes(b[16..32].try_into().unwrap())
}
fn i192(b: &[u8]) -> i128 {
    // int192 values used here fit in i128 (sign-extended); check the high bytes are all 0x00/0xff
    let hi = &b[..16];
    assert!(hi.iter().all(|&x| x == 0) || hi.iter().all(|&x| x == 0xff));
    i128::from_be_bytes(b[16..32].try_into().unwrap())
}

#[test]
fn chainlink_verify_replay_with_random_user() {
    let v: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(fixtures_dir().join("chainlink_verify_example.json")).unwrap(),
    )
    .unwrap();
    let data = hex::decode(v["compressed_ix_data_hex"].as_str().unwrap()).unwrap();
    assert_eq!(&data[..8], &disc("verify"), "Anchor global:verify discriminator");
    let ctx0 = hex::decode(v["report_context"][0].as_str().unwrap()).unwrap();
    let config_account = pda(&[&ctx0], CHAINLINK_VERIFIER);
    assert_eq!(config_account, addr("DvhXV68YnA43KsnkKxnT2zW5ERj4vMPDwKB7nvFHyZdT"), "config PDA = [report_context[0]]");
    assert_eq!(pda(&[b"verifier"], CHAINLINK_VERIFIER), addr(CHAINLINK_VERIFIER_ACCOUNT));

    let mut svm = load_svm();
    let user = Keypair::new(); // not the Forecast resolver: any signer
    svm.airdrop(&user.pubkey(), 1_000_000_000).unwrap();
    let ix = Instruction {
        program_id: addr(CHAINLINK_VERIFIER),
        accounts: vec![
            AccountMeta::new_readonly(addr(CHAINLINK_VERIFIER_ACCOUNT), false),
            AccountMeta::new_readonly(addr(CHAINLINK_ACCESS_CONTROLLER), false),
            AccountMeta::new_readonly(user.pubkey(), true),
            AccountMeta::new_readonly(config_account, false),
        ],
        data: data.clone(),
    };
    let tx = Transaction::new_signed_with_payer(
        &[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix],
        Some(&user.pubkey()),
        &[&user],
        svm.latest_blockhash(),
    );
    let size = 1 + 64 * tx.signatures.len() + tx.message.serialize().len();
    let meta = svm.send_transaction(tx).unwrap_or_else(|f| panic!("{:?}\n{}", f.err, f.meta.pretty_logs()));
    println!("chainlink verify: total CU {} | tx size {} bytes", meta.compute_units_consumed, size);
    for (pid, cu) in top_level_cu(&meta.logs) {
        println!("    {pid:<44} {cu:>7} CU");
    }
    let rd = &meta.return_data;
    assert_eq!(rd.program_id, addr(CHAINLINK_VERIFIER), "return data must come from the verifier");
    let r = &rd.data;
    assert_eq!(r.len(), 288, "ReportDataV3 = 9 ABI words");
    let rep = &v["report_v3"];
    assert_eq!(hex::encode(word(r, 0)), rep["feedId"].as_str().unwrap());
    assert_eq!(u(word(r, 1)) as u64, rep["validFromTimestamp"].as_u64().unwrap());
    assert_eq!(u(word(r, 2)) as u64, rep["observationsTimestamp"].as_u64().unwrap());
    assert_eq!(u(word(r, 5)) as u64, rep["expiresAt"].as_u64().unwrap());
    let price = i192(word(r, 6));
    println!(
        "    feed {} obs_ts {} price {} (1e18) = {:.2} USD, bid {} ask {}",
        hex::encode(word(r, 0)), u(word(r, 2)), price, price as f64 / 1e18, i192(word(r, 7)), i192(word(r, 8))
    );
    assert_eq!(price.to_string(), v["report_v3_decimal_strings"]["price"].as_str().unwrap());

    // Tampering with the compressed report must fail verification.
    let mut bad = data.clone();
    let n = bad.len();
    bad[n - 5] ^= 0x01;
    let ix = Instruction {
        program_id: addr(CHAINLINK_VERIFIER),
        accounts: vec![
            AccountMeta::new_readonly(addr(CHAINLINK_VERIFIER_ACCOUNT), false),
            AccountMeta::new_readonly(addr(CHAINLINK_ACCESS_CONTROLLER), false),
            AccountMeta::new_readonly(user.pubkey(), true),
            AccountMeta::new_readonly(config_account, false),
        ],
        data: bad,
    };
    svm.expire_blockhash();
    let tx = Transaction::new_signed_with_payer(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], Some(&user.pubkey()), &[&user], svm.latest_blockhash());
    let res = svm.send_transaction(tx);
    assert!(res.is_err(), "tampered report must not verify");
    println!("    tampered -> {:?}", res.unwrap_err().err);
}

#[test]
fn chainlink_verify_clock_sensitivity() {
    // Does the on-chain verifier care about the Solana clock vs the report's timestamps?
    use solana_clock::Clock;
    let v: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(fixtures_dir().join("chainlink_verify_example.json")).unwrap(),
    )
    .unwrap();
    let data = hex::decode(v["compressed_ix_data_hex"].as_str().unwrap()).unwrap();
    let obs = v["report_v3"]["observationsTimestamp"].as_i64().unwrap();
    let exp = v["report_v3"]["expiresAt"].as_i64().unwrap();
    let ctx0 = hex::decode(v["report_context"][0].as_str().unwrap()).unwrap();
    let config_account = pda(&[&ctx0], CHAINLINK_VERIFIER);
    for (label, now) in [("obs+60s", obs + 60), ("expiresAt+1d", exp + 86_400)] {
        let mut svm = load_svm();
        let mut clock: Clock = svm.get_sysvar();
        clock.unix_timestamp = now;
        svm.set_sysvar(&clock);
        let user = Keypair::new();
        svm.airdrop(&user.pubkey(), 1_000_000_000).unwrap();
        let ix = Instruction {
            program_id: addr(CHAINLINK_VERIFIER),
            accounts: vec![
                AccountMeta::new_readonly(addr(CHAINLINK_VERIFIER_ACCOUNT), false),
                AccountMeta::new_readonly(addr(CHAINLINK_ACCESS_CONTROLLER), false),
                AccountMeta::new_readonly(user.pubkey(), true),
                AccountMeta::new_readonly(config_account, false),
            ],
            data: data.clone(),
        };
        let tx = Transaction::new_signed_with_payer(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], Some(&user.pubkey()), &[&user], svm.latest_blockhash());
        match svm.send_transaction(tx) {
            Ok(m) => println!("clock={label}: verify OK ({} CU)", m.compute_units_consumed),
            Err(f) => println!("clock={label}: verify FAILED {:?} {:?}", f.err, f.meta.logs.iter().filter(|l| l.contains("rror")).collect::<Vec<_>>()),
        }
    }
}
