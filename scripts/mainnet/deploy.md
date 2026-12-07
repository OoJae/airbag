# Deploying the three programs to mainnet (by hand, by the owner)

**Nothing in this repository runs these commands, and nobody has run them.** They are for the owner, from the repository root, in this order, once the owner gates of docs/MAINNET.md §1 that block the deploy are closed:
- funding confirmed;
- verified build done (§1 below);
- SBPF re-checked;
- the Squads multisigs and the guardian key exist.

```bash
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
PRIO=20000      # µlamports per CU; raise it if writes land slowly
```

The ids are Airbag's real ids. Their keypairs are in `keys/programs/` (git-ignored); never print or copy them. Every program is deployed from **the verified build** (§1): the three deploy builds, no `devnet` feature. On mainnet `airbag_rungs` is the deploy build too: never `scripts/localnet/.build/sbf/airbag_rungs.so`, whose `devnet` feature drops the 72 h and 24 h floors.

## 1. Verified build (before spending anything)

The build must be reproducible by a third party from a public commit. Freeze the source first (gate 9, Sun 29 Nov 16:00 UTC): the program review's fixes merged; the tables hardening, with the immediate first tables activation, is already in the tree (docs/TABLES.md V2.12–V2.18). Any later edit changes the hashes. The local, non-Docker build of the current tree is `7cf52849…` / `b01cbbbb…` / `cf04d58a…` (rungs / vault / claims, phase 3b 2026-12-06, docs/TABLES.md V2.19; docs/SBF_BUILD.md §3; the first tables version now waits 1 h): the verified build's executable hashes need not equal these file hashes, but a mismatch in what `airbag mainnet status` compares (`--builds`) must be explained before deploying.

```bash
cargo install solana-verify --locked                    # once; pin the version you used in docs/MAINNET.md §13
git status --porcelain programs crates Cargo.lock       # must print nothing: a clean, committed, pushed tree
for p in airbag_rungs airbag_vault airbag_claims; do
  solana-verify build --library-name $p -- --arch v0 --tools-version v1.54   # Docker; slow under emulation on Apple silicon
done
solana-verify get-executable-hash target/deploy/airbag_rungs.so
solana-verify get-executable-hash target/deploy/airbag_vault.so
solana-verify get-executable-hash target/deploy/airbag_claims.so
```

- Check the flags against `solana-verify build --help` for the version you installed: the trailing `-- …` arguments go to `cargo build-sbf`.
- The builds must stay **SBPF v0**, as docs/SBF_BUILD.md §5 records.
- `node cli/dist/main.js mainnet status` prints the SBPF version of every ELF in `--builds` (default `target/deploy`).
- If the verified image cannot build v0 with platform-tools v1.54, stop and decide: a v3 build has never run in our suites.

Record the three hashes in docs/MAINNET.md §13. The ELFs `solana-verify` wrote to `target/deploy/` are what you deploy. Every `airbag mainnet` command compares the on-chain bytes with `--builds` (default `target/deploy`).

## 2. Checks before spending anything

```bash
solana address -k keys/mainnet/deployer.json                                          # the FRESH mainnet deployer (never keys/devnet/*)
solana address -k keys/programs/AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2.json     # must print AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2
solana address -k keys/programs/AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6.json     # must print AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6
solana address -k keys/programs/AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe.json     # must print AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe
solana --url mainnet-beta balance keys/mainnet/deployer.json                                  # ≥ the "fundDeployer" line of `airbag mainnet budget` (≈ 20.5 SOL)
solana --url mainnet-beta program show AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2           # must say the account does not exist (nothing deployed yet)
node cli/dist/main.js mainnet status    # sbpf.features.disableV0V1V2Deploy "inactive"; programs deployed false; keys.reusedDevnet []
node cli/dist/main.js mainnet pins      # "ok": true (exit 0): every dependency still at its pinned slot and ELF
```

If `disableV0V1V2Deploy` (SIMD-0500, `B8JJXCy5…`) shows `pending` or `active`, **stop**: mainnet no longer accepts a v0 deploy.

## 3. Deploy (the exact commands)

The deployer must be the upgrade authority: `initialize_config` and `initialize_vault` check the signer against each program's ProgramData. The authority moves to the Squads upgrade vault in §5, **after** the bootstrap's init steps.

