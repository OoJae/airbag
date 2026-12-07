# Airbag on mainnet: the launch runbook

Status 2026-11-25 (14:00 UTC), **[pre-launch]**. **Nothing has been deployed or sent to mainnet.** (Note 2026-12-06: the 2026-12-01 mainnet launch planned below did not happen; the hackathon deployment is devnet only, docs/DEVNET.md. The facts below are kept current: builds, the 1 h first-tables delay, the budget.) The only network access so far is read-only:
- `airbag mainnet pins`, `status` and `bootstrap` (a dry run, with throwaway keys) against `https://api.mainnet-beta.solana.com`;
- `solana feature status`;
- `airbag mainnet sigma`, which reads public Binance candles.

The whole bootstrap has run against a local mainnet-shaped validator (`airbag mainnet rehearse`, §6.4). Every command below that sends is **for the owner to run**.

Every command runs from the repository root. `airbag` is `node cli/dist/main.js`. The devnet path (docs/DEVNET.md) is the model. What differs on mainnet:
- real USDC;
- the deploy build of every program (72 h config and vault timelocks, 24 h re-pin);
- a Squads admin;
- no pusher (Pyth's push accounts);
- sales paused until a team-only canary passes.

Mainnet is gated: every `airbag mainnet` command is read-only or a dry run unless **`--yes-mainnet`** is given **and** the manifest's `approval` block, which only the owner edits, covers that step (§1.1).

```bash
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
node cli/dist/main.js mainnet keys --admin <SQUADS ADMIN VAULT> --guardian <GUARDIAN> --treasury <TREASURY OWNER> --upgrade-authority <SQUADS UPGRADE VAULT>   # §2
node cli/dist/main.js mainnet budget                      # §4: SOL and USDC, recoverable vs sunk
node cli/dist/main.js mainnet pins                        # §3: read-only; done 2026-11-25 (all 7 pins match, manifest written)
#   scripts/mainnet/deploy.md §1–4: verified build, three `solana --url mainnet-beta program deploy …`, by hand
node cli/dist/main.js mainnet bootstrap --dry-run --simulate           # §6
node cli/dist/main.js mainnet bootstrap --yes-mainnet --deposit 500    # §6: deployer steps sent, admin steps → Squads proposal files
#   scripts/mainnet/deploy.md §5: upgrade authority → the Squads upgrade vault
node cli/dist/main.js mainnet sigma && node cli/dist/main.js mainnet bootstrap --yes-mainnet --sigma BTC=…,SOL=…   # §6.3, at the tables' ETA
node cli/dist/main.js mainnet env                          # §7.1: canary schedule; `--schedule launch` at go-live (§8)
export HERMES_API_KEY=…                                     # shell only, never a file
scripts/mainnet/run.sh archivist   &   scripts/mainnet/run.sh factory   &   scripts/mainnet/run.sh indexer
node cli/dist/main.js mainnet sales open --canary --yes-mainnet     # §7, team only
node cli/dist/main.js mainnet canary report --write                 # §7
node cli/dist/main.js mainnet sales open --yes-mainnet              # §8: 2026-12-01 00:00 UTC
```

| command | what it does | sends |
|---|---|---|
| `mainnet keys` | creates the keepers' hot keys in `keys/mainnet/` (factory, keeper, prover; mode 0600, public keys only printed); records the cold roles' addresses in the manifest; refuses devnet keys | nothing |
| `mainnet pins [--write]` | reads every pinned dependency's ProgramData on mainnet: slot = pin, ELF = the dump the suites run, authority; oracle accounts vs the dumps | nothing |
| `mainnet budget` | SOL and USDC, recoverable vs sunk (no RPC) | nothing |
| `mainnet status` | manifest and approval gate, keys, programs vs `--builds`, SBPF feature gates, Config, Tables, Vault, samplers, balances | nothing |
| `mainnet bootstrap [--deposit USD] [--sigma …]` | role USDC accounts and SOL; Config and Vault (deployer); tables v1, `init_vol`, team deposit (admin); activation once due. Sales stay paused | up to 6 deployer txs + 6–8 Squads proposals |
| `mainnet deposit --usd N` | `team_deposit` (admin) | 1 proposal |
| `mainnet sales open [--canary]` / `close [--reanchor]` | `set_pause`: open (admin), close (guardian) | 1 tx or proposal |
| `mainnet withdraw --usd N --to OWNER` / `--execute` / `--cancel` | the 72 h team withdrawal of free reserve | 1 tx or proposal |
| `mainnet canary checklist` / `report [--write]` | the canary's steps with live state; the pass/fail report (read-only) | nothing |
| `mainnet sigma` | the current realised σ̂ for `init_vol` | nothing (HTTP) |
| `mainnet env [--schedule canary\|launch]` | writes `scripts/mainnet/.env.mainnet` (key paths only) | nothing |
| `mainnet rehearse` | all of §6 on a local mainnet-shaped validator | local only |

Shared flags:
- `--rpc URL` (default the public endpoint, or `AIRBAG_MAINNET_RPC_URL`);
- `--keys-dir` (`keys/mainnet`);
- `--manifest` (`app/public/deployments/mainnet.json`);
- `--builds DIR` (`target/deploy`: the ELFs that were deployed);
- `--priority-fee µLAMPORTS`;
- `--json`, `--dry-run`, `--simulate`.

Every command checks the RPC's genesis first: devnet and testnet are refused (exit 3), and a local genesis is accepted only with `--allow-local` (the rehearsal). A provider RPC URL is never written to the manifest.

## 1. Owner gates

**Hackathon timing.**
- The event launches **2026-12-01**. Real user traction must start on or after Dec 1; team-only canary activity before that is fine.
- No deadline is on the event page. The site guide says 14 days from launch, so about **2026-12-15**, unconfirmed.
- Public sales open **2026-12-01 00:00 UTC** (§5).

| # | gate | who | blocks until done | last safe (UTC) (§5) |
|---|---|---|---|---|
| ☐ 1 | **Mainnet funding confirmation**: ≈ 20.2 SOL to the deployer, $500 USDC to the admin vault, $7,500 more before go-live (§4) | owner | the deploy (and everything after) | **Sun 29 Nov 12:00** |
| ☐ 2 | **Squads multisigs**: the *admin* multisig (no Squads time lock) and the *upgrade* multisig (72 h Squads time lock), members on hardware wallets (§2) | owner | the bootstrap: the admin is written into Config and Vault at init, and changing it later takes the 72 h timelock | Sun 29 Nov 23:30 |
| ☐ 3 | **Guardian key** (§2) | owner / on-call | the bootstrap (Config.guardian and Vault.guardian are set at init) | as 2 |
| ☐ 4 | **Hermes key** (≈ $500/month, required) | owner | the keepers, so the sampler, seeds, buys and the canary | Mon 30 Nov 04:00 (buy by Sat 28 Nov to dry-run the keepers) |
| ☐ 5 | **Legal memo decision**: recommended as a **hard gate for public sales** | owner | `sales open` to the public (approval scope `open-sales`) | Mon 30 Nov 18:00 |
| ☐ 6 | **Geofence service URL** (`NEXT_PUBLIC_GEO_URL`): the live app fails closed without it | owner | the public app build, so public sales | Mon 30 Nov 18:00 |
| ☐ 7 | **Outreach**: the organizers (confirm the deadline and that a pre-Dec-1 team canary is fine) and Spark (ask for pm-AMM upgrade notice, THREAT_MODEL T13) | owner | nothing on chain; Spark's answer is wanted before seeds go into the pm-AMM (the canary) | Sat 28 Nov |
| ☐ 8 | **Flight builder registration** (P2) | owner | Open + Airbag only, which is off at launch | not on the critical path |
| ☐ 9 | **Source freeze**: the program review's fixes merged (the tables hardening with the first tables activation after a 1 h cancel window is in the tree, docs/TABLES.md V2.12–V2.19; an independent re-review comes before the freeze) | engineering | the verified build | Sun 29 Nov 16:00 |
| ☐ 10 | **Verified build** (`solana-verify`, scripts/mainnet/deploy.md §1) | engineering | the deploy | Sun 29 Nov 20:00 |
| ☐ 11 | **SBPF acceptance check**: read-only, done 2026-11-25 (§3.2); re-check right before the deploy | engineering | the deploy | at the deploy |
| ☐ 12 | **Paid RPC** for 29 Nov → 1 Dec and 8 Dec → early January (the OrbitFlare free RPC covers 1 → 8 Dec only) | owner | a reliable deploy and keepers | Sun 29 Nov 20:00 |
| ☐ 13 | **Event dates re-checked** (FOMC 2026-12-09 19:00, CPI 2026-12-10 13:30 UTC are in `tables/launch-v2.json`; both agencies call their calendars tentative, docs/TABLES.md "Events") | owner / engineering | the tables proposals | Mon 30 Nov 02:00 |

### 1.1 The approval block

`app/public/deployments/mainnet.json` → `approval`. The owner edits it by hand and commits it, so every approval is a reviewable diff. The CLI never writes it.

```json
"approval": {
  "ownerApproved": true,
  "by": "<a role or a public key, never a secret>",
  "at": "2026-11-26T12:00:00Z",
  "scope": ["bootstrap"],
  "fundingConfirmed": true
}
```

| scope | allows | add it when |
|---|---|---|
| `bootstrap` | `bootstrap`, `deposit` (also needs `fundingConfirmed: true`) | gates 1–3 and 9–12 are done |
| `canary` | `sales open --canary`, `sales close` | the bootstrap is complete and the keepers run |
| `open-sales` | `sales open` to the public (also needs `canary.status: passed`, the upgrade authority on Squads, ≥ $7,000 deposited) | the go/no-go (§7.4) and gates 5–6 |
| `wind-down` | `withdraw`, `sales close` | after judging (§11) |

Scopes accumulate: keep `bootstrap` in the list while deposits remain (the $7,500 after the canary). `airbag mainnet status` prints, for each scope, either `open` or every reason the gate is closed.

## 2. Keys and custody

**Fresh mainnet keys only.** Never reuse `keys/devnet/*`, which are throwaways whose public keys are in the devnet manifest. `airbag mainnet keys` and every mainnet command refuse any key or role address that is also a devnet key.

| role | holder | on chain | behind Squads? |
|---|---|---|---|
| deployer | fresh hot key, **made by hand**: `solana-keygen new --no-bip39-passphrase -o keys/mainnet/deployer.json` | upgrade authority during the deploy; signs `initialize_config` / `initialize_vault` and the set-up transfers | no; its authority moves to Squads right after init, and it is emptied |
| **upgrade authority** | Squads **upgrade** multisig vault, **72 h Squads time lock** | ProgramData of all three programs | **yes** (THREAT_MODEL T17: 3-of-5 hardware keys is the target; 2-of-3 is acceptable for the hackathon, owner's call) |
| **admin** | Squads **admin** multisig vault, **no Squads time lock** | `Config.admin`, `Vault.admin`: tables, `init_vol`, deposits, lifting a pause, withdrawal requests, config/params changes | **yes**. The programs already time-lock config, tables and vault params by 72 h. A Squads time lock applies to every vault of its multisig, so admin and upgrade must be **two multisigs** |
| guardian | a separate key the on-call operator holds: a hardware wallet, or `keys/mainnet/guardian.json` on the operator's laptop, **not** the keeper host | `Config.guardian`, `Vault.guardian`: pause only, cancel a withdrawal | no: a pause must take minutes. A stolen guardian can only pause, and the admin lifts it. THREAT_MODEL's 2-of-3 is the later target |
| treasury | the admin Squads vault, or a team cold wallet | owner of `VaultParams.treasury` (its USDC account receives 20 % of swept fees) | yes (if the admin vault) |
| factory, keeper, prover | hot keys on the keeper host (`airbag mainnet keys`) | `Config.rung_factory`, `VaultParams.keeper`, and the archivist's payer (no on-chain role) | no; minimal SOL. Rotating the factory or keeper is a 72 h config/params change |
| canary wallets A, B | two fresh wallets, ≈ 0.03 SOL and $20 USDC each | A buys, B proves (§7) | no |

**Squads proposals.** When the admin (or guardian) is an address rather than a local key, each of its steps is written to `scripts/mainnet/squads/<time>/NN-<step>.json`, in order. Each file holds:
- the instructions as JSON (program, accounts with signer/writable flags, data);
- an unsigned legacy transaction with the vault as fee payer, in base58 and base64, for an importer.

Propose, approve and execute them **in file order**, then re-run the command, which skips what the chain shows done. The rehearsal executed every such file it wrote (§6.4). The Squads app's import path was not exercised (§12). Sizes are under the Squads limit: tables chunks 971 B as legacy transactions, ≤ 1,213 B inside `vault_transaction_create` (docs/CU_TABLE.md §7).

**Upgrade authority after the deploy** (scripts/mainnet/deploy.md §5): right after the bootstrap's first run has landed `initialize_config` and `initialize_vault`, which need the deployer as upgrade authority:

```bash
solana --url mainnet-beta program set-upgrade-authority <ID> --upgrade-authority keys/mainnet/deployer.json --new-upgrade-authority <SQUADS UPGRADE VAULT> --skip-new-upgrade-authority-signer-check --keypair keys/mainnet/deployer.json
```

Run it for each of the three ids. `airbag mainnet status` must then show `authorityIs: "Squads upgrade vault"` for all three; `sales open` to the public refuses otherwise.

## 3. Verified build, SBPF and pins

### 3.1 Verified build
The steps are scripts/mainnet/deploy.md §1:
1. Freeze the source.
2. `solana-verify build` each program (SBPF v0, platform-tools v1.54).
3. Record the three executable hashes (§13).
4. Deploy exactly those ELFs.
5. After the deploy, check that `solana-verify get-program-hash -um <ID>` equals each recorded hash.
6. Upload the verification PDA through Squads (`solana-verify export-pda-tx`), and `remote submit-job` from a public commit.

Not done yet (gate 10). `solana-verify` is not installed on the build machine (Docker is).

### 3.2 SBPF acceptance (read-only, 2026-11-25)
`solana feature status --url mainnet-beta`, and `airbag mainnet status` → `sbpf`:

| feature | id | mainnet |
|---|---|---|
| SIMD-0178/0189/0377: SBPF v3 deployment and execution | `5cC3foj77CWun58pC51ebHFUWavHWKarWyR5UUik7dnC` | active since slot 428,976,000 |
| **SIMD-0500: disable deployment of SBPF v0, v1, v2** | `B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g` | **inactive** |
| SIMD-0161: disable SBPF v0 execution | (placeholder id in Agave 4.1.2) | inactive |

The three deploy builds are SBPF v0 (ELF flags 0; the CLI reads them). **Mainnet accepts a v0 deploy today.** Re-check right before the deploy: if SIMD-0500 is pending or active, stop.

SIMD-0500 also governs **upgrades**. Once it activates, any upgrade of these programs needs a v3 build. A v3 build of these programs exists (docs/SBF_BUILD.md §5) but has never run in our suites: plan a v3 test pass before any post-launch upgrade.

### 3.3 Pins (read-only, 2026-11-25 14:03 UTC, slot ≈ 473.77M)
The mainnet pins are carried in the config: `ConfigParams` `pm_amm_slot`, `receivers` and `pins[6]`. The localnet genesis reproduces them. `airbag mainnet pins` re-read them on mainnet and **all seven match**. It wrote them to the manifest; `bootstrap` refuses on any drift.

| dependency | pinned slot | mainnet 2026-11-25 | ELF | upgrade authority |
|---|---:|---|---|---|
| pm-AMM `GV1FMG…` | 457,158,853 | = pin | = `spikes/pm-amm/pm_amm.so` (sha256 `cd12a8a7…a457`, 1,513,032 B) + 36,968 B zero padding | `2TBg1fas…` (as on record) |
| Pyth receiver `rec5EKMG…` | 327,047,637 | = pin | = dump (`543b7a43…`) + padding | `6oXTdojy…` |
| Pyth receiver `rec2HHDD…` | 417,825,260 | = pin | = dump (`c5079559…`) | `6oXTdojy…` |
| Wormhole receiver `HDwcJ…` | 441,901,675 | = pin | = dump (`51c30071…`) + padding | `6oXTdojy…` |
| Wormhole receiver `HDw2E…` | 417,825,233 | = pin | = dump (`f9061f03…`) | `6oXTdojy…` |
| Chainlink verifier `Gt9S41…` | 306,675,177 | = pin | = dump (`eb5bcdfa…`) | `AAL4q1SZ…` |
| Hawkeye `RiSeVw3…` | 466,314,629 | = pin | (no local dump: slot and authority only) | `Ghcyhai…` |

The six oracle accounts the localnet genesis copies are **byte-identical** on mainnet: guardian set 1 and the bridge config under both Wormhole receivers, and both receiver configs. The pm-AMM DAO's USDC account `HdLPMNJ9…` exists.

`pins` refuses (exit 1) when:
- a slot moved, i.e. the dependency was redeployed: review its bytecode, then update `cli/src/localnet/genesis.ts` `PINS` (the localnet must keep reproducing mainnet) before `initialize_config`;
- an ELF differs;
- a receiver config's Wormhole program, data sources, fee or quorum changed.

A changed guardian-set byte or upgrade authority is a warning. **Re-run `pins` right before the bootstrap.**

## 4. Budget

From `airbag mainnet budget` (the current build's sizes, with the tables hardening). It assumes 20 rungs (8 Hit Board, 2 weekend-cover rungs on each of the two weekends before judging, and 2 canary rounds × 4), 10 fixings, and keepers running 36 days (30 Nov → early January).

**SOL: fund the deployer with ≈ 20.2 SOL.** Of that, ≈ 17.8 SOL comes back and ≈ 2.6 SOL is sunk.

*What the deployer pays out:*

| item | SOL |
|---|---:|
| program rent: rungs 5.3820, vault 6.0499, claims 4.5789 (`max-len` = the ELF; the deploy rungs is 772,968 B, phase-3b builds of 2026-12-06) | 16.01 |
| role top-ups by `bootstrap`: factory 1.5, prover 0.5, keeper 0.3, admin vault 0.1, guardian 0.02 | 2.42 |
| PDA top-ups by `bootstrap`: MarketAuthority 0.6 (≈ 15 markets; re-run `bootstrap` to top up), VaultAuthority 0.03 | 0.63 |
| deployer set-up (Config, Vault, pools, stage, USDC accounts) 0.07 + deploy fees ≈ 0.15 | 0.22 |
| margin (also covers the MarketAuthority top-up past 15 markets) | 1.0 |
| **total** | **≈ 20.2** |

*Where it ends up:*

| | SOL | how |
|---|---:|---|
| **sunk: rent** | ≈ 1.24 | per rung: the pm-AMM market 0.0392, which is locked forever, + our rung accounts 0.0144 (no close instruction) + the LpPosition 0.0019 (refunded to the VaultAuthority PDA, where it stays). Per fixing 0.0059. Deployment accounts 0.07. SOL on the PDAs can never be moved out: no instruction does it |
| **sunk: fees** | ≈ 1.33 | deploy ≈ 0.15; Squads ≈ 0.1, paid by the members who create the multisigs; keepers ≈ 0.03/day × 36 days (sampler posts and `vol_sample` ≈ 0.02/day, proofs, checkpoints, re-anchors; the re-anchor budget caps the worst case at 0.48/day) |
| **recoverable** | ≈ 17.81 | program rent 16.01 at wind-down (`solana program close`, permanent, §11); rung lookup tables ≈ 0.18 (the keepers' close-out); the unspent hot-key balances and the margin (`solana transfer`) |

**USDC** (team deposit **$8,000**: $500 before the canary, $7,500 after its go/no-go)

| item | USD | kind |
|---|---:|---|
| reserve | 3,000 | **at risk**. It pays claims and is expected back with a profit: FINDINGS_v2 Recoverable-first +$487 / +$609 (realistic / caps); 1-in-100 month −$471 / −$782; −$1,544 / −$1,889 if outsiders win every re-pricing race |
| seeds at peak: weekend cover 2 × $1,000 + 8 Hit Board × $250 | 4,000 | **recoverable**, back at each final lock minus leakage (expected ≈ $99). Exposed to the pm-AMM program and its single upgrade key |
| canary seeds: $50 × 4 per round | 200 | recoverable after each round |
| margin (free reserve) | 800 | recoverable (72 h withdrawal) |
| canary wallets A and B | ≈ 40 | the team's own claims: premiums go to the vault and pools (≈ 1 % pm-AMM DAO fee sunk) |

**Sunk, outside the chain**
- Hermes: ≈ $500/month, required. Active from about 28 Nov to early January, which is two billing months if billed monthly: ≈ $1,000.
- RPC: the paid windows of gate 12; the owner prices them.
- App, indexer and geofence hosting.
- Promo credits ≈ $150, optional.

FINDINGS_v2 budgeted Hermes + RPC together at $1,400. Its expected all-in for Recoverable-first is −$1,062 / −$984: the vault is expected to make money, and the sunk costs outweigh it at this size.

## 5. Timeline

Back-computed from **public sales open Tue 2026-12-01 00:00 UTC**. Today is Wed 2026-11-25. Durations include slack; each "last safe" time is the latest a step can **finish** and still hold the open.

**The implemented timeline is variant B with a 1 h cancel window:** the very first tables version can be activated **1 h** after `update_tables(1)` lands (`activates_at = staged_at + min(timelock_s, 1 h)`, docs/TABLES.md V2.19 S3, which amends V2.18's "at once"). In that hour the admin (Squads) can withdraw a mistaken v1 with `cancel_tables`; after it, `activate_tables` is permissionless. Every later version waits the 72 h timelock from its staging (`tables_activation_eta`, V2.19 S4: a version staged before the first activation still waits `staged_at + 72 h` once v1 is active). `airbag mainnet status` shows the effective ETA (`tablesV1.effectiveActivatesAt`), and the bootstrap re-run before it reports the ETA and stops.

*Historical note, variant A:* the code before V2.18 made the first version wait the config timelock as well (the first rehearsal showed `activates_at − staged_at` = 259,200 s and an early `activate_tables` refused with 7038, `TimelockNotElapsed`), which put the tables proposals on Fri 27 Nov 04:00 and the source freeze on Thu 26 Nov. It no longer applies.

Nothing can be seeded or sold before activation: `seed_rung` and `vol_sample` require the active Tables. So the sampler starts at activation, and σ̂ is warmed with `init_vol` at the current realised σ̂ instead of a week of samples.

| step | last safe (UTC) | takes |
|---|---|---|
| gate 1: **owner's funding confirmation** | **Sun 29 Nov 12:00** | — |
| gate 9: source frozen (review fixes; the independent re-review of the tables hardening done) | Sun 29 Nov 16:00 | — |
| gate 10: verified build, hashes recorded; SBPF re-checked | Sun 29 Nov 20:00 | 1–3 h |
| deployer funded (≈ 20.2 SOL); gate 12 (paid RPC) | Sun 29 Nov 21:00 | — |
| deploy the three programs + checks (scripts/mainnet/deploy.md §2–4) | Sun 29 Nov 23:30 (start by 21:30) | 1–2 h |
| gates 2–3 (Squads admin and upgrade multisigs, guardian); `mainnet keys`; `pins` re-run; approval `bootstrap` | Sun 29 Nov 23:30 | — |
| `bootstrap --yes-mainnet` run 1: Config, Vault, accounts, SOL; proposals 1–8 written; $500 USDC in the admin vault | Mon 30 Nov 01:00 | 15 min |
| gate 13; **proposals executed in order: 6 tables chunks, `update_tables(1)`, `team_deposit`** | **Mon 30 Nov 03:00** | 1–3 h of signatures |
| **first-tables cancel window** (V2.19 S3): `airbag mainnet status` shows `tablesV1.effectiveActivatesAt` = staged + 1 h; check the staged params hash; `cancel_tables` (Squads) only if v1 is wrong | Mon 30 Nov 04:00 | 1 h |
| upgrade authority → Squads upgrade vault (deploy.md §5) | Mon 30 Nov 04:30 | 10 min |
| gate 4: Hermes key; `run.sh factory once --dry-run`, `run.sh archivist once --dry-run` | Sun 29 Nov 22:00 | — |
| **activation**: `airbag mainnet sigma`, then `bootstrap --yes-mainnet --sigma …` sends `activate_tables` (the first version, once its 1 h window has passed; a re-run before the ETA reports it and stops) and writes the `init_vol` proposals | **Mon 30 Nov 04:10** | 10 min |
| `init_vol` proposals executed; `mainnet env`; archivist, factory (canary schedule) and indexer started; sampler fresh | Mon 30 Nov 05:00 | 1 h |
| approval `canary`; `sales open --canary` executed at a 2-hour boundary | **Mon 30 Nov 06:00** | — |
| canary: 2 rounds of 4 two-hour rungs, a stranger proof, settlement, expiry, collect (§7) | Mon 30 Nov 16:00 | ≈ 5.5 h + slack |
| `sales close` (guardian); `canary report --write` passed; committed | Mon 30 Nov 17:00 | — |
| **go/no-go**: gates 5–6; approval `open-sales`; `deposit --usd 7500` executed | **Mon 30 Nov 18:00** | 1 h |
| factory → `recoverable-first.json` (`mainnet env --schedule launch`): 8 Hit Board rungs seeded, sales still paused; app built (not published) | Mon 30 Nov 21:00 | 30 min |
| `sales open` proposal approved, waiting only for execution | Mon 30 Nov 23:30 | — |
| **public sales open**: execute it, re-run `sales open --yes-mainnet` (manifest → `deployed`), commit, publish the app | **Tue 1 Dec 00:00** | — |

Every step from the deploy on can move earlier: with the funding and the source freeze closed sooner, the activation follows the tables proposals by the 1 h cancel window, so the canary can run any time before Mon 30 Nov. **If Mon 30 Nov 04:00 is missed**, the open moves by about the same amount (the canary still needs ≈ 12 h after the activation); traction only counts from Dec 1, so a later open stays inside the event.

**After the open**

| when (UTC) | what |
|---|---|
| Fri 4 Dec 20:00 → Mon 7 Dec 00:00 | first weekend-cover window (BTC, SOL down, k 1.6, $1,000 seeds; the factory creates it at 20:00) |
| Mon 7 Dec | scale-up decision (§9.1). Balanced's tier cap needs `queue_params`, which applies after 72 h, so Thu 10 Dec at the earliest |
| Tue 8 Dec | the OrbitFlare free RPC ends: switch the keepers', indexer's and app's RPC |
| Wed 9 Dec 19:00, Thu 10 Dec 13:30 | FOMC, CPI: in the tables as event windows (add-on, and sales lock ±5 min around each print) |
| ≈ Tue 15 Dec | judging deadline (unconfirmed) → wind-down (§11) |
| Fri 1 Jan 2027 00:00 | the Hit Board rungs end; claims expire 1 h later; final collect |
| ≈ Mon 4 Jan | the last 72 h team withdrawal executes; ALTs closed; programs closed if decided (§11) |

## 6. Deploy and bootstrap

### 6.1 Deploy
scripts/mainnet/deploy.md has the exact commands, the checks before and after, recovery and the wind-down close. The deployer must be the upgrade authority until the bootstrap's init steps land.

```bash
solana --url mainnet-beta program deploy target/deploy/airbag_rungs.so --program-id keys/programs/AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2.json --keypair keys/mainnet/deployer.json --upgrade-authority keys/mainnet/deployer.json --with-compute-unit-price 20000 --max-sign-attempts 20
solana --url mainnet-beta program deploy target/deploy/airbag_vault.so --program-id keys/programs/AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6.json --keypair keys/mainnet/deployer.json --upgrade-authority keys/mainnet/deployer.json --with-compute-unit-price 20000 --max-sign-attempts 20
solana --url mainnet-beta program deploy target/deploy/airbag_claims.so --program-id keys/programs/AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe.json --keypair keys/mainnet/deployer.json --upgrade-authority keys/mainnet/deployer.json --with-compute-unit-price 20000 --max-sign-attempts 20
node cli/dist/main.js mainnet status     # deployed, authority = deployer, on-chain bytes = --builds, rungs isDeployBuild true
```

`target/deploy/` must hold the **verified** build's ELFs. On mainnet all three programs are deploy builds: never the `devnet`-feature rungs build, which `bootstrap` refuses.

### 6.2 Bootstrap (sales stay paused)

```bash
node cli/dist/main.js mainnet pins                                   # re-check: exit 0
node cli/dist/main.js mainnet bootstrap --dry-run --simulate         # every transaction built, signed, sized and simulated; nothing sent
node cli/dist/main.js mainnet bootstrap --yes-mainnet --deposit 500 --priority-fee 20000
#   then in Squads: propose, approve and execute scripts/mainnet/squads/<time>/01 … 08 in order
node cli/dist/main.js mainnet bootstrap --yes-mainnet --sigma BTC=…,SOL=…   # re-run ≥ 1 h after update_tables(1): activate_tables + 2 init_vol proposals (§6.3)
```

**Checked first** (a dry run lists these as warnings; a send refuses):
- every role address is present, and admin ≠ guardian;
- the recorded pins equal the expected mainnet pins, and the live pins check passes;
- all three programs are deployed, the on-chain bytes equal `--builds`, and rungs is the deploy build;
- the deployer is still the upgrade authority wherever an init step is pending;
- the pm-AMM DAO's USDC account exists.

**Then**, each step skipped when the chain shows it done:

0. deployer: USDC accounts for the treasury, admin, prover, keeper and factory; SOL top-ups (§4; a balance under half its target goes back up to the target).
1. deployer: staged `ConfigParams` (2 × `stage_write`) → `initialize_config`:
   - `default_config_params(admin, guardian, factory)`;
   - **mainnet pins** (§3.3), **USDC** `EPjFWdd5…`;
   - **timelock 72 h**, **re-pin delay 24 h**;
   - `PolicyParams::DEFAULT`: rungs ≥ 1 h, sales close T − 10 min, final lock T − 5 min, challenge 10 min, arm delay 30 s, proof grace 1 h; a buy, seed or re-anchor cites a print ≤ 8 s old and ≤ 2 s ahead of the clock (`buy_max_staleness_s` 8, the cap `validate_config` enforces; docs/TABLES.md V2.13).
   `initialize_config` leaves **sales paused**.
2. deployer: `initialize_vault(VaultParams::recoverable_first)`:
   - tier caps $100 / $250 / $500 (tier 0);
   - rung cap 25 % of reserve; class split cover ≤ 30 % / ladder ≤ 70 %;
   - max seed $5,000; drawdown breaker 10 % / 24 h;
   - timelock 72 h.
3. admin (Squads): the calibrated **`tables/launch-v2.json`** (format v2 with the hardening revisions, params hash `8495e231…`, λ 0.30, half-life 168 h, k margin 27 bps since V2.19), 6 `stage_write` chunks → `update_tables(1)`.
4. anyone (the deployer pays): `activate_tables`, 1 h after the first version's staging (`activates_at` = the staging second + min(timelock, 1 h), docs/TABLES.md V2.19 S3; the admin can `cancel_tables` in that hour; §6.3).
5. admin: `init_vol` BTC and SOL at `--sigma`, once the tables are active.
6. admin: `team_deposit` of `--deposit` ($500 for the canary).

The bootstrap **never lifts the pause**. The manifest gets the programs, the roles and a note, and stays **`not-deployed`**, so the public app offers nothing.

### 6.3 Activation and σ̂
One hour after the `update_tables(1)` proposal has executed (the first version's ETA is its staging second + 1 h, docs/TABLES.md V2.19 S3; `airbag mainnet status` prints it as `tablesV1.effectiveActivatesAt`). Use the hour to check the staged tables (`tablesV1`, the params hash); if they are wrong, the admin proposes `cancel_tables` before the ETA. A bootstrap re-run before the ETA reports it and sends nothing for this step:

```bash
node cli/dist/main.js mainnet sigma        # the calibration's EWMA (168 h half-life, 14-day warm-up) on Binance 5-minute closes
node cli/dist/main.js mainnet bootstrap --yes-mainnet --sigma BTC=64.31,SOL=82.01   # activate_tables (sent) + 2 init_vol proposals
```

On 2026-11-25 `sigma` read **BTC 64.31 %, SOL 82.01 %**; the devnet defaults are 50 / 80. σ̂ also sets each rung's k bucket, so **re-run `sigma` at activation**. With a 168 h half-life, the sampler alone would need about a week to warm up.

### 6.4 Rehearsal (local, 2026-11-25)

```bash
node cli/dist/main.js mainnet rehearse     # ≈ 30 s; --keep leaves the validator up (`airbag mainnet rehearse-stop`)
node cli/dist/main.js mainnet rehearse --wait-eta   # ≈ 1 h more: waits out the first tables version's ETA and finishes the bootstrap
```

The validator is mainnet-shaped:
- the **three deploy builds** (rungs with the 72 h / 24 h floors);
- the dependencies' mainnet ELFs at the **mainnet slots**;
- USDC at its mainnet address;
- the admin an **external address** (a Squads stand-in: the CLI writes its steps as proposal files, and the rehearsal executes each file signed by the stand-in key);
- a local guardian key.

**Since V2.19 S3 (2026-12-06)** the first tables version waits 1 h, and the rehearsal checks that window instead of an immediate activation: the re-run after `update_tables(1)` finds v1 staged with `activates_at = staged_at + 3,600` and reports `activate_tables` pending at that ETA; `activate_tables` is refused before it in simulation (7038, `TimelockNotElapsed`); `cancel_tables` signed by the admin stand-in is accepted in simulation (never sent). `solana-test-validator` has no clock warp (`--warp-slot` keeps the parent's unix timestamp, and the clock follows the vote timestamps, i.e. wall time), so **by default the activation stays pending**: the steps that need active tables (the activation re-run, `init_vol`, the second-version timelock, `sales open --canary`) are skipped and listed in the report, and the post-ETA activation is covered by the LiteSVM test `tables_v2.rs` (`set_time`). `--wait-eta` waits for the validator clock to pass the ETA (≈ 1 h of wall time) and runs them as below. The results below are from the run before S3 and have not been re-measured on the new build.

**Phase-3b result** (2026-12-07 00:54 UTC, the deploy builds `7cf52849…` / `b01cbbbb…` / `cf04d58a…`, default run without `--wait-eta`): **19 / 19 steps passing in 27 s**: v1 staged with `activates_at = staged_at + 3,600`, `activate_tables` refused before it, `cancel_tables` by the admin stand-in accepted in simulation, the activation reported pending (the post-ETA path is the LiteSVM `tables_v2.rs` test).

Result on the build with the tables hardening (before V2.19): **21 / 21 steps passing** (37 s, and 28 s on the end-of-phase re-run after `scripts/.qa/20261125T161838Z`) (`scripts/mainnet/.rehearsal/report.json`):
- **keys**: hot keys created, cold roles recorded.
- **pins `--write`**: passed (Hawkeye absent locally).
- **bootstrap `--dry-run --simulate`**: 14 transactions planned (6 deployer, 8 Squads), nothing sent.
- **bootstrap**: 6 deployer transactions sent:
  - USDC accounts, SOL;
  - 2 config chunks;
  - `initialize_config`, `initialize_vault`.

  8 proposal files written; all 8 executed from the files (6 tables chunks, `update_tables(1)`, `team_deposit`).
- **Re-run with `--sigma`**: `activate_tables (v1)` **sent at once** (the first version, V2.18; since V2.19 S3 only after its 1 h window, with `--wait-eta`), and 2 `init_vol` proposals written and executed. A third run sent only an admin SOL top-up (the stand-in had paid the stage, Tables and VolState rent) and listed nothing pending.
- **On chain**: timelock 259,200 s and re-pin 86,400 s; the mainnet pins and USDC; admin = the Squads stand-in; sales paused; **Tables v1 active with `activates_at` = `staged_at`** (now `staged_at + 3,600`, V2.19 S3); vault timelock 72 h; $500 deposited.
- **A second tables version waits the timelock**: v2 staged by the admin stand-in (6 chunks, `update_tables(2)`) has `activates_at − staged_at` = 72 h, and `activate_tables(2)` is refused before it, `Custom 7038` (`TimelockNotElapsed`).
- **`sales open --canary`**: its preconditions now pass (tables active, samplers, deposit); written as one Squads proposal and not executed, so sales stay paused.
- **`deposit --usd 100`** (proposal, executed): deposits $600.
- **`withdraw --usd 50`**: the request queued with an ETA of +72 h; `--execute` refused in simulation (7038); `--cancel` sent by the guardian key.
- **Upgrade authority** moved to the upgrade-vault stand-in with `solana program set-upgrade-authority`; `status` reads it.
- **`canary checklist` / `report`**: the reserve reconciles to the cent ($600 = books); the canary has not passed (no rungs).
- **The rehearsal manifest** stayed `not-deployed`, with the approval block untouched.

The activation itself was rehearsed on the deploy build before V2.19 (above); since S3 the default rehearsal checks the 1 h window and the full activation runs with `--wait-eta`. The path after it (sampler, factory, a buy, the archivist) ran on the devnet-feature build in docs/DEVNET.md §13 (16/16 on the hardening build); the mainnet canary is its first run on the deploy builds.

## 7. Canary (team only, $50 seeds)

The goal is one full cycle on mainnet with the team's money before anyone else can buy:

> **buy → touch or no touch → `prove_touch` by a different wallet → settle by fixing → collect → reconcile the vault P&L to the cent → a DAO fee receipt visible.**

The programs cannot restrict who buys. "Team only" means three things:
- the window is short and unannounced;
- the public app still reads `not-deployed` and offers nothing;
- the only rungs are the canary's.

### 7.1 Set-up
1. Bootstrap complete: tables active, both samplers fresh, $500 deposited. Upgrade authority on Squads. Approval scope `canary`.
2. `node cli/dist/main.js mainnet env` (canary schedule), then `export HERMES_API_KEY=…` in the shell.
3. Start the keepers and the indexer:
   - `scripts/mainnet/run.sh archivist`;
   - `scripts/mainnet/run.sh factory`, running **`keepers/rung-factory/config/mainnet-canary.json`**: BTC and SOL, down and up, k 1.0, **$50 seeds**, two-hour rolling rungs created only while ≥ 65 min remain;
   - `scripts/mainnet/run.sh indexer`.
4. `node cli/dist/main.js mainnet canary checklist`: every step with its live state.
5. `node cli/dist/main.js mainnet sales open --canary --yes-mainnet` (an admin proposal), executed just before a two-hour boundary, e.g. 06:00. The factory then creates 4 rungs.

**Pricing of the canary rungs under the tables hardening** (measured through the SDK + WASM engine on `launch-v2`, σ̂ p10/p50/p90, BTC and SOL, down and up, created with 3,900–7,200 s left):
- **Sellable:** every point with D\* ≥ 1 % (all with ≥ 30 min left at a fixed spot); 0 up refusals (v̂·s² is far below k at 2 h). The 2 s future skew and the 8 s staleness cap leave the keepers' 3 s `freshPrintS` unchanged.
- **Overprice from the 25 bps k margin:** at 2 h, v̂ is small, so the bracket spans k ± 0.37 (BTC) or ± 0.22 (SOL), two to four k buckets. Premium model (2·D\*·m) against the print's own bucket at creation: **median × 1.19** (p90 × 1.35, max × 2.02) for class-other rungs; × 1.43 (max × 2.88) for a rung ending Monday 00:00 (one round in 84). With the old 10 bps margin it was × 1.10 (p90 × 1.15). Over the rung's life, at 30 min left, up to × 1.98. This is the team paying its own vault ($1–5 covers); it does not change the launch grid (V2.14: launch median 1.148).

### 7.2 The cycle (each round ≈ 3 h 20 min from the window start; rounds start every 2 h)

| step | how | what passes |
|---|---|---|
| buy | wallet A: `AIRBAG_CLUSTER=mainnet node cli/dist/main.js buy --rung <R> --cover 5 --keypair <A> --i-understand-real-funds` on each canary rung, more than 10 min before T. The price-impact band may refuse $5 against a $50 pool: lower the cover ($1 minimum) | a Claim per rung |
| touch / no touch | the rungs run to T. The factory puts each barrier at k 1.0 (D\* ≈ 13–16 %, touch odds ≈ 30 %), so a round of 4 usually has both outcomes | — |
| `prove_touch` by a different wallet | the archivist proves within seconds with the prover key; or wallet B: `node cli/dist/main.js prove --keypair <B> --i-understand-real-funds` (AIRBAG_CLUSTER=mainnet). Then `node cli/dist/main.js verify <signature>` must pass: router set 1, WASM verifier | the claim is **Paid**; the proof's fee payer ≠ A |
| settle by fixing | the archivist records 5 checkpoints (T … T + 60 s); each takes 10 min to become final; `settle_rungs` at about T + 11 min | the rung is settled by the **median of 5 checkpoints** (not the 72 h fallback) |
| expiry | no touch → `expire_batch` at T + 1 h | the claim is **Expired** |
| collect | the factory: `final_lock` at T − 5 min, `collect` after resolution and again after expiries | no YES/NO of the rung left in the vault; USDC collected |
| reconcile | `canary report` | reserve = deposits − withdrawals − seeds + collected + loadings − payouts + the reserve's share of swept fees, **within one cent** |
| DAO fee | `canary report` reads each canary buy | the buy transaction credited the pm-AMM DAO's USDC account |

If no rung touched in round 1, run round 2. The report wants at least one Paid claim with a stranger proof, and recommends one Expired claim.

### 7.3 Close and report

```bash
node cli/dist/main.js mainnet sales close --yes-mainnet               # guardian: sales paused again (payouts, expiries, settlement continue)
node cli/dist/main.js mainnet canary report                           # exit 0 = passed
node cli/dist/main.js mainnet canary report --write                   # writes scripts/mainnet/canary/report-<time>.json and the manifest's canary.status
```

Commit the report and the manifest: the report is the evidence. Stop the canary schedule only once its rungs are collected. The launch schedule's factory also finishes any live rung it finds.

### 7.4 Go/no-go (owner)
- **Go** when all of these hold:
  - `canary.status` is `passed`;
  - `airbag verify` passed on the payout;
  - nothing unexplained in the indexer's `/v1/vault` reconciliation (`airbag_reserve_unexplained_usdc_base_units` = 0);
  - no alarm fired that the canary did not explain;
  - gates 5–6 are done.
- **Then**: add `open-sales` to the approval scope, `deposit --usd 7500`, and switch the factory to the launch schedule (§8).
- **No-go**: stay paused. Fix, re-run the canary, or wind down (§11).

## 8. Go-live checklist (Mon 30 Nov 18:00 → Tue 1 Dec 00:00)

**Keepers** (`scripts/mainnet/run.sh`; it sets `AIRBAG_CLUSTER=mainnet` and adds `--i-understand-real-funds` only to `run`/`once` without `--dry-run`):
- ☐ `node cli/dist/main.js mainnet env --schedule launch`, then restart the factory: `recoverable-first.json` creates the **8 year-end Hit Board rungs**, BTC/SOL × down/up × k 0.45/0.9, $250 each. Weekend cover follows from Fri 20:00.
- ☐ archivist-prover running: intake from Hermes SSE and push reads, proofs, checkpoints, settlement, expiries.
- ☐ `HERMES_API_KEY` exported in the keepers' shell (never in a file). Without it they exit 4.
- ☐ hot-key SOL above half of target (`mainnet status` → `solBalances`). The factory pays the sampler and re-anchors.
- ☐ `AIRBAG_METRICS_PORT` set: `/metrics`, `/healthz`, `/status.json` reachable from the monitoring host only.

**Indexer**:
- ☐ `scripts/mainnet/run.sh indexer`, with `AIRBAG_DEPLOYMENT` = the mainnet manifest and `AIRBAG_TEAM_WALLETS` = every role plus canary wallets A and B, so the dashboard separates team flow.
- ☐ public URL behind your reverse proxy for `NEXT_PUBLIC_INDEXER_URL`.

**App**:
- ☐ `NEXT_PUBLIC_DATA=live NEXT_PUBLIC_CLUSTER=mainnet-beta NEXT_PUBLIC_INDEXER_URL=https://<indexer> NEXT_PUBLIC_GEO_URL=https://<geo endpoint> pnpm --filter ./app build`
- ☐ the app fetches `/deployments/mainnet.json` at runtime (or `NEXT_PUBLIC_AIRBAG_MANIFEST_URL`), and until its `status` is `deployed` it shows the note and offers nothing. So build and stage the app in advance. At 00:00 publish the manifest that the last `sales open --yes-mainnet` run set to `deployed`.
- ☐ Phoenix features stay off (`features` all false).

**Alarms** (page someone for each):

| alarm | source | action |
|---|---|---|
| `airbag_alarm{kind="no_full_print"}` (no Full print for 15 s) | archivist | check Hermes, RPC; buys and proofs need fresh prints |
| `airbag_alarm{kind="vol_blocked"}` / `airbag_factory_vol_lag_seconds` > 600 | factory | Hermes exact-second prints; after 30 min `VolStale` stops buys, seeds and re-anchors |
| `airbag_alarm{kind="reserve_coverage"}` (< 1) | archivist | **pause** (§10). I1 should make this impossible |
| `airbag_alarm{kind="reanchor_budget"}` | factory | a rung is out of band and its budget is spent: review, raise the cap or pause that rung's sales |
| `airbag_keeper_last_tick_seconds` stale > 60 s, `/healthz` down | both keepers | restart; anyone can run `airbag prove`, `settle_rungs` and `expire_batch` |
| `airbag_keeper_sol_lamports` below half its target | both keepers | top up (re-run `bootstrap --yes-mainnet`) |
| `airbag_reserve_unexplained_usdc_base_units` ≠ 0 | indexer | reconcile (`canary report --max-seed 5000 --no-tx`); pause if unexplained |
| `airbag_indexer_lag_slots` high, `airbag_indexer_up` 0 | indexer | the dashboard is stale |
| `airbag_tables_pending_version` > 0 | indexer | a table change is staged: confirm it is ours (72 h to cancel) |
| `/v1/upgrades` shows a loader instruction on the pm-AMM or our programs | indexer | §10.4 |
| breaker trips (`airbag_factory_breakers_total`) | factory | §10.2 |

**Dashboards**:
- the indexer's `/v1/dashboard` and `/v1/vault` (reconciliation);
- `/v1/calibration` (predicted vs realised touches, Brier) and `/v1/volume` (outside vs team, fee-paying vs fee-free);
- `/v1/tables`;
- Prometheus on the keepers' `/metrics`;
- `airbag mainnet status` every morning.

**At 00:00 UTC**: execute the `sales open` proposal, then `node cli/dist/main.js mainnet sales open --yes-mainnet` (it sees the chain open and sets the manifest to `deployed`). Commit, publish the app, and post the status note.

## 9. Gates after the open

### 9.1 Scale-up to Balanced
Only after **one live weekend** (Fri 4 Dec 20:00 → Mon 7 Dec 00:00) that lands:
- **inside calibration**: the realised touch rate is within the table's predicted band (`/v1/calibration`, `airbag_calibration_*`);
- with **vault P&L ≥ 0**;
- with **arbitrage leakage ≤ 15 %** of the FINDINGS_v2 benchmark (§1.1: Σ V₀/2 per rung, the corrected pool value). Measure leakage per weekend rung from `canary report --since 2026-12-04T20:00:00Z --max-seed 5000`, as seeded − collected net of the claims' flows, against that benchmark.

If all three hold:
1. `deposit` +$5,000 to the reserve (instant), plus the seeds;
2. `queue_params` for tier 1 ($250): a Squads proposal, applied after 72 h, so Thu 10 Dec at the earliest;
3. `init_vol` ETH;
4. `balanced.json`, which adds ETH and needs Hermes for ETH (its push feed is sparse).

That totals +$5K reserve and +$3K seeds (FINDINGS_v2). No table roll is needed, because ETH is in `launch-v2`.

### 9.2 Stop gates (pause, then decide)
- Measured leakage > 15 % of the benchmark: stop re-seeding (factory `create: false`).
- Realised touches outside calibration, or the vault P&L for the weekend below FINDINGS_v2's 1-in-100 month (−$782 at caps): `sales close`, review.
- The drawdown breaker (10 % / 24 h) trips: stay paused until reviewed.
- Any unexplained reserve movement, a reserve-coverage alarm, or a reconciliation miss over one cent: `sales close --reanchor`.
- Keepers down, or no Full print, for more than 10 min during a window: `sales close`. Proofs remain anyone's to post.
- A legal or compliance instruction: `sales close`, and take the app down.

**Table rolls during the hackathon**: avoid. A roll that changes the smile moves every pool anchor at once. Each pool then needs vault inventory or keeper dry powder (off in the shipped schedules) to re-price, and buys stay refused on any pool the keeper cannot reach (docs/QA-p1.md §9). With the 72 h timelock, a roll staged on Dec 1 activates on Dec 4, in the first weekend. If one is unavoidable, fund and enable `dryPowder` first and stage it to activate on a weekday.

## 10. Incident playbook

Detect, contain, communicate (a status note within 1 h, logged in BUILD_LOG.md), fix through Squads (72 h; there is no emergency upgrade path by design), disclose (THREAT_MODEL §9). **A pause never stops payouts, expiries or settlement.**

### 10.1 Pause (guardian)

```bash
node cli/dist/main.js mainnet sales close --yes-mainnet              # new sales stop
node cli/dist/main.js mainnet sales close --reanchor --yes-mainnet   # and re-anchoring (keeper compromise, pm-AMM change)
```

- With `keys/mainnet/guardian.json` this sends at once. A hardware-wallet or Squads guardian gets a proposal file instead.
- `set_pause` accepts a durable nonce only when it pauses, so a pre-signed emergency pause works.
- Only the admin lifts a pause: `sales open --yes-mainnet`, a Squads proposal.

### 10.2 Breakers
`trip_breaker` is permissionless and the factory trips the breakers when their on-chain condition holds. They stop new sales only.

| breaker | condition | clears |
|---|---|---|
| 0 | pm-AMM ProgramData slot ≠ pin: all sales halt, and every pm-AMM CPI refuses (seed, re-anchor, sell-back, collect) | `clear_pm_amm_halt` (anyone) once the live build matches the pin again |
| 1 | a 4σ move between grid points 300 s apart | the asset's cooldown |
| 2 | two prints ≥ 30 s apart, both wider than 25 bps | cooldown |
| 3 | 24 h drawdown > 10 % of the reserve | the window; review before reopening |

### 10.3 Oracle outage
- **A Pyth dependency is redeployed** (a receiver or its Wormhole receiver):
  1. Anyone calls `flag_dependency_change`. Proofs, checkpoints, settlement, expiries, sales, sampling and re-anchoring stop, and the proof window keeps growing.
  2. Review the new bytecode, then re-allowlist through the **24 h** pin-only queue: `propose_repin` (Squads admin) → `apply_repin` (anyone), with the four ProgramData accounts matching.
  3. `airbag mainnet pins` shows the drift.
- **Hermes down or the key revoked**: the keepers fall back to the ledger scrape and push reads, but the sampler blocks, and after 30 min `VolStale` stops buys, seeds and re-anchors. Proofs still work from push accounts or scraped prints. Restore Hermes; nothing to do on chain.
- **RPC down**: switch `AIRBAG_RPC_URL` (keepers, indexer) and the app's RPC.

### 10.4 pm-AMM upgrade detected
Watch `/v1/upgrades` and breaker 0. The pm-AMM has a single upgrade key and is unaudited (THREAT_MODEL T13).
1. Breaker 0 halts sales and every pm-AMM CPI. Claims keep paying from the reserve, and expiries continue (they never call the pm-AMM).
2. `sales close --reanchor --yes-mainnet`; page the owner; contact Spark.
3. Dump the new ELF and diff it against `spikes/pm-amm/pm_amm.so` (`airbag mainnet pins` reports the new slot).
4. Decide:
   - re-pin through the **72 h** config (`propose_config` with the new `pm_amm_slot`), after review;
   - or wait for a rollback (`clear_pm_amm_halt`).
   Until one of them, the seeds and the vault's YES/NO stay in the pm-AMM: `collect` is a pm-AMM CPI.

### 10.5 Keys
- **Keeper or factory key leaked**: stop it, then `sales close --reanchor`. Rotate through `queue_params` (keeper) or `propose_config` (factory), each 72 h, both Squads. Seeds and re-anchors are band-checked on chain.
- **A Squads member compromised**: remove the member in Squads. Every queued change is public for 72 h: `cancel_config`, `cancel_tables`, `cancel_params`, `cancel_repin` (admin); the guardian can cancel a withdrawal.

## 11. Wind-down after judging (≈ 16 Dec → early January)

1. **Stop creating rungs**: run the factory with a copy of the schedule that sets `"create": false`. Keep it running: it still samples, re-anchors, final-locks, collects and sweeps fees.
2. **Stop sales**: `sales close --yes-mainnet` (approval scope `wind-down`), app note updated, manifest note.
3. **Let claims expire**:
   - weekend-cover rungs end on Mondays;
   - the 8 Hit Board rungs end **Fri 1 Jan 2027 00:00**, settle at about 00:11 and their open claims expire at 01:00.
   There is no early exit for the seeds: liquidity leaves a pool only at `final_lock` (T − 5 min), so the wind-down cannot finish before 1 Jan.
4. **Withdraw free reserve** (72 h each; destination fixed at request):
   - `node cli/dist/main.js mainnet withdraw --usd <free> --to <TREASURY OWNER> --yes-mainnet`, a Squads proposal;
   - after the ETA: `node cli/dist/main.js mainnet withdraw --execute --yes-mainnet` (anyone);
   - one tranche after sales stop (free reserve only: what backs open claims stays locked), and the rest after 1 Jan, so ≈ 4 Jan.
5. **Close ALTs**: the keepers deactivate and close their rung and claims tables on their own, 10 min after each rung finishes plus the slot-hashes cool-down (keepers/README.md "Lookup-table close-out"). Keep both keepers running until `airbag_alt_tables` shows only the deployment table. Rent returns to the factory and prover wallets.
6. **Recover SOL**: `solana transfer` what the hot keys and the guardian hold to the treasury owner. SOL on the MarketAuthority and VaultAuthority PDAs cannot be moved (§4). Team claims: `close_claim` returns each claim's rent to its owner.
7. **Close the programs (owner's decision, permanent)**:
   - **for**: returns **16.01 SOL**;
   - **against**: the ids can never be redeployed, and every on-chain record stays readable but frozen. THREAT_MODEL T17 planned `airbag_rungs` to become immutable instead.
   - Only when every claim is terminal, `locked_total` = 0 and the reserve is withdrawn. The upgrade authority is the Squads upgrade vault, so this is a vault transaction under its 72 h time lock (scripts/mainnet/deploy.md §7).

## 12. Gaps

1. **Verified build not done**:
   - `solana-verify` is not installed here;
   - the `solana-verify build -- --arch v0 --tools-version v1.54` form must be checked against the installed version;
   - whether its image reproduces SBPF v0 with platform-tools v1.54 is unknown.
   The deploy is blocked on it (gate 10).
2. **The first-tables-version change (variant B) is implemented** (docs/TABLES.md V2.18) and rehearsed (§6.4); it is part of the tables hardening the independent re-review covers before the source freeze (Sun 29 Nov 16:00 UTC). V2.19 S3 added the 1 h cancel window; the default rehearsal checks the window, and the full activation after it needs `--wait-eta` (≈ 1 h).
3. **The Squads import path is untested.** The proposal files' instructions are proven: the rehearsal executed every one. Importing the base58 transaction in the Squads app, or building the vault transactions with the Squads SDK, has not been tried.
4. **No admin-rotation command.** If the Squads admin is not ready by the bootstrap, initializing with a hot admin and rotating to Squads needs `propose_config` + `queue_params` with the new admin (72 h). That is not in the CLI; it is an owner decision whether to wait instead.
5. **No mainnet `tables` roll command** (devnet has `airbag devnet tables`). `airbag tables` refuses when the admin is not the given key. Not needed for launch (§9.2).
6. **Post-activation flow (keepers, buys, proofs) not rehearsed on the deploy builds.** The activation is (§6.4); the rest is covered by the devnet-feature rehearsal, and the canary is its first mainnet run.
7. **Canary claim size against a $50 pool is unmeasured**: the impact band may refuse $5, so start at $2–5.
8. **Leakage for the scale-up gate** is computed by hand from the report's per-rung lines and the FINDINGS_v2 benchmark; there is no automated metric.
9. **Hawkeye's ELF is not dumped**: its pin is checked by slot and authority only. It is compiled out of the deploy build.
10. **Program close** through Squads is not scripted.
11. **External facts unconfirmed**: the judging deadline (≈ 15 Dec), Hermes and RPC pricing, the Squads multisig creation cost.
12. **Fixed**: `scripts/devnet/build.sh` and docs/DEVNET.md §3 now check and list the current builds (phase 3b, 2026-12-06: `96f627ad…` devnet-feature rungs, `b01cbbbb…` vault, `cf04d58a…` claims; deploy rungs `7cf52849…`; docs/SBF_BUILD.md §3).

## 13. Record (fill in at the deploy)

| item | value |
|---|---|
| frozen commit (public) | |
| `solana-verify` version, base image | |
| executable hash: rungs / vault / claims | |
| deploy signatures and slots | |
| upgrade authority (Squads upgrade vault), its threshold and time lock | |
| admin (Squads admin vault), threshold | |
| guardian, treasury | |
| `initialize_config` / `initialize_vault` signatures | |
| tables v1 `update_tables` signature, `activates_at` | |
| `init_vol` σ (BTC, SOL) and the `sigma` output used | |
| canary report path, the stranger-proof signature, the DAO-fee receipt signature | |
| public open: the `set_pause` signature | |

Related: docs/DEVNET.md (the devnet path this mirrors), docs/TABLES.md "Roll-out" (the tables through Squads), docs/SBF_BUILD.md (builds), docs/CU_TABLE.md §7 (Squads sizes), keepers/README.md (keepers, re-anchor budget, ALT close-out), research/montecarlo/FINDINGS_v2.md (capital), THREAT_MODEL.md (§6.4 governance, §9 incident response).
