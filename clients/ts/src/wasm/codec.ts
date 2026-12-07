/**
 * Little-endian byte codec of the airbag_wasm ABI (crates/airbag_wasm/src/codec.rs).
 * Integers wider than 32 bits are bigint; I80F48 values travel as their raw i128 bits.
 */

export class AbiWriter {
  private buf = new Uint8Array(256);
  private view = new DataView(this.buf.buffer);
  private len = 0;

  private ensure(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  u8(v: number): this {
    this.ensure(1);
    this.view.setUint8(this.len, v);
    this.len += 1;
    return this;
  }
  bool(v: boolean): this {
    return this.u8(v ? 1 : 0);
  }
  u16(v: number): this {
    this.ensure(2);
    this.view.setUint16(this.len, v, true);
    this.len += 2;
    return this;
  }
  i32(v: number): this {
    this.ensure(4);
    this.view.setInt32(this.len, v, true);
    this.len += 4;
    return this;
  }
  u32(v: number): this {
    this.ensure(4);
    this.view.setUint32(this.len, v, true);
    this.len += 4;
    return this;
  }
  u64(v: bigint | number): this {
    this.ensure(8);
    this.view.setBigUint64(this.len, BigInt(v), true);
    this.len += 8;
    return this;
  }
  i64(v: bigint | number): this {
    this.ensure(8);
    this.view.setBigInt64(this.len, BigInt(v), true);
    this.len += 8;
    return this;
  }
  u128(v: bigint): this {
    const x = BigInt.asUintN(128, v);
    return this.u64(x & 0xffff_ffff_ffff_ffffn).u64(x >> 64n);
  }
  i128(v: bigint): this {
    return this.u128(BigInt.asUintN(128, v));
  }
  bytes(b: Uint8Array): this {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
    return this;
  }
  /** u32 length prefix + bytes. */
  blob(b: Uint8Array): this {
    return this.u32(b.length).bytes(b);
  }
  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

export class AbiReader {
  private readonly view: DataView;
  private o = 0;
  constructor(private readonly b: Uint8Array) {
    this.view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  u8(): number {
    return this.view.getUint8(this.o++);
  }
  bool(): boolean {
    return this.u8() !== 0;
  }
  u16(): number {
    const v = this.view.getUint16(this.o, true);
    this.o += 2;
    return v;
  }
  u64(): bigint {
    const v = this.view.getBigUint64(this.o, true);
    this.o += 8;
    return v;
  }
  i64(): bigint {
    const v = this.view.getBigInt64(this.o, true);
    this.o += 8;
    return v;
  }
  u128(): bigint {
    const lo = this.u64();
    const hi = this.u64();
    return (hi << 64n) | lo;
  }
  i128(): bigint {
    return BigInt.asIntN(128, this.u128());
  }
  blob(): Uint8Array {
    const n = this.view.getUint32(this.o, true);
    this.o += 4;
    const out = this.b.slice(this.o, this.o + n);
    this.o += n;
    return out;
  }
  get remaining(): number {
    return this.b.length - this.o;
  }
}

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

export function bytesToHex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}
