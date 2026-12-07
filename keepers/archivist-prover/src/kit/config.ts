/**
 * Keeper configuration: defaults < JSON file < environment < command line.
 *
 * Every keeper reads the same `KitConfig` (cluster, RPC, program ids, keys,
 * state dir, price sources, metrics) plus its own JSON section (`archivist`,
 * `factory`). The environment variables are listed in keepers/README.md.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { type Address, address } from '@solana/kit';
import { ASSET, type AirbagIds, type AssetSymbol, type DeploymentManifest, PLACEHOLDER_IDS, USDC_MINT, parseDeploymentManifest } from '@airbag/sdk';

import { type CloseoutPolicy, DEFAULT_CLOSEOUT } from './closeout.js';
import { type Cluster, DEFAULT_RPC, REAL_FUNDS_FLAG, parseCluster } from './cluster.js';
import type { LogLevel } from './log.js';

export interface PriceSourceConfig {
  /**
   * `AIRBAG_CITE_PRINT_ACCOUNTS=1` (devnet only, 2026-12-07): read the deployment manifest's
   * `printAccounts` (the pusher's Full PriceUpdateV2 accounts) as citable on-chain prints, as a mainnet
   * keeper reads Pyth's push accounts. Seeds and re-anchors then cite them instead of posting a copy,
   * which saves the post's confirmation (seed_rung takes a print at most 8 s old).
   */
  citePrintAccounts: boolean;
  /** Hermes key; optional. Without it the intake falls back to the ledger scrape. */
  hermesApiKey?: string;
  hermesUrl?: string;
  /** Use the Hermes SSE stream (when a key is set). */
  hermesStream: boolean;
  /** RPC of the cluster where Pyth posts happen (mainnet): scrape + push reads. */
  printRpcUrl: string;
  scrape: { enabled: boolean; everyS: number; limitPerProgram: number; delayMs: number };
  push: { enabled: boolean; everyS: number };
  /** Rule (c) / voided checkpoints (feature build only): a command printing a report as JSON. */
  chainlink: { enabled: boolean; reportCmd?: string };
  /** Alarm when no Full print for an asset is younger than this (PLAN: 15 s). */
  alarmGapS: number;
  /**
   * `AIRBAG_PRINT_SOURCE`: `hermes` (default) or `mirror`, the Hermes-free source that re-posts
   * mainnet's Pro push-feed prints (kit/mirror.ts; devnet only, docs/DEVNET.md §8).
   */
  source: PrintSourceMode;
  mirror: MirrorConfig;
}

export type PrintSourceMode = 'hermes' | 'mirror';

export interface MirrorConfig {
  /** `MAINNET_RPC_URL`: where the push feeds are read (default the public mainnet RPC, used gently). */
  rpcUrl: string;
  /** `MAINNET_WS_URL`: optional websocket for push-account changes (polls then drop to every 5 s). */
  wsUrl?: string;
  /** `AIRBAG_MIRROR_URL`: subscribe to a local relay (`airbag devnet pusher --source mirror` serves one) instead of reading mainnet. */
  relayUrl?: string;
  /** `AIRBAG_MIRROR_POLL_MS`: account poll interval without a websocket (default 1,000). */
  pollMs: number;
  /** `AIRBAG_MIRROR_MAX_RPS`: average mainnet requests per second (default 3). */
  maxRps: number;
}

export function parsePrintSource(v: string | undefined): PrintSourceMode {
  const s = (v ?? '').trim().toLowerCase();
  if (s === '' || s === 'hermes') return 'hermes';
  if (s === 'mirror') return 'mirror';
  throw new Error(`unknown AIRBAG_PRINT_SOURCE "${v}" (expected hermes or mirror)`);
}

export interface KitConfig {
  cluster: Cluster;
  /** `process.env.AIRBAG_CLUSTER` as set (the mainnet guard needs the env value itself). */
  envCluster: string | undefined;
  rpcUrl: string;
  ids: AirbagIds;
  /** The deployment's collateral mint (devnet: the team's test mint; mainnet/localnet: USDC). */
  usdcMint: Address;
  /** The deployment manifest (`AIRBAG_DEPLOYMENT`), when one is configured. */
  deployment?: DeploymentManifest;
  deploymentPath?: string;
  /** Tables version; undefined = the config's `active_tables_version`. */
  tablesVersion?: number;
  assets: AssetSymbol[];
  stateDir: string;
  dryRun: boolean;
  realFundsFlag: boolean;
  once: boolean;
  priorityFeeMicroLamports: bigint;
  metricsPort: number;
  metricsHost: string;
  logLevel: LogLevel;
  keys: { payer?: string; feePayer?: string; factory?: string; keeper?: string };
  prices: PriceSourceConfig;
  /** Lookup-table close-out of finished rungs (kit/closeout.ts). */
  closeout: CloseoutPolicy;
  /** The keeper's own JSON section, unparsed. */
  section: Record<string, unknown>;
  configPath?: string;
}

