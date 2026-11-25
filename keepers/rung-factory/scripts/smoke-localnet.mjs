#!/usr/bin/env node
// Local smoke test of the rung-factory against solana-test-validator, once
// scripts/localnet exists. Contract with scripts/localnet (keepers/README.md
// "Localnet"): it writes a dotenv file (default scripts/localnet/.env.localnet,
// or the path in AIRBAG_LOCALNET_ENV) with AIRBAG_RPC_URL, AIRBAG_PROGRAM_IDS,
// AIRBAG_USDC_MINT and AIRBAG_FACTORY_KEYPAIR (= Config.rung_factory) and AIRBAG_KEEPER_KEYPAIR (= VaultParams.keeper), both funded, for an initialised
// deployment. This script then runs `plan`, `once --dry-run` and a live `once` with config/localnet-demo.json.
// It never touches devnet or mainnet: it refuses any RPC whose genesis is not local.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, '..');
const repo = resolve(pkg, '../..');
const envFile = process.env.AIRBAG_LOCALNET_ENV ?? resolve(repo, 'scripts/localnet/.env.localnet');
const KNOWN = { '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d': 'mainnet', EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: 'devnet', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY': 'testnet' };

if (!existsSync(envFile)) {
  console.log(`SKIPPED: ${envFile} not found (scripts/localnet has not run). Expected keys: AIRBAG_RPC_URL, AIRBAG_PROGRAM_IDS, AIRBAG_USDC_MINT, AIRBAG_FACTORY_KEYPAIR, AIRBAG_KEEPER_KEYPAIR. See keepers/README.md "Localnet".`);
  process.exit(0);
}
const env = { ...process.env, AIRBAG_CLUSTER: 'localnet' };
for (const line of readFileSync(envFile, 'utf8').split('\n')) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
  if (m && !line.trimStart().startsWith('#')) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
}
env.AIRBAG_CLUSTER = 'localnet';
const rpc = env.AIRBAG_RPC_URL ?? 'http://127.0.0.1:8899';
const res = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }) }).then((r) => r.json());
if (KNOWN[res.result]) {
  console.error(`refusing: ${rpc} is ${KNOWN[res.result]}`);
  process.exit(3);
}
const main = resolve(pkg, 'dist/main.js');
if (!existsSync(main)) {
  console.error('build first: pnpm --filter @airbag/rung-factory build');
  process.exit(1);
}
const run = (args) => {
  console.log(`\n$ rung-factory ${args.join(' ')}`);
  const r = spawnSync(process.execPath, [main, ...args], { cwd: pkg, env, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`FAILED (${r.status}): rung-factory ${args.join(' ')}`);
    process.exit(r.status ?? 1);
  }
};
env.AIRBAG_SCHEDULE ??= resolve(pkg, 'config/localnet-demo.json');
run(['plan']);
run(['once', '--dry-run']);

run(['once']);
console.log('\nOK: rung-factory smoke test passed on localnet');
