/**
 * Repository paths. The CLI runs from `cli/dist` (built) or `cli/src` (tests);
 * both sit two levels below the repository root.
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** The repository root (the directory holding `Cargo.toml` and `programs/`). */
export const REPO = (() => {
  let d = here;
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(d, 'programs')) && existsSync(join(d, 'Cargo.toml'))) return d;
    d = resolve(d, '..');
  }
  throw new Error(`cannot find the repository root above ${here}`);
})();

export const repo = (...p: string[]): string => join(REPO, ...p);

/** Default localnet state directory (git-ignored by scripts/.gitignore). */
export const LOCALNET_DIR = repo('scripts', 'localnet');
export const DEFAULT_STATE = repo('scripts', 'localnet', '.state');

/** Devnet: role keypairs (git-ignored `keys/`), the shared deployment manifest, scripts and generated env. */
export const DEVNET_KEYS = repo('keys', 'devnet');
export const DEVNET_MANIFEST = repo('app', 'public', 'deployments', 'devnet.json');
export const DEVNET_DIR = repo('scripts', 'devnet');
