// The tables activation ETA (src/tables.ts) against programs/airbag_rungs/src/logic.rs
// `tables_eta` / `tables_activation_eta` (docs/TABLES.md V2.18, V2.19 S3/S4).
import { describe, expect, it } from 'vitest';

import { FIRST_TABLES_DELAY_S, tablesActivationEta, tablesEta } from '../src/index.js';

const H = 3_600n;
const MAINNET_TIMELOCK = 72n * H;

describe('tablesEta (update_tables)', () => {
  it('the first version waits min(timelock, 1 h): immediate on devnet, 1 h on mainnet', () => {
    expect(FIRST_TABLES_DELAY_S).toBe(3_600n);
    expect(tablesEta(0, 1_000n, 0n)).toBe(1_000n);
    expect(tablesEta(0, 1_000n, 600n)).toBe(1_600n);
    expect(tablesEta(0, 1_000n, H)).toBe(1_000n + H);
    expect(tablesEta(0, 1_000n, MAINNET_TIMELOCK)).toBe(1_000n + H);
    expect(tablesEta(0n, 1_000n, MAINNET_TIMELOCK)).toBe(1_000n + H);
  });

  it('every later version waits the full timelock', () => {
    expect(tablesEta(1, 1_000n, MAINNET_TIMELOCK)).toBe(1_000n + MAINNET_TIMELOCK);
    expect(tablesEta(7, 1_000n, 0n)).toBe(1_000n);
  });

  it('a negative timelock is refused (MathOverflow on chain)', () => {
    expect(() => tablesEta(1, 1_000n, -1n)).toThrow();
  });
});

describe('tablesActivationEta (activate_tables)', () => {
  it('while none is active: the stored ETA', () => {
    expect(tablesActivationEta(0, 5_000n, 1_000n, MAINNET_TIMELOCK)).toBe(5_000n);
  });

  it('once a version is active: at least staged_at + timelock (V2.18 no queued bypass, S4)', () => {
    // v2 staged before v1 activated: stored ETA staged + 1 h, effective staged + 72 h
    const staged = 1_000n;
    const stored = tablesEta(0, staged, MAINNET_TIMELOCK);
    expect(stored).toBe(staged + H);
    expect(tablesActivationEta(0, stored, staged, MAINNET_TIMELOCK)).toBe(staged + H);
    expect(tablesActivationEta(1, stored, staged, MAINNET_TIMELOCK)).toBe(staged + MAINNET_TIMELOCK);
    // staged after v1 activated: stored = effective
    const later = tablesEta(1, staged, MAINNET_TIMELOCK);
    expect(tablesActivationEta(1, later, staged, MAINNET_TIMELOCK)).toBe(later);
    // a stored ETA above the floor wins
    expect(tablesActivationEta(1, staged + 100n * H, staged, MAINNET_TIMELOCK)).toBe(staged + 100n * H);
    // devnet (timelock 0): immediate either way
    expect(tablesActivationEta(1, staged, staged, 0n)).toBe(staged);
  });
});
