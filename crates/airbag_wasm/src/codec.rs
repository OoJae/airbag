//! Little-endian byte codec of the ABI, plus the account images the pm-AMM
//! replica reads and writes.
//!
//! Every integer is little-endian at its natural width; I80F48 values travel as
//! their raw `i128` bits (16 bytes). Account images are length-prefixed (`u32`)
//! byte strings in the on-chain layout (`airbag_math::pm_amm::{market_offsets,
//! lp_offsets}`, spikes/pm-amm/INTERFACE.md §2.3).

use airbag_math::pm_amm::{lp_offsets, market_offsets, Guards, LpPosition, MarketState};
use airbag_math::I80F48;

use crate::err;

/// Reads the input buffer front to back; every short read is `err::SHORT_INPUT`.
pub struct Reader<'a> {
    b: &'a [u8],
    o: usize,
}

impl<'a> Reader<'a> {
    pub fn new(b: &'a [u8]) -> Self {
        Reader { b, o: 0 }
    }

    pub fn bytes(&mut self, n: usize) -> Result<&'a [u8], u32> {
        let end = self.o.checked_add(n).ok_or(err::SHORT_INPUT)?;
        let s = self.b.get(self.o..end).ok_or(err::SHORT_INPUT)?;
        self.o = end;
        Ok(s)
    }

    fn arr<const N: usize>(&mut self) -> Result<[u8; N], u32> {
        let mut a = [0u8; N];
        a.copy_from_slice(self.bytes(N)?);
        Ok(a)
    }

    pub fn u8(&mut self) -> Result<u8, u32> {
        Ok(self.arr::<1>()?[0])
    }
    pub fn bool(&mut self) -> Result<bool, u32> {
        Ok(self.u8()? != 0)
    }
    pub fn u16(&mut self) -> Result<u16, u32> {
        Ok(u16::from_le_bytes(self.arr()?))
    }
    pub fn i32(&mut self) -> Result<i32, u32> {
        Ok(i32::from_le_bytes(self.arr()?))
    }
    pub fn u64(&mut self) -> Result<u64, u32> {
        Ok(u64::from_le_bytes(self.arr()?))
    }
    pub fn i64(&mut self) -> Result<i64, u32> {
        Ok(i64::from_le_bytes(self.arr()?))
    }
    pub fn u128(&mut self) -> Result<u128, u32> {
        Ok(u128::from_le_bytes(self.arr()?))
    }
    pub fn i128(&mut self) -> Result<i128, u32> {
        Ok(i128::from_le_bytes(self.arr()?))
    }
    /// An I80F48 as its raw bits.
    pub fn fx(&mut self) -> Result<I80F48, u32> {
        Ok(I80F48::from_bits(self.i128()?))
    }
    /// A `u32`-length-prefixed byte string.
    pub fn blob(&mut self) -> Result<&'a [u8], u32> {
        let n = u32::from_le_bytes(self.arr()?) as usize;
        self.bytes(n)
    }
    /// A Market account image (decoded with its discriminator check).
    pub fn market(&mut self) -> Result<(MarketState, &'a [u8]), u32> {
        let img = self.blob()?;
        let m = MarketState::decode(img).map_err(err::decode)?;
        Ok((m, img))
    }
    /// An optional LpPosition image: flag 0 = none (an all-zero position, what the
    /// program creates on a first deposit), 1 = a `u32`-prefixed image.
    pub fn lp_opt(&mut self) -> Result<Option<(LpPosition, &'a [u8])>, u32> {
        if !self.bool()? {
            return Ok(None);
        }
        let img = self.blob()?;
        let lp = LpPosition::decode(img).map_err(err::decode)?;
        Ok(Some((lp, img)))
    }
    /// Optional swap guards: flag, then `yes_supply, no_supply, vault_amount`.
    pub fn guards_opt(&mut self) -> Result<Option<Guards>, u32> {
        if !self.bool()? {
            return Ok(None);
        }
        Ok(Some(Guards { yes_supply: self.u64()?, no_supply: self.u64()?, vault_amount: self.u64()? }))
    }
}

/// Appends little-endian values to the output buffer.
#[derive(Default)]
pub struct Writer {
    pub out: Vec<u8>,
}

