//! Chainlink Data Streams v3 on Solana: trigger rule (c) and voided-checkpoint
//! replacement. Feature `chainlink`.
//!
//! CONFIRMED (spikes/oracles/NOTES.md §4; fixtures/chainlink_verify_example.json,
//! mainnet tx F7t8WvTL…, replayed on the mainnet verifier bytecode in LiteSVM):
//! - verifier `Gt9S41…`, Anchor instruction `verify` = disc `85a18d3078c65896`
//!   followed by a Borsh `Vec<u8>` holding the Snappy-compressed signed report;
//! - accounts in order: `verifier_account` (PDA `["verifier"]` = `HJR45s…`),
//!   `access_controller` (`7mSn5Mo…`), `user` (signer), `config_account`
//!   (PDA `[report_context[0]]` under the verifier — the config digest, not the
//!   feed id as the docs say); all read-only except the signer;
//! - return data from the verifier is the 288-byte ABI `ReportDataV3`
//!   (= the report blob inside the signed report);
//! - the verifier does NOT check `expiresAt` against the clock, so every time
//!   window is enforced here.
//!
//! NOT CONFIRMED (TODO before enabling the feature on mainnet):
//! - TODO(chainlink-q2): verification stays open to any signer (the access list
//!   is empty today); if Chainlink populates it, our `["cl_user"]` PDA must be
//!   allowlisted.
//! - TODO(chainlink-q4): report cadence (one report per second?) and whether a
//!   report exists exactly at each checkpoint second.
//! - TODO(chainlink-q5): behaviour after a DON config-digest rotation.
//! - TODO(sbf): the CPI below has only been type-checked on the host; measure
//!   its CU (~166K for verify alone) with an SBF build in LiteSVM.
//! - Snappy compression happens off-chain (the prover sends the compressed
//!   report); the program never decompresses.

use crate::error::{GuardError, GuardResult};
use crate::pyth::{TouchEvidence, TouchRule};
use crate::BarrierDirection;

/// `sha256("global:verify")[..8]`.
pub const VERIFY_DISCRIMINATOR: [u8; 8] = [0x85, 0xa1, 0x8d, 0x30, 0x78, 0xc6, 0x58, 0x96];
/// ABI-encoded `ReportDataV3`: 9 words.
pub const REPORT_V3_LEN: usize = 9 * 32;

/// Decoded v3 report (docs.chain.link/data-streams/reference/report-schema-v3:
/// feedId, validFromTimestamp, observationsTimestamp, nativeFee, linkFee,
/// expiresAt, price, bid, ask; price/bid/ask are int192 with 18 decimals).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReportV3 {
    pub feed_id: [u8; 32],
    pub valid_from: u32,
    pub observations_ts: u32,
    pub native_fee: u128,
    pub link_fee: u128,
    pub expires_at: u32,
    pub price: i128,
    pub bid: i128,
    pub ask: i128,
}

fn word(d: &[u8], i: usize) -> &[u8] {
    &d[i * 32..(i + 1) * 32]
}

fn uint_word<const BYTES: usize>(w: &[u8]) -> GuardResult<u128> {
    // value must fit in the low BYTES bytes and in u128
    let lead = 32 - BYTES.min(16);
    if w[..lead].iter().any(|&b| b != 0) {
        return Err(GuardError::ChainlinkBadReport);
    }
    let mut v = [0u8; 16];
    v.copy_from_slice(&w[16..32]);
    Ok(u128::from_be_bytes(v))
}

fn int192_word(w: &[u8]) -> GuardResult<i128> {
    // two's complement 256-bit; must be a sign extension of the low 16 bytes
    let neg = w[16] & 0x80 != 0;
    let fill = if neg { 0xff } else { 0x00 };
    if w[..16].iter().any(|&b| b != fill) {
        return Err(GuardError::ChainlinkBadReport);
    }
    let mut v = [0u8; 16];
    v.copy_from_slice(&w[16..32]);
    Ok(i128::from_be_bytes(v))
}

