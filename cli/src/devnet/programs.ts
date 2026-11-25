/**
 * Our three programs on the cluster: deployed or not, upgrade authority, and whether
 * the bytes on-chain are the local builds that `scripts/devnet/build.sh` produces:
 * airbag_rungs = the `devnet`-feature build (scripts/localnet/.build/sbf, timelock and
 * re-pin floors 0), airbag_vault and airbag_claims = the deploy builds (target/deploy).
 * Also the rent the deploys lock, computed from the local .so sizes.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { type Address, getAddressDecoder } from '@solana/kit';
import { BPF_LOADER_UPGRADEABLE, PLACEHOLDER_IDS, type AirbagIds, programDataOf } from '@airbag/sdk';
import type { Chain } from '@airbag/archivist-prover/kit';

import { repo } from '../util/paths.js';
import { parseProgramDataHeader, sha256hex, verifyElf } from './pins.js';
import { rentExemptLamports } from './tokens.js';

export const PROGRAM_BUILDS: Record<keyof AirbagIds, { so: string; build: string }> = {
  rungs: { so: 'scripts/localnet/.build/sbf/airbag_rungs.so', build: '`devnet` feature (timelock / re-pin floors 0): scripts/devnet/build.sh' },
  vault: { so: 'target/deploy/airbag_vault.so', build: 'deploy build (docs/SBF_BUILD.md §2)' },
  claims: { so: 'target/deploy/airbag_claims.so', build: 'deploy build (docs/SBF_BUILD.md §2)' },
};
/** The deploy build of airbag_rungs: NOT for devnet (its 72 h floor refuses the devnet bootstrap's timelock 0). */
export const RUNGS_DEPLOY_SO = 'target/deploy/airbag_rungs.so';

/** Program account (36 B) + ProgramData (45 B header + ELF) rent of one upgradeable program, `max-len` = ELF size. */
export function programRent(elfLen: number): { programData: bigint; program: bigint; total: bigint } {
  const programData = rentExemptLamports(45 + elfLen);
  const program = rentExemptLamports(36);
  return { programData, program, total: programData + program };
}

export interface ProgramState {
  name: keyof AirbagIds;
  id: Address;
  programData: Address;
  deployed: boolean;
  executable?: boolean;
  slot?: bigint;
  authority?: Address | null;
  local: { path: string; exists: boolean; bytes?: number; sha256?: string };
  onchainSha256?: string;
  /** On-chain ELF = the local build (+ zero padding). */
  matchesLocal?: boolean;
  /** For rungs: true when the on-chain bytes are the mainnet deploy build instead of the devnet-feature build. */
  isDeployBuild?: boolean;
  rentLamports?: bigint;
}

export type ProgramBuilds = Record<keyof AirbagIds, { so: string; build: string }>;

/** `builds`: the local ELFs to compare with (default: devnet's; `airbag mainnet` passes the three deploy builds). */
export async function programStates(chain: Chain, ids: AirbagIds = PLACEHOLDER_IDS, builds: ProgramBuilds = PROGRAM_BUILDS): Promise<ProgramState[]> {
  const names = Object.keys(builds) as (keyof AirbagIds)[];
  const pds = await Promise.all(names.map((n) => programDataOf(ids[n])));
  const accs = await chain.getAccounts([...names.map((n) => ids[n]), ...pds]);
  return names.map((n, i) => {
    const prog = accs[i];
    const pd = accs[names.length + i];
    const path = repo(builds[n].so);
    const exists = existsSync(path);
    const elf = exists ? new Uint8Array(readFileSync(path)) : undefined;
    const st: ProgramState = { name: n, id: ids[n], programData: pds[i], deployed: false, local: { path: builds[n].so, exists, bytes: elf?.length, sha256: elf ? sha256hex(elf) : undefined }, rentLamports: elf ? programRent(elf.length).total : undefined };
    if (!prog.exists || prog.owner !== BPF_LOADER_UPGRADEABLE || !pd.exists) return st;
    // the Program account points at its ProgramData
    const points = prog.data.length >= 36 && getAddressDecoder().decode(prog.data.subarray(4, 36)) === pds[i];
    st.deployed = points;
    st.executable = points;
    const h = parseProgramDataHeader(pd.data);
    st.slot = h.slot;
    st.authority = h.authority;
    if (elf) {
      const e = verifyElf(pd.data, elf);
      st.onchainSha256 = e.onchainPrefixSha256;
      st.matchesLocal = e.match;
    }
    if (n === 'rungs' && existsSync(repo(RUNGS_DEPLOY_SO))) st.isDeployBuild = verifyElf(pd.data, new Uint8Array(readFileSync(repo(RUNGS_DEPLOY_SO)))).match;
    return st;
  });
}

/** Rent of the three deploys from the local .so sizes (the SOL the deployer locks; `solana program close` returns it). */
export function deployBudget(builds: ProgramBuilds = PROGRAM_BUILDS): { programs: { name: keyof AirbagIds; so: string; bytes: number; lamports: bigint }[]; totalLamports: bigint } {
  const programs = (Object.keys(builds) as (keyof AirbagIds)[]).map((name) => {
    const so = builds[name].so;
    const bytes = existsSync(repo(so)) ? statSync(repo(so)).size : 0;
    return { name, so, bytes, lamports: bytes ? programRent(bytes).total : 0n };
  });
  return { programs, totalLamports: programs.reduce((a, p) => a + p.lamports, 0n) };
}
