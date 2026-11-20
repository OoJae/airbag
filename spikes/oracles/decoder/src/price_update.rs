//! Zero-dependency parser for the Pyth receiver's `PriceUpdateV2` account.
//!
//! Layout (Anchor `#[account]` + Borsh), from pyth-crosschain @ de5612d4
//! `target_chains/solana/pyth_solana_receiver_sdk/src/price_update.rs` and
//! `pythnet/pythnet_sdk/src/messages.rs`:
//!
//! | offset | size | field |
//! |---|---|---|
//! | 0 | 8 | discriminator = sha256("account:PriceUpdateV2")[..8] = 22 f1 23 63 9d 7e f4 cd |
//! | 8 | 32 | write_authority: Pubkey |
//! | 40 | 1 | verification_level tag: 0 = Partial, 1 = Full (Borsh enum) |
//! | 41 | 1 | num_signatures: u8 (**only present when tag = 0**) |
//! | 41 or 42 | 84 | PriceFeedMessage (LE): feed_id[32], price i64, conf u64, exponent i32, publish_time i64, prev_publish_time i64, ema_price i64, ema_conf u64 |
//! | +84 | 8 | posted_slot: u64 |
//!
//! The account is allocated with `PriceUpdateV2::LEN = 134` bytes. A Full update uses 133
//! bytes and leaves one trailing zero byte; a Partial update uses all 134. Every field after
//! the tag therefore moves by one byte depending on the variant: never read at fixed offsets.

use sha2::{Digest, Sha256};

pub const PRICE_UPDATE_V2_LEN: usize = 134;
pub const PRICE_FEED_MESSAGE_LEN: usize = 84;
pub const MIN_LEN_FULL: usize = 8 + 32 + 1 + PRICE_FEED_MESSAGE_LEN + 8; // 133

pub fn price_update_v2_discriminator() -> [u8; 8] {
    let h = Sha256::digest(b"account:PriceUpdateV2");
    h[..8].try_into().unwrap()
}