/// Decode the verifier's 288-byte return data.
pub fn decode_report_v3(d: &[u8]) -> GuardResult<ReportV3> {
    if d.len() != REPORT_V3_LEN {
        return Err(GuardError::ChainlinkBadReport);
    }
    let mut feed_id = [0u8; 32];
    feed_id.copy_from_slice(word(d, 0));
    let u32w = |i: usize| -> GuardResult<u32> {
        u32::try_from(uint_word::<4>(word(d, i))?).map_err(|_| GuardError::ChainlinkBadReport)
    };
    Ok(ReportV3 {
        feed_id,
        valid_from: u32w(1)?,
        observations_ts: u32w(2)?,
        native_fee: uint_word::<16>(word(d, 3))?,
        link_fee: uint_word::<16>(word(d, 4))?,
        expires_at: u32w(5)?,
        price: int192_word(word(d, 6))?,
        bid: int192_word(word(d, 7))?,
        ask: int192_word(word(d, 8))?,
    })
}

/// Extract the report blob from an uncompressed signed report
/// `(bytes32[3] reportContext, bytes reportBlob, bytes32[] rawRs, bytes32[] rawSs, bytes32 rawVs)`.
/// Off-chain helper (provers, the Verify page) and test tool.
pub fn report_blob_from_signed(signed: &[u8]) -> GuardResult<&[u8]> {
    if signed.len() < 7 * 32 {
        return Err(GuardError::ChainlinkBadReport);
    }
    let off = uint_word::<8>(word(signed, 3))? as usize;
    if off + 32 > signed.len() {
        return Err(GuardError::ChainlinkBadReport);
    }
    let len = uint_word::<8>(&signed[off..off + 32])? as usize;
    let start = off + 32;
    signed.get(start..start + len).ok_or(GuardError::ChainlinkBadReport)
}

/// The config digest `reportContext[0]` (seed of the verifier's config PDA).
pub fn report_context0(signed: &[u8]) -> GuardResult<[u8; 32]> {
    if signed.len() < 32 {
        return Err(GuardError::ChainlinkBadReport);
    }
    let mut c = [0u8; 32];
    c.copy_from_slice(&signed[..32]);
    Ok(c)
}

/// `(ask − bid) <= max_spread_bps · price` (the conf analogue of rule a).
pub fn spread_within(r: &ReportV3, max_spread_bps: u64) -> GuardResult<()> {
    if r.price <= 0 || r.ask < r.bid {
        return Err(GuardError::ChainlinkBadReport);
    }
    let spread = (r.ask - r.bid) as u128;
    let lhs = spread.checked_mul(10_000).ok_or(GuardError::ArithmeticRange)?;
    let rhs = (max_spread_bps as u128).checked_mul(r.price as u128).ok_or(GuardError::ArithmeticRange)?;
    if lhs > rhs {
        return Err(GuardError::ChainlinkBadReport);
    }
    Ok(())
}

/// Rule (c): a verified report for the asset's stream at or through the
/// barrier, observed in the rung window. The per-claim arming time is checked
/// with [`TouchEvidence::covers`] as for Pyth.
#[allow(clippy::too_many_arguments)]
pub fn check_report_touch(
    r: &ReportV3,
    stream_id: &[u8; 32],
    direction: BarrierDirection,
    barrier_e8: i64,
    t_end: i64,
    proof_deadline: i64,
    now: i64,
    max_future_skew_s: i64,
    max_spread_bps: u64,
) -> GuardResult<TouchEvidence> {
    if &r.feed_id != stream_id {
        return Err(GuardError::WrongFeed);
    }
    let obs = r.observations_ts as i64;
    if obs > t_end {
        return Err(GuardError::AfterWindow { publish_time: obs, t_end });
    }
    if now > proof_deadline {
        return Err(GuardError::ProofWindowClosed { now, deadline: proof_deadline });
    }
    if obs > now.saturating_add(max_future_skew_s) {
        return Err(GuardError::FuturePrint { publish_time: obs, now });
    }
    spread_within(r, max_spread_bps)?;
    let b = crate::pyth::barrier_e18(barrier_e8)?;
    let through = match direction {
        BarrierDirection::Down => r.price <= b,
        BarrierDirection::Up => r.price >= b,
    };
    if !through {
        return Err(GuardError::NotThroughBarrier);
    }
    Ok(TouchEvidence {
        rule: TouchRule::Chainlink,
        earliest_publish_time: obs,
        latest_publish_time: obs,
        price_e18: r.price,
        posted_slot: 0,
        write_authority: [0; 32],
    })
}

