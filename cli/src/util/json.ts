/** JSON with bigints as strings and byte arrays as hex. */
export function stringify(v: unknown, indent = 1): string {
  return JSON.stringify(
    v,
    (_k, x) => {
      if (typeof x === 'bigint') return x.toString();
      if (x instanceof Uint8Array) return Buffer.from(x).toString('hex');
      return x;
    },
    indent,
  );
}
