//! Replays archived mainnet Pyth Core payloads through the mainnet receiver bytecode (LiteSVM).
//!
//! Answers, with executed bytecode rather than reading source:
//!   Q1. What verification level does `post_update_atomic` record under the 3-of-5 router set,
//!       on the Core receiver (rec5EKMG..) and on the Pro-compatible receiver (rec2HHDD..)?
//!   Q2. Does a Full-verified post fit in ONE transaction (encoded-VAA path), at what CU and size?
//!   Q3. Can a prover re-use one PriceUpdateV2 account (no per-proof rent, one fewer signer)?
//! and checks that the resulting account passes the prove_touch guard from ../decoder.
//!
//! Run `python3 ../tools/dump_for_replay.py` first (writes ./state/).

use litesvm::LiteSVM;
use oracle_spike_decoder::guard::{self, AccountView, Direction, Policy, Terms};
use oracle_spike_decoder::ids;
use oracle_spike_decoder::price_update::{self, VerificationLevel};
use oracle_spike_replay::*;
use solana_address::Address;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction::Transaction;

const PAYLOADS: [&str; 2] = ["archived_payload.btc_usd.json", "archived_payload.sol_usd.json"];

fn funded(svm: &mut LiteSVM) -> Keypair {
    let k = Keypair::new();
    svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
    k
}

fn send(svm: &mut LiteSVM, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> (Result<(), String>, litesvm::types::TransactionMetadata, usize) {
    let mut signers: Vec<&Keypair> = vec![payer];
    signers.extend_from_slice(extra);
    let tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &signers, svm.latest_blockhash());
    // legacy wire size = shortvec(n_sigs) + 64*n_sigs + message
    let size = 1 + 64 * tx.signatures.len() + tx.message.serialize().len();
    match svm.send_transaction(tx) {
        Ok(meta) => (Ok(()), meta, size),
        Err(f) => (Err(format!("{:?}", f.err)), f.meta, size),
    }
}

fn read_update(svm: &LiteSVM, a: &Address) -> (Address, Vec<u8>) {
    let acc = svm.get_account(a).expect("price update account exists");
    (acc.owner, acc.data)
}

fn report(label: &str, meta: &litesvm::types::TransactionMetadata, size: usize) {
    println!("{label}: total CU {} | tx size {} bytes (legacy limit 1232)", meta.compute_units_consumed, size);
    for (pid, cu) in top_level_cu(&meta.logs) {
        println!("    {pid:<44} {cu:>7} CU");
    }
}

#[test]
fn q1_atomic_core_receiver_records_partial_3() {
    for name in PAYLOADS {
        let p = load_payload(name);
        assert_eq!(p.vaa[5], 3, "router VAAs carry 3 signatures");
        let mut svm = load_svm();
        let payer = funded(&mut svm);
        let pu = Keypair::new();
        let ixs = [
            ComputeBudgetInstruction::set_compute_unit_limit(300_000),
            post_update_atomic_ix(REC_CORE, WH_CORE, payer.pubkey(), pu.pubkey(), payer.pubkey(), &p, 0),
        ];
        let (r, meta, size) = send(&mut svm, &ixs, &payer, &[&pu]);
        assert!(r.is_ok(), "{name}: {r:?}\n{}", meta.pretty_logs());
        report(&format!("[core receiver] post_update_atomic {name}"), &meta, size);
        let (owner, data) = read_update(&svm, &pu.pubkey());
        assert_eq!(owner, addr(REC_CORE));
        let u = price_update::parse(&data).unwrap();
        assert_eq!(u.verification_level, VerificationLevel::Partial { num_signatures: 3 }, "{name}");
        // ...which the prove_touch guard refuses:
        let rec = vec![ids::pubkey(ids::RECEIVER_CORE), ids::pubkey(ids::RECEIVER_PRO_COMPATIBLE)];
        let owner_b: [u8; 32] = owner.to_bytes();
        let t = Terms { feed_id: u.price_message.feed_id, direction: Direction::Down, barrier_e8: u.price_message.price,
                        t0: u.price_message.publish_time - 3600, t_end: u.price_message.publish_time + 3600 };
        assert!(matches!(
            guard::check_touch_single(AccountView { owner: &owner_b, data: &data }, &t, &Policy::PLAN_DEFAULT, &rec, u.price_message.publish_time + 5),
            Err(guard::GuardError::NotFullyVerified(_))
        ));
    }
}

