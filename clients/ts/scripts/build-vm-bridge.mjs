#!/usr/bin/env node
// Builds clients/ts/vm-bridge (the LiteSVM bridge test/vm drives). Needs the SBF
// programs in target/deploy (docs/SBF_BUILD.md §2) and the spike fixtures the VM
// suite loads (spikes/*; see tests/README.md). Own Cargo workspace and lockfile
// (seeded from tests/litesvm/Cargo.lock), target dir vm-bridge/target (git-ignored).
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const bridge = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'vm-bridge');
const args = ['build'];
if (process.argv.includes('--offline') || process.env.CARGO_NET_OFFLINE) args.push('--offline');
execFileSync('cargo', args, { cwd: bridge, stdio: 'inherit' });
