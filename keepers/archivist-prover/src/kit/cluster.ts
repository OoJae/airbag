/**
 * Cluster selection and the real-funds guard shared by both keepers.
 *
 * A keeper ACTS (signs and sends) on mainnet only when BOTH hold:
 *  - the environment says so: `AIRBAG_CLUSTER=mainnet` (a JSON file or a CLI flag alone is not enough), and
 *  - the operator passed `--i-understand-real-funds` on the command line.
 * Independently of what the config claims, the RPC's genesis hash is checked
 * before the first send: a mainnet genesis behind a "localnet"/"devnet" config is
 * refused (a mis-pointed RPC URL must never move real funds). Dry runs only read,
 * so they are allowed everywhere.
 */
export type Cluster = 'localnet' | 'devnet' | 'mainnet';

export const CLUSTERS: readonly Cluster[] = ['localnet', 'devnet', 'mainnet'];

/**
 * Genesis hashes of the public clusters (`solana genesis-hash` against each
 * cluster; mainnet re-read from https://api.mainnet-beta.solana.com, see
 * keepers/README.md "Verification").
 */
export const GENESIS_HASH = {
  mainnet: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
} as const;

export const DEFAULT_RPC: Record<Cluster, string> = {
  localnet: 'http://127.0.0.1:8899',
  devnet: 'https://api.devnet.solana.com',
  mainnet: 'https://api.mainnet-beta.solana.com',
};

export const REAL_FUNDS_FLAG = '--i-understand-real-funds';

export class RealFundsRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RealFundsRefused';
  }
}

export function parseCluster(v: string | undefined): Cluster | undefined {
  if (v === undefined || v === '') return undefined;
  const s = v.toLowerCase();
  if (s === 'mainnet-beta') return 'mainnet';
  if (s === 'localhost' || s === 'local') return 'localnet';
  if ((CLUSTERS as readonly string[]).includes(s)) return s as Cluster;
  throw new Error(`unknown cluster "${v}" (expected localnet, devnet or mainnet)`);
}

export interface ActGuardInput {
  /** The resolved cluster (CLI > env > JSON > default). */
  cluster: Cluster;
  /** `process.env.AIRBAG_CLUSTER` exactly as set. */
  envCluster: string | undefined;
  /** `--i-understand-real-funds` was on the command line. */
  realFundsFlag: boolean;
  dryRun: boolean;
}

/** Throws unless this process may sign and send on `cluster` (config-level check). */
export function assertMayAct(i: ActGuardInput): void {
  if (i.dryRun) return;
  if (i.cluster !== 'mainnet') return;
  const env = parseCluster(i.envCluster);
  if (env !== 'mainnet' || !i.realFundsFlag) {
    throw new RealFundsRefused(
      `refusing to act on mainnet: set AIRBAG_CLUSTER=mainnet in the environment AND pass ${REAL_FUNDS_FLAG} ` +
        `(got AIRBAG_CLUSTER=${i.envCluster ?? '<unset>'}, flag ${i.realFundsFlag ? 'present' : 'absent'}); use --dry-run to only print the plan`,
    );
  }
}

/** Throws when the RPC's genesis hash contradicts the configured cluster (checked before the first send). */
export function assertGenesisMatches(cluster: Cluster, genesis: string, i: ActGuardInput): void {
  if (i.dryRun) return;
  if (genesis === GENESIS_HASH.mainnet && cluster !== 'mainnet') {
    throw new RealFundsRefused(`the RPC is mainnet (genesis ${genesis}) but the cluster is configured as ${cluster}: refusing to send`);
  }
  if (genesis === GENESIS_HASH.mainnet) assertMayAct({ ...i, cluster: 'mainnet' });
  if (cluster === 'mainnet' && genesis !== GENESIS_HASH.mainnet) {
    throw new RealFundsRefused(`configured for mainnet but the RPC genesis is ${genesis}`);
  }
  if (cluster === 'devnet' && genesis !== GENESIS_HASH.devnet) {
    throw new RealFundsRefused(`configured for devnet but the RPC genesis is ${genesis}`);
  }
}

/** Thrown when a keeper would start on devnet or mainnet without a Hermes key. */
export class HermesKeyRequired extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HermesKeyRequired';
  }
}

/** Keeper commands that run the price intake and act on it (`status`, `plan`, `archive` only read). */
export const HERMES_COMMANDS: readonly string[] = ['run', 'once'];

/**
 * The keepers need Hermes on devnet and on mainnet: the volatility sampler accepts only
 * the print published at exactly each 60 s grid point, and seeds, re-anchors and buys
 * need prints ≤ 8 s old. Neither the free ledger scrape nor the push feeds deliver that
 * (keepers/README.md "Findings"), and devnet's sponsored push feeds are hours to days
 * stale. Without a key the keeper would start, sample nothing and block every rung, so
 * it refuses to start instead. Localnet runs against the localnet oracle (any key).
 *
 * Devnet only: `AIRBAG_PRINT_SOURCE=mirror` (`printSource` 'mirror') starts without a key on
 * the Hermes-free mirror of mainnet's ~5 s Pro push prints (kit/mirror.ts). Seeds, buys,
 * proofs and fixings get fresh prints; the vol sampler still cannot (docs/DEVNET.md §8).
 * Mainnet is unchanged: it always needs the key.
 */
export function assertHermesKey(cluster: Cluster, apiKey: string | undefined, command: string, printSource: 'hermes' | 'mirror' = 'hermes'): void {
  if (cluster === 'localnet' || !HERMES_COMMANDS.includes(command)) return;
  if (cluster === 'devnet' && printSource === 'mirror') return;
  const k = apiKey?.trim();
  if (!k || k === 'localnet') {
    throw new HermesKeyRequired(
      `refusing to start on ${cluster} without HERMES_API_KEY${k === 'localnet' ? ' (the value "localnet" is the localnet oracle\'s placeholder)' : ''}. ` +
        `The keepers need Pyth Hermes on ${cluster}: the vol sampler needs the exact-second print at every 60 s grid point and seeds/buys need prints ≤ 8 s old` +
        `${cluster === 'devnet' ? "; devnet's sponsored push feeds are hours to days stale" : ''}. ` +
        'Set HERMES_API_KEY (a Pyth Hermes key, sent as Authorization: Bearer) in the environment; see docs/DEVNET.md "Hermes".' +
        (cluster === 'devnet'
          ? ' Without a key, set AIRBAG_PRINT_SOURCE=mirror to re-post mainnet\'s ~5 s Pyth Pro push prints instead (no exact-second prints: the vol sampler cannot run on them; docs/DEVNET.md §8).'
          : ''),
    );
  }
}
