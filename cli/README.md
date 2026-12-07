# @airbag/cli — `airbag`

The judge-facing CLI, the localnet tooling behind `scripts/`, and the devnet and mainnet deployment commands. Status 2026-11-25, **[pre-launch]**: it has run against a local `solana-test-validator` and the VM suite's LiteSVM deployment only. It has sent nothing to devnet or mainnet (`airbag devnet pins` has read devnet; `airbag mainnet pins`, `status` and a `bootstrap` dry run have read mainnet, read-only).

```bash
pnpm install && pnpm --filter @airbag/cli... build      # or scripts/localnet/build.sh
node cli/dist/main.js help
```

| command | what it does |
|---|---|
| `airbag prove --replay` | **No validator; no network after a one-time setup** (from a clean clone, the oracle ELFs are re-dumped once from mainnet by `spikes/oracles/tools/dump_for_replay.py`). Boots the VM suite's deployment (our SBF programs next to the mainnet pm-AMM, Pyth receiver and Wormhole receiver ELFs) at the archived wick's time. A trader holds $25 of cover on "BTC ≤ 62,000"; then **your** key posts the real signed Pyth print (BTC 61,916.38, 2026-11-20T00:00:00Z, recovered from mainnet tx `t1LDvJFt…`) through the real `rec2HHDD` bytecode and calls `prove_touch`. The trader is paid; the payload is re-verified offline. First run builds `clients/ts/vm-bridge` (`scripts/demo/replay.sh` does it). |
| `airbag prove [--watch]` | Anyone can prove. Reads every open claim, gathers signed prints (Hermes with a key or the localnet oracle; else the free mainnet ledger scrape), plans the earliest valid touch per rung exactly as the program does (the archivist-prover's planner), posts the print Full through `rec2HHDD` and calls `prove_touch`. `--watch` streams prints and proves the moment one reaches a barrier. It reports print-publish → payout latency. |
| `airbag verify <signature>` | Re-checks a payout from the chain alone: the signed print it used (same transaction, or the post into the cited account at the claim's `proof_posted_slot`), secp256k1 recovery against the guardian set the VAA names, the WASM verifier (`app/public/wasm/airbag_verify.wasm`, sha256-checked), the Merkle path, feed, barrier, confidence, arming and window, and the owner's USDC delta. |
| `airbag buy --rung ADDR --cover USD` | A wallet-mode claim at the exact program price (SDK `ticketQuote` on the WASM replica, the app's slippage band). Waits until the rung's lookup table is rooted (see below). |
| `airbag localnet up\|status\|down\|env\|grid\|keepers` | The local validator; see `scripts/localnet/up.sh` and docs/DEMO.md. |
| `airbag oracle serve\|wick` | The localnet oracle; `wick --asset BTC --pct -0.6 --in 3 --duration 3` schedules a price event on future seconds. |
| `airbag mainnet keys\|pins\|budget\|status\|bootstrap\|deposit\|sales\|withdraw\|canary\|sigma\|env\|rehearse` | The mainnet launch (docs/MAINNET.md; `airbag mainnet help`). Every command is read-only or a dry run unless `--yes-mainnet` is given **and** the manifest's `approval` block, edited by the owner, covers the step (exit 3 otherwise). Devnet and testnet are refused. Admin steps of a Squads admin are written as proposal files. `pins` checks every dependency's live ProgramData slot and ELF; `canary report` checks the team-only canary (a stranger proof, the fixing, collect, the reserve to the cent, a DAO fee receipt); `rehearse` runs the bootstrap on a local mainnet-shaped validator. |
| `airbag devnet keys\|pins\|fund\|mint\|bootstrap\|tables\|faucet\|status\|budget\|pusher\|env\|rehearse` | The devnet deployment, a few commands from a funded deployer (docs/DEVNET.md; `airbag devnet help`). Never touches mainnet or testnet (genesis check, exit 3). `--dry-run` builds, signs and sizes every transaction and sends nothing (`--simulate` also simulates); `rehearse` runs the whole flow on a local devnet-shaped validator. `bootstrap` stages the calibrated `tables/launch-v2.json` (format v2) by default; `tables` rolls a new table onto a bootstrapped deployment. |
| `airbag tables validate\|show` | The calibrated format-v2 pricing tables (docs/TABLES.md): `validate` checks `validate_tables`, the params hash and the golden vectors, then prices every launch rung and a sweep of bins through the WASM quote engine (the program's k keys and lookup) against the calibration's empirical touch rates and the generator's float model (exit 1 on a failure; `--write` refreshes `tables/launch-v2.validation.md`); `show` prints provenance and the `update_tables` params hash. A format-v1 file is refused. `airbag localnet up --tables calibrated` stages them on the localnet (default: the suite's tables). |

Mainnet: `prove` acts on a mainnet genesis only with `AIRBAG_CLUSTER=mainnet` **and** `--i-understand-real-funds` (the keepers' guard, exit 3). `verify` and `--replay` only read.

## The localnet (`src/localnet`, `src/oracle`)

- **Genesis** (`genesis.ts`): our three programs at their real program ids, plus the mainnet ELFs at their mainnet addresses, written as `Program → ProgramData` account pairs whose headers carry the slots our guards pin (`crates/airbag_guard/src/ids.rs`). The dumped receiver configs, guardian set 1, bridge configs and Chainlink verifier accounts are included too. USDC sits at the mainnet mint address with a throwaway mint authority. The validator starts warped to slot 471,744,000, an epoch boundary above every pin: a program is executable only after its deploy slot, and at an epoch boundary the bank clock follows wall time.
- **`airbag_rungs` is the `devnet`-feature build** (`scripts/localnet/build-sbf.sh`). It differs in two ways: the 72 h config timelock and 24 h re-pin floors are 0, so the bootstrap can activate its tables at once; and D1, `vol_sample` accepts a Full print up to 10 s after each grid point so mirrored prints can feed the sampler (docs/DEVNET.md §8.2). Vault and claims are the deploy build (`target/deploy`).
- **Bootstrap** (`bootstrap.ts`, `params.ts`): the staged config write, `initialize_config`, `initialize_vault(recoverable_first)`, staged tables (localnet: the suite's unless `--tables`; devnet: the calibrated `tables/launch-v2.json`, `src/tables/`; 4 `stage_write` chunks), `init_vol`, `team_deposit`, `activate_tables` and open sales. Parameters are ported field for field from the Rust defaults; the localnet changes (timelocks, short demo windows) are listed in `params.ts`.
- **The localnet oracle** (`oracle/`): a Hermes-compatible service (`/v2/updates/price/{latest,<t>,stream}`) that signs one Pyth-format update per second with a **localnet guardian set**. That set is an extra account at its own index under the real Wormhole receiver `HDw2E`; the real guardian set 1 is left untouched, so real router-signed prints still verify too. The real `rec2HHDD` bytecode verifies these VAAs and records them **Full**: same wire format, same Merkle rules (checked against the archived real VAA in `test/oracle.test.ts`). A pusher keeps one Full `PriceUpdateV2` account per asset fresh on the localnet every 2 s. Prices follow a deterministic random walk from mainnet start prices, so a restart never re-signs a second differently. `wick` events apply only to seconds not yet served. **These prints are not Pyth prints**; `airbag verify` says so, and the WASM verifier rejects them.

## Devnet (`src/devnet`, docs/DEVNET.md)

- **Keys** (`keys.ts`): role keys in `keys/devnet/` (git-ignored), mode 0600, never printed; the deployer is made by hand.
- **Manifest** (`env.ts`): `app/public/deployments/devnet.json` is written by these commands and read by the app, the keepers and the indexer (`@airbag/sdk` `parseDeploymentManifest`). It carries the collateral mint (dUSDC), the devnet pins, the print accounts and the roles' public keys; an RPC URL is written only if it is the public devnet endpoint or loopback.
- **Pins** (`pins.ts`): every pinned dependency's ProgramData on devnet; the pm-AMM, Pyth receiver and Wormhole receiver ELFs must equal the mainnet ELFs (plus zero padding), guardian set 1 and the bridge configs must be byte-identical, the receiver configs must agree on everything but the governance key. Chainlink's devnet ELF differs (reported, accepted: rule (c) is compiled out); Hawkeye is absent (its mainnet pin is kept: attached buys are compiled out).
- **Set-up** (`setup.ts`, `tokens.ts`): SOL top-ups from the deployer, the dUSDC mint with Metaplex metadata, the pm-AMM DAO fee account for it, role token accounts, team capital, the faucet. Each step reads the chain first, so re-runs are safe.
- **Bootstrap**: `localnet/bootstrap.ts` with the devnet pins, the dUSDC mint, `PolicyParams::DEFAULT`, timelock/re-pin 0 (devnet-feature rungs build) and the vault's 72 h timelock; it checks first that the pins have not moved, that the programs are deployed with the deployer as upgrade authority, and that rungs is the devnet-feature build.
- **Pusher** (`pusher.ts`): posts the latest Hermes print of BTC and SOL Full into the manifest's print accounts every 3 s, or with `--source mirror` re-posts mainnet's signed Pyth Pro prints as they land (no Hermes key; docs/DEVNET.md §8.1). The app's buys need prints ≤ 8 s old; devnet's own push feeds are stale.
- **Rehearsal** (`rehearse.ts`): all of the above against a local validator whose dependency ProgramData headers carry the devnet slots, plus the rung-factory on the Recoverable-first schedule, a tester's buy in dUSDC, the archivist, the indexer's faucet route and the keepers' Hermes refusal.

## Mainnet (`src/mainnet`, docs/MAINNET.md)

- **Send gate** (`env.ts`). Every command is a dry run by default. It sends only with `--yes-mainnet`, and on a mainnet genesis only when the manifest's `approval` block covers the command's scope:
  - `ownerApproved`, `by` and `at` are set;
  - `scope` lists `bootstrap`, `canary`, `open-sales` or `wind-down`;
  - for the bootstrap, `fundingConfirmed` is also true.
  The owner edits the block by hand; the CLI never writes it. Devnet and testnet genesis are refused (exit 3).
- **Keys** (`keys.ts`): the keepers' hot keys go in `keys/mainnet/`; the deployer is made by hand. The cold roles are addresses in the manifest: the Squads admin vault, the Squads upgrade vault, the guardian and the treasury. Any key or address that is also a devnet key is refused.
- **Pins** (`pins.ts`). It reads every pinned dependency's ProgramData on mainnet, one account per request, and checks:
  - the slot equals the pin the localnet genesis reproduces;
  - the ELF equals the dump the suites run;
  - the authority, against THREAT_MODEL §5;
  - the oracle accounts, against the dumps.
- **Bootstrap** (`bootstrap.ts`, `tx.ts`): the role USDC accounts and SOL, the staged Config (mainnet pins, USDC, 72 h / 24 h), the Vault (`recoverable_first`, 72 h), tables v1 (`tables/launch-v2.json`), `activate_tables` once due, `init_vol` at `--sigma` and the team deposit. Sales stay paused. Steps of an external admin (Squads) are written as ordered proposal files under `scripts/mainnet/squads/`.
- **Canary** (`canary.ts`): the ordered checklist with live state, and the report. The report checks a stranger's proof, settlement by the 5-checkpoint median, the collect, a DAO fee receipt and the reserve reconciled to the cent from the vault's books.
- **σ̂** (`sigma.ts`): the calibration's EWMA (168 h half-life, 14-day warm-up) on Binance 5-minute closes, for `init_vol`.
- **Rehearsal** (`rehearse.ts`): a local mainnet-shaped validator with the three deploy builds, the mainnet slots, USDC and a Squads stand-in admin whose proposal files are executed. It also covers the activation refused before the 72 h ETA, deposit, withdraw and cancel, and the upgrade-authority handover.

## Findings from running it (details in docs/QA-p1.md)

- **A lookup table is usable only once its last extension is rooted** (~13 s, ~31 slots here; ~32 slots on mainnet), not one slot later. The leader resolves tables against the root bank and drops the transaction at sanitization, with no error to the sender, while preflight passes. The keepers' `AltManager` now judges readiness against the finalized slot, and `buy` waits for it.
- **The RPC's own retries can all miss.** `RpcChain.send` now rebroadcasts the same signed bytes every 2 s until confirmation or blockhash expiry.
- The SDK's `prove_touch` compute budget was too tight for a first payout on a rung, which also creates the vault YES ATA: `CU.proveBase` is now 120K.

## Tests

`pnpm --filter @airbag/cli test`:
- `oracle.test.ts`: the wire format against the real archived VAA (Merkle root, emitter, router-key recovery, account layout);
- `localnet.test.ts`: price-path determinism, the Hermes routes through the SDK's `HermesClient`, genesis images and parameter bounds;
- `replay.test.ts`: `prove --replay` end to end; it runs when the bridge is built;
- `mainnet.test.ts`: the send gate per scope; the cluster guard (and a bootstrap refused on a mainnet RPC before it reads a key); the shipped mainnet manifest and its pins; the approval block never rewritten; the pins check (a moved slot, a changed ELF or quorum refuse; a guardian-set byte or a new authority warn); the mainnet params; Squads proposal files round-trip; σ̂; the reserve reconciliation; the budget; the cold roles; the env file; SBPF v0 builds.
- `devnet.test.ts`: ProgramData headers and the ELF check, `devnet pins` against devnet-shaped accounts (and its refusals), pins in ConfigParams, the manifest file, the cluster guard, encoders, faucet bounds, the env file and the deploy budget.