/// Hard-coded so on-chain code does not hash at runtime; a test asserts it equals the sha256 form.
pub const PRICE_UPDATE_V2_DISCRIMINATOR: [u8; 8] = [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind")]
pub enum VerificationLevel {
    Partial { num_signatures: u8 },
    Full,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct PriceFeedMessage {
    #[serde(serialize_with = "ser_hex32")]
    pub feed_id: [u8; 32],
    pub price: i64,
    pub conf: u64,
    pub exponent: i32,
    pub publish_time: i64,
    pub prev_publish_time: i64,
    pub ema_price: i64,
    pub ema_conf: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct PriceUpdateV2 {
    #[serde(serialize_with = "ser_b58")]
    pub write_authority: [u8; 32],
    pub verification_level: VerificationLevel,
    pub price_message: PriceFeedMessage,
    pub posted_slot: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParseError {
    TooShort(usize),
    BadDiscriminator([u8; 8]),
    BadVerificationTag(u8),
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for ParseError {}

fn rd<const N: usize>(d: &[u8], o: usize) -> [u8; N] {
    d[o..o + N].try_into().unwrap()
}

/// Parse a PriceUpdateV2 account. Checks the discriminator and the variant tag only;
/// owner, verification level, feed and freshness are policy and live in `guard`.
pub fn parse(data: &[u8]) -> Result<PriceUpdateV2, ParseError> {
    if data.len() < 8 + 32 + 1 {
        return Err(ParseError::TooShort(data.len()));
    }
    let disc: [u8; 8] = rd(data, 0);
    if disc != PRICE_UPDATE_V2_DISCRIMINATOR {
        return Err(ParseError::BadDiscriminator(disc));
    }
    let write_authority: [u8; 32] = rd(data, 8);
    let (verification_level, mut o) = match data[40] {
        0 => {
            if data.len() < 42 {
                return Err(ParseError::TooShort(data.len()));
            }
            (VerificationLevel::Partial { num_signatures: data[41] }, 42)
        }
        1 => (VerificationLevel::Full, 41),
        t => return Err(ParseError::BadVerificationTag(t)),
    };
    if data.len() < o + PRICE_FEED_MESSAGE_LEN + 8 {
        return Err(ParseError::TooShort(data.len()));
    }
    let feed_id: [u8; 32] = rd(data, o);
    o += 32;
    let price = i64::from_le_bytes(rd(data, o));
    o += 8;
    let conf = u64::from_le_bytes(rd(data, o));
    o += 8;
    let exponent = i32::from_le_bytes(rd(data, o));
    o += 4;
    let publish_time = i64::from_le_bytes(rd(data, o));
    o += 8;
    let prev_publish_time = i64::from_le_bytes(rd(data, o));
    o += 8;
    let ema_price = i64::from_le_bytes(rd(data, o));
    o += 8;
    let ema_conf = u64::from_le_bytes(rd(data, o));
    o += 8;
    let posted_slot = u64::from_le_bytes(rd(data, o));
    Ok(PriceUpdateV2 {
        write_authority,
        verification_level,
        price_message: PriceFeedMessage {
            feed_id,
            price,
            conf,
            exponent,
            publish_time,
            prev_publish_time,
            ema_price,
            ema_conf,
        },
        posted_slot,
    })
}

/// Serialize back to account bytes (134 bytes, zero-padded), used by tests to build
/// adversarial variants of real fixtures.
pub fn serialize(u: &PriceUpdateV2) -> Vec<u8> {
    let mut v = Vec::with_capacity(PRICE_UPDATE_V2_LEN);
    v.extend_from_slice(&PRICE_UPDATE_V2_DISCRIMINATOR);
    v.extend_from_slice(&u.write_authority);
    match u.verification_level {
        VerificationLevel::Partial { num_signatures } => {
            v.push(0);
            v.push(num_signatures);
        }
        VerificationLevel::Full => v.push(1),
    }
    let m = &u.price_message;
    v.extend_from_slice(&m.feed_id);
    v.extend_from_slice(&m.price.to_le_bytes());
    v.extend_from_slice(&m.conf.to_le_bytes());
    v.extend_from_slice(&m.exponent.to_le_bytes());
    v.extend_from_slice(&m.publish_time.to_le_bytes());
    v.extend_from_slice(&m.prev_publish_time.to_le_bytes());
    v.extend_from_slice(&m.ema_price.to_le_bytes());
    v.extend_from_slice(&m.ema_conf.to_le_bytes());
    v.extend_from_slice(&u.posted_slot.to_le_bytes());
    v.resize(PRICE_UPDATE_V2_LEN, 0);
    v
}

fn ser_hex32<S: serde::Serializer>(v: &[u8; 32], s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(&hex::encode(v))
}
fn ser_b58<S: serde::Serializer>(v: &[u8; 32], s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(&bs58::encode(v).into_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discriminator_matches_anchor_rule() {
        assert_eq!(price_update_v2_discriminator(), PRICE_UPDATE_V2_DISCRIMINATOR);
    }

    #[test]
    fn roundtrip_partial_and_full() {
        let base = PriceUpdateV2 {
            write_authority: [7; 32],
            verification_level: VerificationLevel::Partial { num_signatures: 3 },
            price_message: PriceFeedMessage {
                feed_id: [9; 32],
                price: 123,
                conf: 4,
                exponent: -8,
                publish_time: 1_000,
                prev_publish_time: 999,
                ema_price: 120,
                ema_conf: 5,
            },
            posted_slot: 42,
        };
        let b = serialize(&base);
        assert_eq!(b.len(), PRICE_UPDATE_V2_LEN);
        assert_eq!(parse(&b).unwrap(), base);
        let full = PriceUpdateV2 { verification_level: VerificationLevel::Full, ..base };
        let b = serialize(&full);
        assert_eq!(b[133], 0, "Full leaves one trailing byte");
        assert_eq!(parse(&b).unwrap(), full);
    }

    #[test]
    fn rejects_bad_tag_and_disc() {
        let mut b = serialize(&PriceUpdateV2 {
            write_authority: [0; 32],
            verification_level: VerificationLevel::Full,
            price_message: PriceFeedMessage {
                feed_id: [0; 32],
                price: 1,
                conf: 1,
                exponent: -8,
                publish_time: 1,
                prev_publish_time: 0,
                ema_price: 1,
                ema_conf: 1,
            },
            posted_slot: 1,
        });
        b[40] = 2;
        assert_eq!(parse(&b), Err(ParseError::BadVerificationTag(2)));
        b[40] = 1;
        b[0] ^= 1;
        assert!(matches!(parse(&b), Err(ParseError::BadDiscriminator(_))));
        assert!(matches!(parse(&b[..20]), Err(ParseError::TooShort(20))));
    }
}
