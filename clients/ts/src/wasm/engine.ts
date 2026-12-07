/**
 * The bit-exact quote engine: crates/airbag_wasm compiled to wasm32-unknown-unknown,
 * loaded without wasm-bindgen (raw `ab_*` exports over byte buffers, ABI v1).
 *
 * Every function here runs the same Rust as the programs and the pm-AMM replica
 * (airbag_math + airbag_guard pricing): quotes, premiums and D* are equal to what
 * the chain computes, base unit for base unit (test/wasm.golden.test.ts,
 * test/wasm.vectors.test.ts, test/vm/*.test.ts).
 *
 * Amounts are bigint base units; I80F48 values are their raw i128 bits (`Fx`).
 */
import { AbiReader, AbiWriter } from './codec.js';

/** I80F48 raw bits (value = bits / 2^48). */
export type Fx = bigint;

export const ABI_VERSION = 1;

/** pm-AMM `SwapDirection` tags (IDL order; airbag_math `Direction::from_tag`). */
export const SwapDirection = {
  UsdcToYes: 0,
  UsdcToNo: 1,
  YesToUsdc: 2,
  NoToUsdc: 3,
  YesToNo: 4,
  NoToYes: 5,
} as const;
export type SwapDirection = (typeof SwapDirection)[keyof typeof SwapDirection];

/** Token balances the pm-AMM swap guards read (mint supplies and the market vault). */
export interface SwapGuards {
  yesSupply: bigint;
  noSupply: bigint;
  vaultAmount: bigint;
}

export interface SwapOut {
  feeIn: bigint;
  swapIn: bigint;
  output: bigint;
  feeOut: bigint;
  userReceives: bigint;
  daoCut: bigint;
  creatorCut: bigint;
  xNew: Fx;
  yNew: Fx;
  priceNew: Fx;
  guard?: { owedYes: bigint; owedNo: bigint; postVault: bigint };
}

export interface PremiumParams {
  pathMultiplier: Fx;
  margin: Fx;
  feeRate: Fx;
  eventAddon: Fx;
  gas: bigint;
}

export interface PremiumBreakdown {
  poolCost: bigint;
  pathLoading: bigint;
  margin: bigint;
  fee: bigint;
  event: bigint;
  gas: bigint;
  total: bigint;
}

export interface ClaimQuote {
  cover: bigint;
  tokens: bigint;
  amountIn: bigint;
  feeIn: bigint;
  swapIn: bigint;
  tokensOut: bigint;
  pBar: Fx;
  priceBefore: Fx;
  priceAfter: Fx;
  premium: PremiumBreakdown;
  reserveContribution: bigint;
}

export interface BuyQuoteInput {
  /** pm-AMM Market account data. */
  market: Uint8Array;
  guards?: SwapGuards;
  now: bigint;
  /** The rung's end time T. */
  endTs: bigint;
  cover: bigint;
  /** 0 Down ("S_T ≤ B"), 1 Up. */
  direction: 0 | 1;
  barrierE8: bigint;
  /** The Full print the buy will cite. */
  price: bigint;
  exponent: number;
  /** VolState.var_bits. */
  varBits: bigint;
  /**
   * The premium entry (`gateEntry` / `premiumEntry`): its m and its loading floor D* (I80F48 bits).
   * One entry: the table entry's m and the D* at its s; with the V2.19 S1 alternative, docs/TABLES.md
   * V2.20's M (the larger m) and floor ⌈max m·D* / M⌉.
   */
  pathMultE4: number;
  dstar: Fx;
  /** The pool anchor's smile at the print's own k (rungs logic::anchor_smile, docs/TABLES.md V2.12). */
  anchorSmileE4: number;
  marginBps: number;
  eventBps: number;
  gasUsdc: bigint;
  maxDzE4: number;
  minDstarBps: bigint;
  maxDstarBps: bigint;
  maxIn?: bigint;
}