```bash
solana --url mainnet-beta program deploy target/deploy/airbag_rungs.so --program-id keys/programs/AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2.json --keypair keys/mainnet/deployer.json --upgrade-authority keys/mainnet/deployer.json --with-compute-unit-price $PRIO --max-sign-attempts 20
solana --url mainnet-beta program deploy target/deploy/airbag_vault.so --program-id keys/programs/AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6.json --keypair keys/mainnet/deployer.json --upgrade-authority keys/mainnet/deployer.json --with-compute-unit-price $PRIO --max-sign-attempts 20
solana --url mainnet-beta program deploy target/deploy/airbag_claims.so --program-id keys/programs/AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe.json --keypair keys/mainnet/deployer.json --upgrade-authority keys/mainnet/deployer.json --with-compute-unit-price $PRIO --max-sign-attempts 20
```

`--url mainnet-beta` is the public endpoint. A paid RPC URL can replace it in every command; keep that URL out of shared files, because it often carries a key.

Each deploy writes the ELF into a buffer (~750–860 write transactions), then moves it into the program's ProgramData (`max-len` = the file size) and returns the buffer's rent. Rent locked: rungs 5.38 SOL, vault 6.04 SOL, claims 4.55 SOL, **15.97 SOL** in all, from the current build's sizes (`airbag mainnet budget`). `solana program close` returns it at wind-down (§6). Add `--use-rpc` if the RPC drops writes sent through its TPU path.

## 4. Checks after

```bash
solana --url mainnet-beta program show AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2   # Authority: the deployer
solana --url mainnet-beta program show AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6
solana --url mainnet-beta program show AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe
solana-verify get-program-hash -um AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2     # = the §1 hash; same for vault and claims
node cli/dist/main.js mainnet status    # programs[].deployed true, matchesLocal true, rungs isDeployBuild true
```

Then docs/MAINNET.md §6: `airbag mainnet bootstrap` (its init steps need the deployer as upgrade authority).

## 5. Upgrade authority → the Squads upgrade vault (right after the bootstrap's init steps)

Do this after `initialize_config` and `initialize_vault` have landed, which is the first bootstrap run. It must be done before the canary. `--skip-new-upgrade-authority-signer-check` is required because a Squads vault is a PDA and cannot sign. **A wrong address bricks every future upgrade**: copy the vault address (not the multisig account) from the Squads app, and compare it with the manifest's `roles.upgrade-authority` character by character.

```bash
UPG=<the Squads upgrade vault address = roles.upgrade-authority in app/public/deployments/mainnet.json>
for id in AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2 AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6 AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe; do
  solana --url mainnet-beta program set-upgrade-authority $id --upgrade-authority keys/mainnet/deployer.json --new-upgrade-authority $UPG --skip-new-upgrade-authority-signer-check --keypair keys/mainnet/deployer.json
done
node cli/dist/main.js mainnet status    # programs[].authorityIs "Squads upgrade vault" for all three
```

This was rehearsed on the local mainnet-shaped validator (`airbag mainnet rehearse`, docs/MAINNET.md §6.4).

- **The verification PDA.** `solana-verify verify-from-repo` writes it, signed by the upgrade authority. Once the authority is the Squads vault, export that transaction with `solana-verify export-pda-tx` and propose it in Squads.
- **The public listing.** `solana-verify remote submit-job --program-id <ID> --uploader <UPG>` asks for it (OtterSec API).
- Both need the frozen commit pushed to a public repository.

The deployer keeps its leftover SOL until the bootstrap's funding is done. Then send what remains to the treasury owner with `solana transfer`.

## 6. Recovering a half-finished deploy

The SOL sits in a buffer account owned by the deployer. Resume with the printed buffer (`--buffer <BUFFER_KEYPAIR_OR_ADDRESS>` on the same deploy command), or reclaim it:

```bash
solana --url mainnet-beta program show --buffers --buffer-authority $(solana address -k keys/mainnet/deployer.json)
solana --url mainnet-beta program close --buffers --keypair keys/mainnet/deployer.json --authority keys/mainnet/deployer.json --recipient $(solana address -k keys/mainnet/deployer.json)
```

## 7. Wind-down: close the programs and recover the rent (permanent; docs/MAINNET.md §11)

Only after **every** claim is terminal and every USDC is out of the vault. A closed program can never pay, expire or settle again, and **its id can never be deployed again on mainnet**. The upgrade authority is the Squads upgrade vault by then, so `program close` (BPF upgradeable loader `Close`, with the vault as authority and a recipient you control) is a Squads vault transaction under its 72 h time lock. Propose it in the Squads app, which manages program authority, or build it with the Squads SDK. The equivalent CLI form, for reference only (it needs the authority's signature):

```bash
solana --url mainnet-beta program close <ID> --authority <UPG signer> --recipient <TREASURY OWNER> --bypass-warning
```

Not returned:
- the pm-AMM market rent (0.0392 SOL per market);
- our programs' accounts (Config, Vault, Tables, Stage, VolState, rungs, fixings, escrows), which have no close instruction.