#[test]
fn q1_atomic_pro_compatible_receiver_level() {
    for name in PAYLOADS {
        let p = load_payload(name);
        let mut svm = load_svm();
        let payer = funded(&mut svm);
        let pu = Keypair::new();
        let ixs = [
            ComputeBudgetInstruction::set_compute_unit_limit(300_000),
            post_update_atomic_ix(REC_PRO, WH_PRO, payer.pubkey(), pu.pubkey(), payer.pubkey(), &p, 0),
        ];
        let (r, meta, size) = send(&mut svm, &ixs, &payer, &[&pu]);
        assert!(r.is_ok(), "{name}: {r:?}\n{}", meta.pretty_logs());
        report(&format!("[pro-compatible receiver] post_update_atomic {name}"), &meta, size);
        let (owner, data) = read_update(&svm, &pu.pubkey());
        assert_eq!(owner, addr(REC_PRO));
        let u = price_update::parse(&data).unwrap();
        println!("    -> verification_level = {:?}", u.verification_level);
        assert_eq!(u.verification_level, VerificationLevel::Full, "{name}: pro-compatible build uses quorum n/2+1 = 3");
    }
}

#[test]
fn q2_full_post_fits_in_one_transaction() {
    for name in PAYLOADS {
        let p = load_payload(name);
        let mut svm = load_svm();
        let payer = funded(&mut svm);
        let ev = Keypair::new();
        let pu = Keypair::new();
        let rent = svm.minimum_balance_for_rent_exemption(VAA_START + p.vaa.len());
        let mut ixs = vec![ComputeBudgetInstruction::set_compute_unit_limit(400_000)];
        ixs.extend(encoded_vaa_ixs(WH_CORE, payer.pubkey(), ev.pubkey(), rent, &p));
        ixs.push(post_update_ix(REC_CORE, payer.pubkey(), ev.pubkey(), pu.pubkey(), true, payer.pubkey(), &p, 0));
        ixs.push(close_encoded_vaa_ix(WH_CORE, payer.pubkey(), ev.pubkey()));
        let (r, meta, size) = send(&mut svm, &ixs, &payer, &[&ev, &pu]);
        assert!(r.is_ok(), "{name}: {r:?}\n{}", meta.pretty_logs());
        report(&format!("[one tx, encoded VAA -> core receiver post_update] {name}"), &meta, size);
        assert!(svm.get_account(&ev.pubkey()).map(|a| a.lamports == 0).unwrap_or(true), "encoded VAA closed, rent refunded");
        let (owner, data) = read_update(&svm, &pu.pubkey());
        assert_eq!(owner, addr(REC_CORE));
        let u = price_update::parse(&data).unwrap();
        assert_eq!(u.verification_level, VerificationLevel::Full, "{name}");
        // The posted account passes the prove_touch guard (barrier at the print).
        let rec = vec![ids::pubkey(ids::RECEIVER_CORE), ids::pubkey(ids::RECEIVER_PRO_COMPATIBLE)];
        let owner_b: [u8; 32] = owner.to_bytes();
        let t = Terms { feed_id: u.price_message.feed_id, direction: Direction::Down, barrier_e8: u.price_message.price,
                        t0: u.price_message.publish_time - 3600, t_end: u.price_message.publish_time + 3600 };
        let ev_ok = guard::check_touch_single(AccountView { owner: &owner_b, data: &data }, &t, &Policy::PLAN_DEFAULT, &rec,
                                              u.price_message.publish_time + 5);
        if u.price_message.conf * 10_000 <= 25 * u.price_message.price as u64 {
            assert!(ev_ok.is_ok(), "{name}: {ev_ok:?}");
        }
    }
}

