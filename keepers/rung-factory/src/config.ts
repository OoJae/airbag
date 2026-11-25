/**
 * The factory's schedule config: a preset (FINDINGS_v2 setups) plus overrides,
 * read from the `factory` section of the keeper JSON or from a separate schedule
 * file (`--schedule file.json` / `AIRBAG_SCHEDULE`). See config/*.json.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AssetSymbol } from '@airbag/sdk';

import { type FactoryOptions, defaultFactoryOptions } from './factory.js';
import { PRESETS, type Preset, type ProductSpec } from './presets.js';

export interface ScheduleFile {
  preset?: string;
  products?: ProductSpec[];
  seedUsd?: Record<string, number>;
  roundUsd?: Partial<Record<AssetSymbol, number>>;
  sigmaOverride?: Partial<Record<AssetSymbol, number>>;
  minRemainingS?: number;
  seedBandFrac?: number;
  freshPrintS?: number;
  reanchor?: Partial<FactoryOptions['reanchor']>;
  reanchorBudget?: Partial<FactoryOptions['reanchorBudget']>;
  dryPowder?: Partial<FactoryOptions['dryPowder']>;
  accrue?: Partial<FactoryOptions['accrue']>;
  events?: { iso: string; assets: AssetSymbol[]; label: string }[];
  sweep?: Partial<FactoryOptions['sweep']>;
  breakers?: boolean;
  vol?: Partial<FactoryOptions['vol']>;
  create?: boolean;
  tickMs?: number;
}

export function presetNamed(name: string): Preset {
  const p = PRESETS[name];
  if (!p) throw new Error(`unknown preset "${name}" (${Object.keys(PRESETS).join(', ')})`);
  return structuredClone(p);
}

/** Merges a schedule (and an optional preset name from the CLI/env) into factory options. */
export function factoryOptions(sched: ScheduleFile, presetOverride?: string): FactoryOptions {
  const preset = presetNamed(presetOverride ?? sched.preset ?? 'recoverable-first');
  if (sched.products) preset.products = sched.products;
  for (const [id, usd] of Object.entries(sched.seedUsd ?? {})) {
    const p = preset.products.find((x) => x.id === id);
    if (!p) throw new Error(`seedUsd: no product "${id}"`);
    p.seedUsd = usd;
  }
  for (const p of preset.products) {
    if (p.seedUsd > preset.maxSeedPerRungUsd) throw new Error(`product ${p.id}: seed $${p.seedUsd} above the $${preset.maxSeedPerRungUsd} per-rung cap (FINDINGS_v2 §1.5)`);
    if (!p.k.length || p.k.some((k) => !(k > 0))) throw new Error(`product ${p.id}: k must be positive`);
  }
  const o = defaultFactoryOptions(preset);
  for (const [a, usd] of Object.entries(sched.roundUsd ?? {})) o.roundE8[a as AssetSymbol] = BigInt(Math.round((usd as number) * 1e8));
  o.sigmaOverride = { ...(sched.sigmaOverride ?? {}) };
  if (sched.minRemainingS !== undefined) o.minRemainingS = BigInt(sched.minRemainingS);
  if (sched.seedBandFrac !== undefined) o.seedBandFrac = sched.seedBandFrac;
  if (sched.freshPrintS !== undefined) o.freshPrintS = BigInt(sched.freshPrintS);
  o.reanchor = { ...o.reanchor, ...(sched.reanchor ?? {}) };
  o.reanchorBudget = { ...o.reanchorBudget, ...(sched.reanchorBudget ?? {}) };
  const b = o.reanchorBudget;
  for (const k of ['windowS', 'maxTxPerRung', 'maxCuPerRung', 'maxFeeLamportsPerRung', 'maxFeeLamportsTotal', 'crashMult'] as const) {
    if (!(Number(b[k]) > 0)) throw new Error(`reanchorBudget.${k} must be positive`);
  }
  o.dryPowder = { ...o.dryPowder, ...(sched.dryPowder ?? {}) };
  o.accrue = { ...o.accrue, ...(sched.accrue ?? {}) };
  o.events = (sched.events ?? []).map((e) => ({ ts: BigInt(Math.floor(Date.parse(e.iso) / 1000)), assets: e.assets, label: e.label }));
  o.sweep = { ...o.sweep, ...(sched.sweep ?? {}) };
  if (sched.breakers !== undefined) o.breakers = sched.breakers;
  o.vol = { ...o.vol, ...(sched.vol ?? {}) };
  if (sched.create !== undefined) o.create = sched.create;
  if (sched.tickMs !== undefined) o.tickMs = sched.tickMs;
  return o;
}

export function readSchedule(path: string): ScheduleFile {
  return JSON.parse(readFileSync(resolve(path), 'utf8')) as ScheduleFile;
}