export interface BuyQuote {
  /** The premium's loading floor (the input `dstar`, echoed); `inSalesBand` is on it alone. */
  dstar: Fx;
  dstarBps: bigint;
  /** Φ⁻¹ of the anchor D* (the anchor smile): the pool band's centre. */
  anchorZ: Fx;
  poolZ: Fx;
  inSalesBand: boolean;
  inPoolBand: boolean;
  quote: ClaimQuote;
  /** The replica swap at `quote.amountIn` (what the program's CPI will do). */
  swap: SwapOut;
  /** The program's `buy_cost` total for that fill: pass as `max_premium`. */
  maxPremium: bigint;
  loading: bigint;
}

export class WasmError extends Error {
  constructor(
    readonly op: string,
    readonly code: number,
  ) {
    super(`airbag_wasm ${op} failed with status ${code} (${describeStatus(code)})`);
  }
}

/** Human label of an engine status code (crates/airbag_wasm/src/err.rs). */
export function describeStatus(code: number): string {
  if (code >= 1001 && code <= 1003) return ['math: domain', 'math: overflow', 'math: invalid input'][code - 1001];
  if (code >= 6000 && code < 7000) return `pm-AMM error ${code}`;
  if (code >= 7000 && code < 8000) return `guard error ${code} (airbag_guard GuardCode ${code - 7000})`;
  return (
    {
      9001: 'quote: target unreachable',
      9002: 'quote: zero target',
      9101: 'account image too short',
      9102: 'account image has the wrong discriminator',
      9201: 'ABI: short input',
      9202: 'ABI: bad enum tag',
      9203: 'ABI: unknown op',
    }[code] ?? 'unknown'
  );
}

interface RawExports {
  memory: WebAssembly.Memory;
  ab_abi_version(): number;
  ab_in_reserve(len: number): number;
  ab_out_ptr(): number;
  ab_out_len(): number;
  [name: string]: unknown;
}

export type WasmSource = { bytes: BufferSource } | { module: WebAssembly.Module } | { url: string | URL };

/** Default location of the module: `<package>/wasm/airbag_wasm.wasm`. */
export const DEFAULT_WASM_URL = new URL('../../wasm/airbag_wasm.wasm', import.meta.url);