/// Replacement for a voided checkpoint: observation in `[t_k, t_k + max_lag]`.
pub fn checkpoint_value(r: &ReportV3, stream_id: &[u8; 32], t_k: i64, max_lag_s: i64, max_spread_bps: u64) -> GuardResult<i128> {
    if &r.feed_id != stream_id {
        return Err(GuardError::WrongFeed);
    }
    let obs = r.observations_ts as i64;
    if obs < t_k || obs - t_k > max_lag_s {
        return Err(GuardError::CrossingTooLate { lag: obs - t_k, max_lag: max_lag_s });
    }
    spread_within(r, max_spread_bps)?;
    Ok(r.price)
}

#[cfg(feature = "onchain")]
pub mod cpi {
    //! The verifier CPI. TODO(sbf): exercise in LiteSVM with the dumped verifier
    //! (spikes/oracles/replay) once our programs build for SBF.
    use super::*;
    use crate::ids;
    use crate::onchain::pk;
    use anchor_lang::prelude::*;
    use anchor_lang::solana_program::instruction::Instruction;
    use anchor_lang::solana_program::program::{get_return_data, invoke_signed};

    /// The verifier's config PDA for a report.
    pub fn config_account(report_context0: &[u8; 32]) -> Pubkey {
        Pubkey::find_program_address(&[report_context0], &pk(&ids::CHAINLINK_VERIFIER)).0
    }

