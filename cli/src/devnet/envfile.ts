/**
 * `scripts/devnet/.env.devnet`: the keepers' and the indexer's devnet environment,
 * written by `airbag devnet bootstrap` / `airbag devnet env` from the role keys and the
 * manifest (git-ignored by the root `.env.*` rule; it holds key *paths*, never key
 * bytes). HERMES_API_KEY is never written by the CLI: a value already in the file is
 * kept, otherwise it is read from the shell when the keepers start.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DEVNET_DIR, repo } from '../util/paths.js';
import { keyFile } from './keys.js';

export const DEVNET_ENV = join(DEVNET_DIR, '.env.devnet');

/** The mirror's settings an operator may add to the file; `airbag devnet env` keeps them (docs/DEVNET.md §8). */
export const MIRROR_ENV_KEYS = ['AIRBAG_PRINT_SOURCE', 'AIRBAG_MIRROR_URL', 'MAINNET_RPC_URL', 'MAINNET_WS_URL'] as const;

export function devnetEnvLines(o: { keysDir: string; manifestPath: string; rpcUrl: string; stateDir?: string; hermesApiKey?: string; teamWallets?: string[]; mirror?: Partial<Record<(typeof MIRROR_ENV_KEYS)[number], string>> }): string[] {
  const k = (r: Parameters<typeof keyFile>[1]) => resolve(keyFile(o.keysDir, r));
  return [
    '# Written by `airbag devnet bootstrap` / `airbag devnet env` (docs/DEVNET.md). Devnet only: throwaway keys.',
    '# Key PATHS only; the keypair files stay in keys/devnet (git-ignored). Never commit this file.',
    'AIRBAG_CLUSTER=devnet',
    `AIRBAG_RPC_URL=${o.rpcUrl}`,
    '# program ids and the collateral mint (dUSDC) come from the manifest',
    `AIRBAG_DEPLOYMENT=${resolve(o.manifestPath)}`,
    `AIRBAG_KEYPAIR=${k('prover')}`,
    `AIRBAG_FACTORY_KEYPAIR=${k('factory')}`,
    `AIRBAG_KEEPER_KEYPAIR=${k('keeper')}`,
    `AIRBAG_STATE_DIR=${resolve(o.stateDir ?? join(DEVNET_DIR, '.state', 'keepers'))}`,
    `AIRBAG_SCHEDULE=${repo('keepers/rung-factory/config/recoverable-first.json')}`,
    'AIRBAG_PRESET=recoverable-first',
    '# Hermes is REQUIRED on devnet (the keepers refuse to start without it, exit 4).',
    '# Export it in your shell, or put it on a HERMES_API_KEY= line here: the CLI keeps a value it finds.',
    '# (No empty HERMES_API_KEY= line: sourcing it would blank the key exported in your shell.)',
    o.hermesApiKey ? `HERMES_API_KEY=${o.hermesApiKey}` : '# HERMES_API_KEY=',
    '# Without a key: the Hermes-free mirror of mainnet\'s ~5 s Pyth Pro push prints (docs/DEVNET.md §8). The pusher',
    '# reads mainnet and serves the prints on 127.0.0.1:8789; the keepers subscribe to it. Kept by `airbag devnet env`.',
    ...MIRROR_ENV_KEYS.map((k) => (o.mirror?.[k] ? `${k}=${o.mirror[k]}` : `# ${k}=${{ AIRBAG_PRINT_SOURCE: 'mirror', AIRBAG_MIRROR_URL: 'http://127.0.0.1:8789', MAINNET_RPC_URL: 'https://api.mainnet-beta.solana.com', MAINNET_WS_URL: 'wss://api.mainnet-beta.solana.com' }[k]}`)),
    '# mainnet push accounts cannot be cited on devnet; the free scrape stays as a fallback source of signed payloads',
    'AIRBAG_PUSH_READS=false',
    'AIRBAG_PRINT_RPC_URL=https://api.mainnet-beta.solana.com',
    '# indexer (same file): the API, and the devnet faucet route (POST /v1/devnet/faucet) with the admin key as mint authority',
    `AIRBAG_INDEXER_DB=${resolve(join(DEVNET_DIR, '.state', 'indexer.sqlite'))}`,
    'AIRBAG_INDEXER_RPS=4',
    `AIRBAG_TEAM_WALLETS=${(o.teamWallets ?? []).join(',')}`,
    `AIRBAG_FAUCET_KEYPAIR=${k('admin')}`,
  ];
}

/** Reads a dotenv file (KEY=VALUE lines; comments and blanks ignored). */
export function readDotenv(path: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (!existsSync(path)) return env;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trimStart().startsWith('#')) env[m[1]] = m[2];
  }
  return env;
}

/** Writes the env file, keeping a HERMES_API_KEY value and the mirror settings already there. */
export function writeDevnetEnv(path: string, o: Parameters<typeof devnetEnvLines>[0]): void {
  const old = readDotenv(path);
  const keep = old.HERMES_API_KEY || undefined;
  const mirror = Object.fromEntries(MIRROR_ENV_KEYS.filter((k) => old[k]).map((k) => [k, old[k]]));
  writeFileSync(path, devnetEnvLines({ ...o, hermesApiKey: keep, mirror: { ...mirror, ...o.mirror } }).join('\n') + '\n', { mode: 0o600 });
}