impl Writer {
    pub fn u8(&mut self, v: u8) {
        self.out.push(v);
    }
    pub fn bool(&mut self, v: bool) {
        self.out.push(v as u8);
    }
    pub fn u16(&mut self, v: u16) {
        self.out.extend_from_slice(&v.to_le_bytes());
    }
    pub fn i32(&mut self, v: i32) {
        self.out.extend_from_slice(&v.to_le_bytes());
    }
    pub fn u64(&mut self, v: u64) {
        self.out.extend_from_slice(&v.to_le_bytes());
    }
    pub fn i64(&mut self, v: i64) {
        self.out.extend_from_slice(&v.to_le_bytes());
    }
    pub fn u128(&mut self, v: u128) {
        self.out.extend_from_slice(&v.to_le_bytes());
    }
    pub fn i128(&mut self, v: i128) {
        self.out.extend_from_slice(&v.to_le_bytes());
    }
    pub fn fx(&mut self, v: I80F48) {
        self.i128(v.to_bits());
    }
    pub fn blob(&mut self, b: &[u8]) {
        self.out.extend_from_slice(&(b.len() as u32).to_le_bytes());
        self.out.extend_from_slice(b);
    }
}

fn put(img: &mut [u8], o: usize, v: &[u8]) {
    img[o..o + v.len()].copy_from_slice(v);
}

/// Writes `m` over a copy of `base` (the input image, so bytes outside the
/// serialized fields are preserved) in the on-chain Market layout.
pub fn encode_market(m: &MarketState, base: &[u8]) -> Vec<u8> {
    use market_offsets::*;
    let mut img = base.to_vec();
    if img.len() < ACCOUNT_LEN {
        img.resize(ACCOUNT_LEN, 0);
    }
    put(&mut img, 0, &MarketState::DISCRIMINATOR);
    put(&mut img, AUTHORITY, &m.authority);
    put(&mut img, MARKET_ID, &m.market_id.to_le_bytes());
    put(&mut img, COLLATERAL_MINT, &m.collateral_mint);
    put(&mut img, YES_MINT, &m.yes_mint);
    put(&mut img, NO_MINT, &m.no_mint);
    put(&mut img, VAULT, &m.vault);
    put(&mut img, START_TS, &m.start_ts.to_le_bytes());
    put(&mut img, END_TS, &m.end_ts.to_le_bytes());
    put(&mut img, L_ZERO, &m.l_zero.to_le_bytes());
    put(&mut img, RESERVE_YES, &m.reserve_yes.to_le_bytes());
    put(&mut img, RESERVE_NO, &m.reserve_no.to_le_bytes());
    put(&mut img, LAST_ACCRUAL_TS, &m.last_accrual_ts.to_le_bytes());
    put(&mut img, CUM_YES_PER_SHARE, &m.cum_yes_per_share.to_le_bytes());
    put(&mut img, CUM_NO_PER_SHARE, &m.cum_no_per_share.to_le_bytes());
    put(&mut img, TOTAL_YES_DISTRIBUTED, &m.total_yes_distributed.to_le_bytes());
    put(&mut img, TOTAL_NO_DISTRIBUTED, &m.total_no_distributed.to_le_bytes());
    put(&mut img, TOTAL_LP_SHARES, &m.total_lp_shares.to_le_bytes());
    img[RESOLVED] = m.resolved as u8;
    img[WINNING_SIDE] = m.winning_side;
    img[BUMP] = m.bump;
    put(&mut img, NAME, &m.name);
    put(&mut img, INITIAL_PRICE_BPS, &m.initial_price_bps.to_le_bytes());
    put(&mut img, GROUP, &m.group);
    put(&mut img, UNCLAIMED_EXCESS_YES, &m.unclaimed_excess_yes.to_le_bytes());
    put(&mut img, UNCLAIMED_EXCESS_NO, &m.unclaimed_excess_no.to_le_bytes());
    img
}

/// Writes `lp` over a copy of `base` (or a zeroed account) in the on-chain
/// LpPosition layout.
pub fn encode_lp(lp: &LpPosition, base: Option<&[u8]>) -> Vec<u8> {
    use lp_offsets::*;
    let mut img = base.map(<[u8]>::to_vec).unwrap_or_default();
    if img.len() < ACCOUNT_LEN {
        img.resize(ACCOUNT_LEN, 0);
    }
    put(&mut img, 0, &LpPosition::DISCRIMINATOR);
    put(&mut img, OWNER, &lp.owner);
    put(&mut img, MARKET, &lp.market);
    put(&mut img, SHARES, &lp.shares.to_le_bytes());
    put(&mut img, COLLATERAL_DEPOSITED, &lp.collateral_deposited.to_le_bytes());
    put(&mut img, YES_PER_SHARE_CHECKPOINT, &lp.yes_per_share_checkpoint.to_le_bytes());
    put(&mut img, NO_PER_SHARE_CHECKPOINT, &lp.no_per_share_checkpoint.to_le_bytes());
    img[BUMP] = lp.bump;
    put(&mut img, EXCESS_YES, &lp.excess_yes.to_le_bytes());
    put(&mut img, EXCESS_NO, &lp.excess_no.to_le_bytes());
    img
}