#[test]
fn q3_prover_reuses_one_price_update_account() {
    let a = load_payload(PAYLOADS[0]);
    let b = load_payload(PAYLOADS[1]);
    let mut svm = load_svm();
    let payer = funded(&mut svm);
    let pu = Keypair::new();
    // The deployed receiver keeps `init_if_needed` on a non-PDA account, so the account's own
    // keypair must sign EVERY post (not only the first), and write_authority must match.
    for (i, p) in [&a, &b].into_iter().enumerate() {
        let ev = Keypair::new();
        let rent = svm.minimum_balance_for_rent_exemption(VAA_START + p.vaa.len());
        let mut ixs = vec![ComputeBudgetInstruction::set_compute_unit_limit(400_000)];
        ixs.extend(encoded_vaa_ixs(WH_CORE, payer.pubkey(), ev.pubkey(), rent, p));
        ixs.push(post_update_ix(REC_CORE, payer.pubkey(), ev.pubkey(), pu.pubkey(), true, payer.pubkey(), p, 0));
        ixs.push(close_encoded_vaa_ix(WH_CORE, payer.pubkey(), ev.pubkey()));
        let (r, meta, size) = send(&mut svm, &ixs, &payer, &[&ev, &pu]);
        assert!(r.is_ok(), "post {i}: {r:?}\n{}", meta.pretty_logs());
        report(&format!("[reuse account, post #{i}]"), &meta, size);
        let (_, data) = read_update(&svm, &pu.pubkey());
        let u = price_update::parse(&data).unwrap();
        assert_eq!(u.verification_level, VerificationLevel::Full);
        let want = oracle_spike_decoder::wire::parse_wire_message(&p.message).unwrap();
        assert_eq!(u.price_message, want, "account now holds post #{i}");
    }
    // Gotcha: re-posting WITHOUT the account's signature fails (ConstraintSigner, 2002).
    let ev = Keypair::new();
    let rent = svm.minimum_balance_for_rent_exemption(VAA_START + a.vaa.len());
    let mut ixs = encoded_vaa_ixs(WH_CORE, payer.pubkey(), ev.pubkey(), rent, &a);
    ixs.push(post_update_ix(REC_CORE, payer.pubkey(), ev.pubkey(), pu.pubkey(), false, payer.pubkey(), &a, 0));
    let (r, _, _) = send(&mut svm, &ixs, &payer, &[&ev]);
    assert!(r.as_ref().unwrap_err().contains("Custom(2002)"), "{r:?}");
    // A different write authority cannot overwrite it even with the account key (WrongWriteAuthority).
    let intruder = funded(&mut svm);
    let ev = Keypair::new();
    let mut ixs = encoded_vaa_ixs(WH_CORE, intruder.pubkey(), ev.pubkey(), rent, &a);
    ixs.push(post_update_ix(REC_CORE, intruder.pubkey(), ev.pubkey(), pu.pubkey(), true, intruder.pubkey(), &a, 0));
    let (r, meta, _) = send(&mut svm, &ixs, &intruder, &[&ev, &pu]);
    assert!(r.is_err(), "WrongWriteAuthority expected");
    println!("intruder -> {:?}", meta.logs.iter().filter(|l| l.contains("Error")).collect::<Vec<_>>());
}

#[test]
fn q3b_atomic_full_on_pro_compatible_reusing_account() {
    // Cheapest Full path measured: one post_update_atomic on rec2HHDD, same account every time.
    let mut svm = load_svm();
    let payer = funded(&mut svm);
    let pu = Keypair::new();
    for name in PAYLOADS {
        let p = load_payload(name);
        let ixs = [
            ComputeBudgetInstruction::set_compute_unit_limit(200_000),
            post_update_atomic_ix(REC_PRO, WH_PRO, payer.pubkey(), pu.pubkey(), payer.pubkey(), &p, 0),
        ];
        let (r, meta, size) = send(&mut svm, &ixs, &payer, &[&pu]);
        assert!(r.is_ok(), "{name}: {r:?}\n{}", meta.pretty_logs());
        report(&format!("[pro-compatible atomic, reused account] {name}"), &meta, size);
        let (owner, data) = read_update(&svm, &pu.pubkey());
        assert_eq!(owner, addr(REC_PRO));
        assert_eq!(price_update::parse(&data).unwrap().verification_level, VerificationLevel::Full);
    }
}

#[test]
fn rejects_vaa_with_two_signatures() {
    let mut p = load_payload(PAYLOADS[0]);
    // drop the third signature
    let mut v = p.vaa[..6 + 66 * 2].to_vec();
    v[5] = 2;
    v.extend_from_slice(&p.vaa[6 + 66 * 3..]);
    p.vaa = v;
    let mut svm = load_svm();
    let payer = funded(&mut svm);
    let pu = Keypair::new();
    let ixs = [post_update_atomic_ix(REC_CORE, WH_CORE, payer.pubkey(), pu.pubkey(), payer.pubkey(), &p, 0)];
    let (r, meta, _) = send(&mut svm, &ixs, &payer, &[&pu]);
    assert!(r.is_err(), "atomic with 2 sigs must fail (minimum_signatures = 3)");
    println!("atomic, 2 signatures -> {:?}", meta.logs.iter().filter(|l| l.contains("Error")).collect::<Vec<_>>());
    let ev = Keypair::new();
    let rent = svm.minimum_balance_for_rent_exemption(VAA_START + p.vaa.len());
    let mut ixs = encoded_vaa_ixs(WH_CORE, payer.pubkey(), ev.pubkey(), rent, &p);
    ixs.push(post_update_ix(REC_CORE, payer.pubkey(), ev.pubkey(), pu.pubkey(), true, payer.pubkey(), &p, 0));
    let (r, meta, _) = send(&mut svm, &ixs, &payer, &[&ev, &pu]);
    assert!(r.is_err(), "verify_encoded_vaa_v1 with 2 of 5 must fail (quorum 3)");
    println!("encoded VAA, 2 signatures -> {:?}", meta.logs.iter().filter(|l| l.contains("Error")).collect::<Vec<_>>());
}