async function readSource(src?: WasmSource): Promise<WebAssembly.Module> {
  if (src && 'module' in src) return src.module;
  if (src && 'bytes' in src) return WebAssembly.compile(src.bytes);
  const url = src && 'url' in src ? new URL(String(src.url), DEFAULT_WASM_URL) : DEFAULT_WASM_URL;
  if (url.protocol === 'file:') {
    const fs = await import(/* @vite-ignore */ 'node:fs/promises');
    return WebAssembly.compile(await fs.readFile(url));
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetch ${url}: HTTP ${res.status}`);
  return WebAssembly.compile(await res.arrayBuffer());
}

/** Loads the engine (Node: from the package's wasm/ folder; browser: fetch). */
export async function loadAirbagEngine(src?: WasmSource): Promise<AirbagEngine> {
  const module = await readSource(src);
  const { exports } = await WebAssembly.instantiate(module, {});
  return new AirbagEngine(exports as unknown as RawExports);
}

function writeGuards(w: AbiWriter, g?: SwapGuards): void {
  if (!g) {
    w.bool(false);
    return;
  }
  w.bool(true).u64(g.yesSupply).u64(g.noSupply).u64(g.vaultAmount);
}

function writeParams(w: AbiWriter, p: PremiumParams): void {
  w.i128(p.pathMultiplier).i128(p.margin).i128(p.feeRate).i128(p.eventAddon).u64(p.gas);
}

function readSwap(r: AbiReader): SwapOut {
  const s: SwapOut = {
    feeIn: r.u64(),
    swapIn: r.u64(),
    output: r.u64(),
    feeOut: r.u64(),
    userReceives: r.u64(),
    daoCut: r.u64(),
    creatorCut: r.u64(),
    xNew: r.i128(),
    yNew: r.i128(),
    priceNew: r.i128(),
  };
  if (r.bool()) s.guard = { owedYes: r.u64(), owedNo: r.u64(), postVault: r.u64() };
  return s;
}

function readPremium(r: AbiReader): PremiumBreakdown {
  return {
    poolCost: r.u64(),
    pathLoading: r.u64(),
    margin: r.u64(),
    fee: r.u64(),
    event: r.u64(),
    gas: r.u64(),
    total: r.u64(),
  };
}

function readClaimQuote(r: AbiReader): ClaimQuote {
  return {
    cover: r.u64(),
    tokens: r.u64(),
    amountIn: r.u64(),
    feeIn: r.u64(),
    swapIn: r.u64(),
    tokensOut: r.u64(),
    pBar: r.i128(),
    priceBefore: r.i128(),
    priceAfter: r.i128(),
    premium: readPremium(r),
    reserveContribution: r.i128(),
  };
}

const U64_MAX = (1n << 64n) - 1n;

export class AirbagEngine {
  constructor(private readonly x: RawExports) {
    const v = x.ab_abi_version();
    if (v !== ABI_VERSION) throw new Error(`airbag_wasm ABI ${v}, SDK expects ${ABI_VERSION}`);
  }

  /** Raw call: input bytes to `ab_<op>`, output bytes back (throws WasmError on a non-zero status). */
  call(op: string, input: Uint8Array): Uint8Array {
    const f = this.x[`ab_${op}`] as ((len: number) => number) | undefined;
    if (typeof f !== 'function') throw new WasmError(op, 9203);
    const ptr = this.x.ab_in_reserve(input.length);
    new Uint8Array(this.x.memory.buffer, ptr, input.length).set(input);
    const status = f(input.length);
    if (status !== 0) throw new WasmError(op, status);
    const out = this.x.ab_out_ptr();
    return new Uint8Array(this.x.memory.buffer, out, this.x.ab_out_len()).slice();
  }

  /** Raw call returning the status instead of throwing (fixtures, probes). */
  tryCall(op: string, input: Uint8Array): { status: number; output: Uint8Array } {
    try {
      return { status: 0, output: this.call(op, input) };
    } catch (e) {
      if (e instanceof WasmError) return { status: e.code, output: new Uint8Array() };
      throw e;
    }
  }

  private run(op: string, w: AbiWriter): AbiReader {
    return new AbiReader(this.call(op, w.finish()));
  }

  // ------------------------------------------------------------ pm-AMM replica

  /** The program's `swap` at `now` on the Market image; returns the result and the new image. */
  swap(market: Uint8Array, now: bigint, dir: SwapDirection, amountIn: bigint, minOutput = 0n, guards?: SwapGuards) {
    const w = new AbiWriter().blob(market).i64(now).u8(dir).u64(amountIn).u64(minOutput);
    writeGuards(w, guards);
    const r = this.run('swap', w);
    return { swap: readSwap(r), market: r.blob() };
  }

  accrue(market: Uint8Array, now: bigint) {
    const r = this.run('accrue', new AbiWriter().blob(market).i64(now));
    return { yesReleased: r.i128(), noReleased: r.i128(), isNoop: r.bool(), market: r.blob() };
  }

  deposit(market: Uint8Array, lp: Uint8Array | null, now: bigint, amount: bigint) {
    const w = new AbiWriter().blob(market);
    if (lp) w.bool(true).blob(lp);
    else w.bool(false);
    const r = this.run('deposit', w.i64(now).u64(amount));
    return { newShares: r.i128(), excessYes: r.u64(), excessNo: r.u64(), market: r.blob(), lp: r.blob() };
  }

  withdraw(market: Uint8Array, lp: Uint8Array, now: bigint, sharesBits: bigint) {
    const r = this.run('withdraw', new AbiWriter().blob(market).bool(true).blob(lp).i64(now).u128(sharesBits));
    return {
      yesMinted: r.u64(),
      noMinted: r.u64(),
      pendingYes: r.i128(),
      pendingNo: r.i128(),
      closesPosition: r.bool(),
      market: r.blob(),
      lp: r.blob(),
    };
  }

  claimLpResiduals(market: Uint8Array, lp: Uint8Array, now: bigint) {
    const r = this.run('claim_lp_residuals', new AbiWriter().blob(market).bool(true).blob(lp).i64(now));
    return { yes: r.u64(), no: r.u64(), market: r.blob(), lp: r.blob() };
  }

  resolve(market: Uint8Array, now: bigint, yesWins: boolean): Uint8Array {
    return this.run('resolve', new AbiWriter().blob(market).i64(now).bool(yesWins)).blob();
  }

  claimWinningsPayout(market: Uint8Array, userYes: bigint, userNo: bigint, vault: bigint): bigint {
    return this.run('claim_winnings_payout', new AbiWriter().blob(market).u64(userYes).u64(userNo).u64(vault)).u64();
  }

  feeOf(amount: bigint): bigint {
    return this.run('fee_of', new AbiWriter().u64(amount)).u64();
  }

  // ------------------------------------------------------------ fresh quotes

  /** LUT spot price at `now` (accrual replayed). */
  spotPriceLut(market: Uint8Array, now: bigint): Fx {
    return this.run('spot_price_lut', new AbiWriter().blob(market).i64(now)).i128();
  }

  /** Smallest exact-in amount whose output reaches `want` (the pm-AMM is exact-in only). */
  quoteExactOut(market: Uint8Array, now: bigint, dir: SwapDirection, want: bigint, guards?: SwapGuards, maxIn = U64_MAX) {
    const w = new AbiWriter().blob(market).i64(now).u8(dir).u64(want);
    writeGuards(w, guards);
    const r = this.run('quote_exact_out', w.u64(maxIn));
    return { amountIn: r.u64(), swap: readSwap(r), avgFill: r.i128(), priceBefore: r.i128() };
  }

  /** The vault's fee-free YES↔NO re-anchor toward `target` (largest non-crossing trade). */
  reanchorExact(market: Uint8Array, now: bigint, target: Fx, guards?: SwapGuards, maxIn = U64_MAX) {
    const w = new AbiWriter().blob(market).i64(now).i128(target);
    writeGuards(w, guards);
    const r = this.run('reanchor_exact', w.u64(maxIn));
    const d = r.u8();
    const amountIn = r.u64();
    const swap = r.bool() ? readSwap(r) : undefined;
    return {
      direction: d === 255 ? undefined : (d as SwapDirection),
      amountIn,
      swap,
      priceBefore: r.i128(),
      priceAfter: r.i128(),
    };
  }

  /** `airbag_math::claim_quote_floored` (pFloor = 0 gives the unfloored quote). */
  claimQuoteFloored(
    market: Uint8Array,
    now: bigint,
    cover: bigint,
    params: PremiumParams,
    pFloor: Fx,
    guards?: SwapGuards,
    maxIn = U64_MAX,
  ): ClaimQuote {
    const w = new AbiWriter().blob(market).i64(now).u64(cover);
    writeParams(w, params);
    w.i128(pFloor);
    writeGuards(w, guards);
    return readClaimQuote(this.run('claim_quote_floored', w.u64(maxIn)));
  }

  claimPremiumFloored(cover: bigint, pBar: Fx, pFloor: Fx, params: PremiumParams): PremiumBreakdown {
    const w = new AbiWriter().u64(cover).i128(pBar).i128(pFloor);
    writeParams(w, params);
    return readPremium(this.run('claim_premium_floored', w));
  }

  /** The program's premium parameters from table/config units (fee rate 1/49 rounded up). */
  premiumParams(pathMultE4: number, marginBps: number, eventBps: number, gasUsdc: bigint): PremiumParams {
    const r = this.run('premium_params', new AbiWriter().u16(pathMultE4).u16(marginBps).u16(eventBps).u64(gasUsdc));
    return { pathMultiplier: r.i128(), margin: r.i128(), feeRate: r.i128(), eventAddon: r.i128(), gas: r.u64() };
  }

  /** The program's `buy_cost` for an executed fill (airbag_guard::pricing::buy_cost). */
  buyCost(cover: bigint, amountIn: bigint, tokensOut: bigint, dstar: Fx, params: PremiumParams) {
    const w = new AbiWriter().u64(cover).u64(amountIn).u64(tokensOut).i128(dstar);
    writeParams(w, params);
    const r = this.run('buy_cost', w);
    return {
      feeIn: r.u64(),
      swapIn: r.u64(),
      pBar: r.i128(),
      pFloor: r.i128(),
      premium: readPremium(r),
      total: r.u64(),
      loading: r.u64(),
    };
  }

  /** The complete `buy_claim` pricing path (gate D*, bands, floored quote, replica fill, `buy_cost`). */
  buyQuote(i: BuyQuoteInput): BuyQuote {
    const w = new AbiWriter().blob(i.market);
    writeGuards(w, i.guards);
    w.i64(i.now).i64(i.endTs).u64(i.cover).u8(i.direction).i64(i.barrierE8).i64(i.price).i32(i.exponent);
    w.u128(i.varBits).u16(i.pathMultE4).i128(i.dstar).u16(i.anchorSmileE4).u16(i.marginBps).u16(i.eventBps).u64(i.gasUsdc);
    w.u16(i.maxDzE4).u64(i.minDstarBps).u64(i.maxDstarBps).u64(i.maxIn ?? U64_MAX);
    const r = this.run('buy_quote', w);
    return {
      dstar: r.i128(),
      dstarBps: r.u64(),
      anchorZ: r.i128(),
      poolZ: r.i128(),
      inSalesBand: r.bool(),
      inPoolBand: r.bool(),
      quote: readClaimQuote(r),
      swap: readSwap(r),
      maxPremium: r.u64(),
      loading: r.u64(),
    };
  }

  // ------------------------------------------------------------ pool helpers

  lEff(lZero: Fx, tauSecs: bigint): Fx {
    return this.run('l_eff', new AbiWriter().i128(lZero).i64(tauSecs)).i128();
  }
  reservesFromPrice(p: Fx, l: Fx): { x: Fx; y: Fx } {
    const r = this.run('reserves_from_price', new AbiWriter().i128(p).i128(l));
    return { x: r.i128(), y: r.i128() };
  }
  priceFromReserves(x: Fx, y: Fx, l: Fx): Fx {
    return this.run('price_from_reserves', new AbiWriter().i128(x).i128(y).i128(l)).i128();
  }
  poolValue(p: Fx, l: Fx): Fx {
    return this.run('pool_value', new AbiWriter().i128(p).i128(l)).i128();
  }
  /** The vault's on-chain pool value at `now` (USDC base units). */
  poolValueNow(market: Uint8Array, now: bigint): bigint {
    return this.run('pool_value_now', new AbiWriter().blob(market).i64(now)).u64();
  }
  ownPoolValue(value: bigint, sharesBits: bigint, totalBits: bigint): bigint {
    return this.run('own_pool_value', new AbiWriter().u64(value).u128(sharesBits).u128(totalBits)).u64();
  }
  /** The pool's z and LUT price from stored reserves (the buy gate's view). */
  poolState(market: Uint8Array): { poolZ: Fx; poolPrice: Fx } {
    const r = this.run('pool_state', new AbiWriter().blob(market));
    return { poolZ: r.i128(), poolPrice: r.i128() };
  }
  manipulationCost(pFrom: Fx, pTo: Fx, l: Fx): Fx {
    return this.run('manipulation_cost', new AbiWriter().i128(pFrom).i128(pTo).i128(l)).i128();
  }

  // ------------------------------------------------------------ prices

  /** kind: digitalBelow, digitalAbove (σ_eff), touchDown, touchUp (σ); `lut` uses the pm-AMM's LUT Φ. */
  price(kind: 'digitalBelow' | 'digitalAbove' | 'touchDown' | 'touchUp', s: Fx, b: Fx, sigma: Fx, tauSecs: bigint, lut = false): Fx {
    const base = { digitalBelow: 0, digitalAbove: 1, touchDown: 4, touchUp: 5 }[kind];
    const tag = base + (lut ? 2 : 0);
    return this.run('price', new AbiWriter().u8(tag).i128(s).i128(b).i128(sigma).i64(tauSecs)).i128();
  }
  marketTouchOdds(pPool: Fx, m: Fx): Fx {
    return this.run('market_touch_odds', new AbiWriter().i128(pPool).i128(m)).i128();
  }
  normal(kind: 'cdf' | 'pdf' | 'invCdf' | 'cdfLut' | 'pdfLut' | 'anchorZ', x: Fx): Fx {
    const tag = { cdf: 0, pdf: 1, invCdf: 2, cdfLut: 3, pdfLut: 4, anchorZ: 5 }[kind];
    return this.run('normal', new AbiWriter().u8(tag).i128(x)).i128();
  }
  /** The buy gate's D* exactly as `buy_claim` computes it. */
  gateDstar(direction: 0 | 1, price: bigint, exponent: number, barrierE8: bigint, varBits: bigint, smileE4: number, tauSecs: bigint) {
    const r = this.run(
      'gate_dstar',
      new AbiWriter().u8(direction).i64(price).i32(exponent).i64(barrierE8).u128(varBits).u16(smileE4).i64(tauSecs),
    );
    return { dstar: r.i128(), dstarBps: r.u64(), anchorZ: r.i128(), spotE8: r.i128(), distanceBps: r.u64() };
  }
  /**
   * The format-v2 table keys exactly as `buy_claim`, `seed_rung` and `reanchor` compute
   * them (docs/TABLES.md V2.4): k × 1e4 = ⌊|ln(S/B)|·1e4 / (σ̂·√(τ/year))⌋ and the ends
   * with the print moved ±`kMarginLpBps` of log-price (u64::MAX when it does not fit).
   */
  tableKeys(price: bigint, exponent: number, barrierE8: bigint, varBits: bigint, tauSecs: bigint, kMarginLpBps: number): { kE4: bigint; kLoE4: bigint; kHiE4: bigint } {
    const r = this.run('table_keys', new AbiWriter().i64(price).i32(exponent).i64(barrierE8).u128(varBits).i64(tauSecs).u16(kMarginLpBps));
    return { kE4: r.u64(), kLoE4: r.u64(), kHiE4: r.u64() };
  }
  /**
   * The buy gate's up-smile refusal (docs/TABLES.md V2.15, `SmileNotMonotone`): true when an
   * up rung's premium smile `sMaxE4` puts it where a larger smile could lower D*
   * (v̂·s² ≥ k_lo, a safety factor 2 on v̂·s² > 2k); always false for a down rung. Same keys
   * and σ̂ as `tableKeys`; `seed_rung` refuses the same way, `reanchor` does not.
   */
  upSmileRefused(
    direction: 0 | 1,
    price: bigint,
    exponent: number,
    barrierE8: bigint,
    varBits: bigint,
    tauSecs: bigint,
    kMarginLpBps: number,
    sMaxE4: number,
  ): boolean {
    const w = new AbiWriter().u8(direction).i64(price).i32(exponent).i64(barrierE8).u128(varBits).i64(tauSecs).u16(kMarginLpBps).u16(sMaxE4);
    return this.run('up_smile_refused', w).bool();
  }
  /**
   * The buy gate's premium entry (docs/TABLES.md V2.19 S1, V2.20, `airbag_guard::pricing::premium_entry`):
   * from the frozen class's `table_entry` and, when `premiumAltClass` applies, the to-Monday one:
   * the premium's M (the larger m) and loading floor `dstar` = ⌈max m·D* / M⌉ (exact, in the
   * premium's fixed point), so the premium is the dearer of the two entries' own; whether the
   * to-Monday entry set M (`altM`) and the floor (`altFloor`); `smileE4` the smile of the entry
   * with the larger floor; the up refusal at the larger s; and the D* of each entry (the sales
   * band must hold for both).
   */
  premiumEntry(
    direction: 0 | 1,
    price: bigint,
    exponent: number,
    barrierE8: bigint,
    varBits: bigint,
    tauSecs: bigint,
    kMarginLpBps: number,
    frozen: { pathMultE4: number; smileE4: number },
    alt: { pathMultE4: number; smileE4: number } | null,
  ): { altM: boolean; altFloor: boolean; pathMultE4: number; smileE4: number; refused: boolean; dstar: Fx; dstarBps: bigint; dstarFrozen: Fx; dstarAlt: Fx | null } {
    const w = new AbiWriter().u8(direction).i64(price).i32(exponent).i64(barrierE8).u128(varBits).i64(tauSecs).u16(kMarginLpBps);
    w.u16(frozen.pathMultE4).u16(frozen.smileE4).u8(alt ? 1 : 0).u16(alt?.pathMultE4 ?? 0).u16(alt?.smileE4 ?? 0);
    const r = this.run('premium_entry', w);
    const altM = r.bool();
    const altFloor = r.bool();
    const pathMultE4 = r.u16();
    const smileE4 = r.u16();
    const refused = r.bool();
    const dstar = r.i128();
    const dstarBps = r.u64();
    const dstarFrozen = r.i128();
    const dstarAlt = r.i128();
    return { altM, altFloor, pathMultE4, smileE4, refused, dstar, dstarBps, dstarFrozen, dstarAlt: alt ? dstarAlt : null };
  }
  /** |B/S − 1| in bps, from a print (pyth::price_e8 + distance_bps); display only (format v2 keys the tables by k). */
  distance(price: bigint, exponent: number, barrierE8: bigint): { spotE8: bigint; distanceBps: bigint } {
    const r = this.run('distance', new AbiWriter().i64(price).i32(exponent).i64(barrierE8));
    return { spotE8: r.i128(), distanceBps: r.u64() };
  }

  // ------------------------------------------------------------ volatility

  /** The sampler's on-chain EWMA step (var bits in, var bits out). */
  ewmaUpdate(varBits: bigint, sPrev: bigint, sNow: bigint, dtSecs: bigint, halfLifeSecs: bigint): bigint {
    return this.run('ewma_update', new AbiWriter().u128(varBits).i64(sPrev).i64(sNow).i64(dtSecs).i64(halfLifeSecs)).u128();
  }
  ewmaVarianceUpdate(varPrev: Fx, sPrev: Fx, sNow: Fx, dtSecs: bigint, halfLifeSecs: bigint): Fx {
    return this.run(
      'ewma_variance_update',
      new AbiWriter().i128(varPrev).i128(sPrev).i128(sNow).i64(dtSecs).i64(halfLifeSecs),
    ).i128();
  }
  /** |log return| in σ units (the 4σ breaker). */
  returnSigmas(sPrev: bigint, sNow: bigint, dtSecs: bigint, varBits: bigint): Fx {
    return this.run('return_sigmas', new AbiWriter().i64(sPrev).i64(sNow).i64(dtSecs).u128(varBits)).i128();
  }
  sigmaEff(varBits: bigint, smileE4: number): Fx {
    return this.run('sigma_eff', new AbiWriter().u128(varBits).u16(smileE4)).i128();
  }
  varBitsFromSigmaBps(sigmaBps: bigint): bigint {
    return this.run('var_bits_from_sigma_bps', new AbiWriter().u64(sigmaBps)).u128();
  }
}