    /// Verify a Snappy-compressed signed report and decode the result.
    /// `user` signs through `user_seeds` (our `["cl_user"]` PDA).
    pub fn verify<'info>(
        verifier_program: &AccountInfo<'info>,
        verifier_account: &AccountInfo<'info>,
        access_controller: &AccountInfo<'info>,
        user: &AccountInfo<'info>,
        config_account: &AccountInfo<'info>,
        compressed_report: Vec<u8>,
        user_seeds: &[&[u8]],
    ) -> Result<ReportV3> {
        if verifier_program.key.to_bytes() != ids::CHAINLINK_VERIFIER
            || verifier_account.key.to_bytes() != ids::CHAINLINK_VERIFIER_ACCOUNT
            || access_controller.key.to_bytes() != ids::CHAINLINK_ACCESS_CONTROLLER
        {
            return Err(GuardError::ChainlinkBadReport.into());
        }
        let mut data = VERIFY_DISCRIMINATOR.to_vec();
        data.extend_from_slice(&(compressed_report.len() as u32).to_le_bytes());
        data.extend_from_slice(&compressed_report);
        let ix = Instruction {
            program_id: *verifier_program.key,
            accounts: vec![
                AccountMeta::new_readonly(*verifier_account.key, false),
                AccountMeta::new_readonly(*access_controller.key, false),
                AccountMeta::new_readonly(*user.key, true),
                AccountMeta::new_readonly(*config_account.key, false),
            ],
            data,
        };
        invoke_signed(
            &ix,
            &[verifier_account.clone(), access_controller.clone(), user.clone(), config_account.clone(), verifier_program.clone()],
            &[user_seeds],
        )?;
        let (program_id, ret) = get_return_data().ok_or(GuardError::ChainlinkBadReport)?;
        if program_id.to_bytes() != ids::CHAINLINK_VERIFIER {
            return Err(GuardError::ChainlinkBadReport.into());
        }
        Ok(decode_report_v3(&ret)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ids;

    fn fixture() -> Option<serde_json::Value> {
        let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../spikes/oracles/fixtures/chainlink_verify_example.json");
        std::fs::read_to_string(p).ok().map(|s| serde_json::from_str(&s).unwrap())
    }

    #[test]
    fn decodes_the_mainnet_btc_report() {
        let Some(v) = fixture() else {
            eprintln!("chainlink fixture not present; skipping");
            return;
        };
        let signed = hex::decode(v["signed_report_hex"].as_str().unwrap()).unwrap();
        let blob = report_blob_from_signed(&signed).unwrap();
        let r = decode_report_v3(blob).unwrap();
        let e = &v["report_v3_decimal_strings"];
        assert_eq!(hex::encode(r.feed_id), e["feedId"].as_str().unwrap());
        assert_eq!(r.feed_id, ids::CL_STREAM_BTC_USD);
        assert_eq!(r.valid_from.to_string(), e["validFromTimestamp"].as_str().unwrap());
        assert_eq!(r.observations_ts.to_string(), e["observationsTimestamp"].as_str().unwrap());
        assert_eq!(r.expires_at.to_string(), e["expiresAt"].as_str().unwrap());
        assert_eq!(r.native_fee.to_string(), e["nativeFee"].as_str().unwrap());
        assert_eq!(r.link_fee.to_string(), e["linkFee"].as_str().unwrap());
        assert_eq!(r.price.to_string(), e["price"].as_str().unwrap());
        assert_eq!(r.bid.to_string(), e["bid"].as_str().unwrap());
        assert_eq!(r.ask.to_string(), e["ask"].as_str().unwrap());

        // Rule (c) at a $63,100 down barrier: the report (≈ $63,097.10) touches it.
        let obs = r.observations_ts as i64;
        let ev = check_report_touch(&r, &ids::CL_STREAM_BTC_USD, BarrierDirection::Down, 6_310_000_000_000, obs + 60, obs + 3_660, obs + 5, 30, 25)
            .unwrap();
        assert_eq!(ev.rule, TouchRule::Chainlink);
        assert!(ev.covers(obs - 30, 30).is_ok());
        // ... but not a $63,000 one.
        assert_eq!(
            check_report_touch(&r, &ids::CL_STREAM_BTC_USD, BarrierDirection::Down, 6_300_000_000_000, obs + 60, obs + 3_660, obs + 5, 30, 25),
            Err(GuardError::NotThroughBarrier)
        );
        // Wrong stream, expiry-free windows enforced here.
        assert_eq!(
            check_report_touch(&r, &ids::CL_STREAM_SOL_USD, BarrierDirection::Down, 6_310_000_000_000, obs + 60, obs + 3_660, obs + 5, 30, 25),
            Err(GuardError::WrongFeed)
        );
        assert!(matches!(
            check_report_touch(&r, &ids::CL_STREAM_BTC_USD, BarrierDirection::Down, 6_310_000_000_000, obs - 1, obs + 3_660, obs + 5, 30, 25),
            Err(GuardError::AfterWindow { .. })
        ));
        assert!(checkpoint_value(&r, &ids::CL_STREAM_BTC_USD, obs - 3, 10, 25).is_ok());
        assert!(checkpoint_value(&r, &ids::CL_STREAM_BTC_USD, obs + 1, 10, 25).is_err());
    }

    #[test]
    fn rejects_malformed_words() {
        let mut d = vec![0u8; REPORT_V3_LEN];
        d[6 * 32 + 31] = 1; // price = 1
        d[8 * 32 + 31] = 1; // ask = 1
        assert!(decode_report_v3(&d).is_ok());
        let mut bad = d.clone();
        bad[2 * 32] = 1; // timestamp above u32
        assert_eq!(decode_report_v3(&bad), Err(GuardError::ChainlinkBadReport));
        let mut neg = d.clone();
        neg[6 * 32..7 * 32].copy_from_slice(&[0xff; 32]); // price = -1 is representable
        assert_eq!(decode_report_v3(&neg).unwrap().price, -1);
        let mut overflow = d.clone();
        overflow[6 * 32 + 8] = 1; // int192 beyond i128
        assert_eq!(decode_report_v3(&overflow), Err(GuardError::ChainlinkBadReport));
        assert_eq!(decode_report_v3(&d[..100]), Err(GuardError::ChainlinkBadReport));
    }
}