export interface CliArgs {
  command: string;
  flags: Record<string, string | true>;
  positional: string[];
}

/** `cmd --flag value --bool` → { command, flags }. */
export function parseArgs(argv: string[]): CliArgs {
  const flags: Record<string, string | true> = {};
  const positional: string[] = [];
  let command = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (v !== undefined) flags[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--') && !BOOL_FLAGS.has(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else if (!command) command = a;
    else positional.push(a);
  }
  return { command, flags, positional };
}

const BOOL_FLAGS = new Set(['dry-run', REAL_FUNDS_FLAG.slice(2), 'once', 'json', 'help', 'simulate', 'allow-local', 'write', 'no-metadata', 'keep', 'yes-mainnet', 'canary', 'reanchor', 'execute', 'cancel', 'no-tx']);

function num(v: unknown, d: number): number {
  if (v === undefined || v === null || v === '') return d;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${String(v)}`);
  return n;
}

function bool(v: unknown, d: boolean): boolean {
  if (v === undefined || v === null || v === '') return d;
  if (typeof v === 'boolean') return v;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

/** `AIRBAG_PROGRAM_IDS`: inline JSON `{"rungs","vault","claims"}` or a path to such a file. */
export function parseIds(v: unknown, baseDir = process.cwd()): AirbagIds {
  if (v === undefined || v === null || v === '') return PLACEHOLDER_IDS;
  let o: Record<string, string>;
  if (typeof v === 'string') {
    const s = v.trim();
    if (s.startsWith('{')) o = JSON.parse(s) as Record<string, string>;
    else {
      const p = isAbsolute(s) ? s : resolve(baseDir, s);
      if (!existsSync(p)) throw new Error(`AIRBAG_PROGRAM_IDS: no such file ${p}`);
      o = readJson(p) as Record<string, string>;
    }
  } else o = v as Record<string, string>;
  const pick = (k: string) => {
    const x = o[k] ?? o[`airbag_${k}`];
    if (!x) throw new Error(`program ids: missing "${k}"`);
    return address(x);
  };
  return { rungs: pick('rungs'), vault: pick('vault'), claims: pick('claims') };
}

/** Reads and validates a deployment manifest file (`AIRBAG_DEPLOYMENT`; @airbag/sdk `parseDeploymentManifest`). */
export function readDeploymentFile(path: string): DeploymentManifest {
  if (!existsSync(path)) throw new Error(`AIRBAG_DEPLOYMENT: no such file ${path}`);
  try {
    return parseDeploymentManifest(readJson(path));
  } catch (e) {
    throw new Error(`AIRBAG_DEPLOYMENT ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Program ids and collateral mint, in order: the environment (AIRBAG_PROGRAM_IDS,
 * AIRBAG_USDC_MINT), the deployment manifest, the JSON file, the defaults (the Airbag
 * ids, mainnet USDC). An environment value that contradicts the manifest is refused:
 * a keeper must never sign against one deployment's accounts with another's mint.
 */
export function resolveDeployment(
  m: DeploymentManifest | undefined,
  env: { programIds?: string; usdcMint?: string },
  file: { programIds?: unknown; usdcMint?: string },
  baseDir: string,
): { ids: AirbagIds; usdcMint: Address } {
  const envIds = env.programIds ? parseIds(env.programIds, baseDir) : undefined;
  const envMint = env.usdcMint ? address(env.usdcMint) : undefined;
  if (m?.programs && envIds && (envIds.rungs !== m.programs.rungs || envIds.vault !== m.programs.vault || envIds.claims !== m.programs.claims)) {
    throw new Error('AIRBAG_PROGRAM_IDS contradicts the deployment manifest (AIRBAG_DEPLOYMENT): unset one of them');
  }
  if (m?.usdcMint && envMint && envMint !== m.usdcMint) {
    throw new Error(`AIRBAG_USDC_MINT ${envMint} contradicts the deployment manifest's usdcMint ${m.usdcMint}: unset one of them`);
  }
  const ids = envIds ?? m?.programs ?? parseIds(file.programIds, baseDir);
  const usdcMint = envMint ?? m?.usdcMint ?? address(file.usdcMint ?? USDC_MINT);
  return { ids, usdcMint };
}

export function parseAssets(v: unknown, d: AssetSymbol[]): AssetSymbol[] {
  if (v === undefined || v === null || v === '') return d;
  const list = Array.isArray(v) ? v.map(String) : String(v).split(',');
  return list.map((s) => {
    const a = s.trim().toUpperCase();
    if (!(a in ASSET)) throw new Error(`unknown asset ${s} (BTC, SOL, ETH)`);
    return a as AssetSymbol;
  });
}

export interface LoadOptions {
  argv?: string[];
  env?: Record<string, string | undefined>;
  /** Name of the keeper's JSON section (`archivist`, `factory`). */
  section: string;
  /** Env var naming the JSON config file (default AIRBAG_CONFIG). */
  configEnv?: string;
  defaultStateDir: string;
}

/** Builds the config. Throws on malformed values; the mainnet guard runs later (`assertMayAct`). */
export function loadConfig(o: LoadOptions): { cfg: KitConfig; args: CliArgs } {
  const env = o.env ?? process.env;
  const args = parseArgs(o.argv ?? process.argv.slice(2));
  const f = args.flags;
  const configPath = (f.config as string | undefined) ?? env[o.configEnv ?? 'AIRBAG_CONFIG'];
  const file = configPath ? readJson(resolve(configPath)) : {};
  const fileDir = configPath ? resolve(configPath, '..') : process.cwd();
  const j = (k: string): unknown => file[k];

  const deploymentRaw = (f.deployment as string | undefined) ?? env.AIRBAG_DEPLOYMENT ?? (j('deployment') as string | undefined);
  const deploymentPath = deploymentRaw ? (isAbsolute(deploymentRaw) ? deploymentRaw : resolve(f.deployment || env.AIRBAG_DEPLOYMENT ? process.cwd() : fileDir, deploymentRaw)) : undefined;
  const deployment = deploymentPath ? readDeploymentFile(deploymentPath) : undefined;
  const cluster = parseCluster((f.cluster as string | undefined) ?? env.AIRBAG_CLUSTER ?? (j('cluster') as string | undefined)) ?? deployment?.cluster ?? 'localnet';
  if (deployment && deployment.cluster !== cluster) throw new Error(`AIRBAG_DEPLOYMENT is the ${deployment.cluster} manifest but the cluster is ${cluster}`);
  const rpcUrl = (f.rpc as string | undefined) ?? env.AIRBAG_RPC_URL ?? (j('rpcUrl') as string | undefined) ?? DEFAULT_RPC[cluster];
  const prices = (j('prices') ?? {}) as Record<string, unknown>;
  const scrape = (prices.scrape ?? {}) as Record<string, unknown>;
  const push = (prices.push ?? {}) as Record<string, unknown>;
  const chainlink = (prices.chainlink ?? {}) as Record<string, unknown>;
  const mirrorJ = (prices.mirror ?? {}) as Record<string, unknown>;
  const printSource = parsePrintSource(env.AIRBAG_PRINT_SOURCE ?? (prices.source as string | undefined));
  // mainnet keepers cite the push accounts directly and need Hermes for exact seconds: unchanged
  if (printSource === 'mirror' && cluster === 'mainnet') throw new Error('AIRBAG_PRINT_SOURCE=mirror is for devnet only: on mainnet the keepers use Hermes and cite the push accounts directly (docs/DEVNET.md §8)');
  const closeoutJ = (j('closeout') ?? {}) as Record<string, unknown>;
  const keysJ = (j('keys') ?? {}) as Record<string, string | undefined>;
  const stateDir = resolve((f['state-dir'] as string | undefined) ?? env.AIRBAG_STATE_DIR ?? (j('stateDir') as string | undefined) ?? o.defaultStateDir);
  const rel = (p: string | undefined) => (p ? (isAbsolute(p) ? p : resolve(fileDir, p)) : undefined);

  const cfg: KitConfig = {
    cluster,
    envCluster: env.AIRBAG_CLUSTER,
    rpcUrl,
    ...resolveDeployment(deployment, { programIds: env.AIRBAG_PROGRAM_IDS, usdcMint: env.AIRBAG_USDC_MINT }, { programIds: j('programIds'), usdcMint: j('usdcMint') as string | undefined }, fileDir),
    deployment,
    deploymentPath,
    tablesVersion: env.AIRBAG_TABLES_VERSION ? num(env.AIRBAG_TABLES_VERSION, 1) : (j('tablesVersion') as number | undefined),
    assets: parseAssets(env.AIRBAG_ASSETS ?? j('assets'), ['BTC', 'SOL']),
    stateDir,
    dryRun: f['dry-run'] === true || bool(env.AIRBAG_DRY_RUN, false),
    realFundsFlag: f[REAL_FUNDS_FLAG.slice(2)] === true,
    once: f.once === true || args.command === 'once',
    priorityFeeMicroLamports: BigInt(env.AIRBAG_PRIORITY_FEE_MICROLAMPORTS ?? (j('priorityFeeMicroLamports') as number | undefined) ?? 0),
    metricsPort: num(f['metrics-port'] ?? env.AIRBAG_METRICS_PORT ?? j('metricsPort'), 0),
    metricsHost: (env.AIRBAG_METRICS_HOST ?? (j('metricsHost') as string | undefined) ?? '127.0.0.1') as string,
    logLevel: ((env.AIRBAG_LOG_LEVEL ?? j('logLevel') ?? 'info') as LogLevel),
    keys: {
      payer: rel(env.AIRBAG_KEYPAIR ?? keysJ.payer),
      feePayer: rel(env.AIRBAG_FEE_PAYER_KEYPAIR ?? keysJ.feePayer),
      factory: rel(env.AIRBAG_FACTORY_KEYPAIR ?? keysJ.factory),
      keeper: rel(env.AIRBAG_KEEPER_KEYPAIR ?? keysJ.keeper),
    },
    prices: {
      hermesApiKey: env.HERMES_API_KEY || undefined,
      hermesUrl: env.HERMES_URL ?? (prices.hermesUrl as string | undefined),
      hermesStream: bool(env.AIRBAG_HERMES_STREAM ?? prices.hermesStream, true),
      printRpcUrl: env.AIRBAG_PRINT_RPC_URL ?? (prices.printRpcUrl as string | undefined) ?? DEFAULT_RPC.mainnet,
      scrape: {
        // the mirror reads the same public mainnet RPC: the scrape stays off unless asked for
        enabled: bool(env.AIRBAG_SCRAPE ?? scrape.enabled, printSource !== 'mirror'),
        everyS: num(env.AIRBAG_SCRAPE_EVERY_S ?? scrape.everyS, 20),
        limitPerProgram: num(scrape.limitPerProgram, 8),
        delayMs: num(scrape.delayMs, 250),
      },
      push: { enabled: bool(env.AIRBAG_PUSH_READS ?? push.enabled, true), everyS: num(env.AIRBAG_PUSH_EVERY_S ?? push.everyS, 3) },
      chainlink: {
        enabled: bool(env.AIRBAG_CHAINLINK ?? chainlink.enabled, false),
        reportCmd: env.AIRBAG_CHAINLINK_REPORT_CMD ?? (chainlink.reportCmd as string | undefined),
      },
      alarmGapS: num(prices.alarmGapS, 15),
      source: printSource,
      citePrintAccounts: bool(env.AIRBAG_CITE_PRINT_ACCOUNTS, false),
      mirror: {
        rpcUrl: env.MAINNET_RPC_URL || (mirrorJ.rpcUrl as string | undefined) || DEFAULT_RPC.mainnet,
        wsUrl: env.MAINNET_WS_URL || (mirrorJ.wsUrl as string | undefined) || undefined,
        relayUrl: env.AIRBAG_MIRROR_URL || (mirrorJ.relayUrl as string | undefined) || undefined,
        pollMs: num(env.AIRBAG_MIRROR_POLL_MS ?? mirrorJ.pollMs, 1_000),
        maxRps: num(env.AIRBAG_MIRROR_MAX_RPS ?? mirrorJ.maxRps, 3),
      },
    },
    closeout: {
      enabled: bool(env.AIRBAG_ALT_CLOSEOUT ?? closeoutJ.enabled, DEFAULT_CLOSEOUT.enabled),
      idleS: num(env.AIRBAG_ALT_CLOSEOUT_IDLE_S ?? closeoutJ.idleS, DEFAULT_CLOSEOUT.idleS),
      everyS: num(env.AIRBAG_ALT_CLOSEOUT_EVERY_S ?? closeoutJ.everyS, DEFAULT_CLOSEOUT.everyS),
      maxPerPass: num(closeoutJ.maxPerPass, DEFAULT_CLOSEOUT.maxPerPass),
    },
    section: (file[o.section] ?? {}) as Record<string, unknown>,
    configPath,
  };
  return { cfg, args };
}
