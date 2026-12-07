# Airbag keepers

Two TypeScript keepers on Node ≥ 22.13 (developed on 26), built on `@airbag/sdk`. Status 2026-11-25, **[pre-launch]**. They have run only against LiteSVM (the VM suite's deployment) and against a throwaway `solana-test-validator`. They have sent nothing to devnet or mainnet; mainnet was only read.

| package | what it does |
|---|---|
| `@airbag/archivist-prover` (`keepers/archivist-prover`) | Takes in signed prints (Hermes SSE with a key; otherwise a scrape of public mainnet Pyth posts; push-account reads; Chainlink when configured; on devnet without a key, the mirror of mainnet's ~5 s Pro push prints) and alarms when an asset has had no Full print for 15 s. It finds open claims from chain state, posts the touching print Full through rec2HHDD, and calls `prove_touch` in batches that fit the lock and packet limits. It records and defends the 5 fixing checkpoints, settles (including the 72 h fallback), and expires claims once the proof window has passed. It keeps an index of the on-chain posts it used, with signatures and slots but not the payloads. It also hosts the shared keeper runtime, exported as `@airbag/archivist-prover/kit`. |
| `@airbag/rung-factory` (`keepers/rung-factory`) | Runs the grid schedule: Recoverable-first by default, with Balanced and Traction presets. It places barriers at k σ̂ and creates + seeds each rung in one transaction, checking the seed price against the oracle anchor first. It runs `vol_sample` on every grid point in order, and re-anchors from the vault's residual inventory, handling crashed rungs first and holding dry powder back for them, within a per-rung re-anchor budget. Optionally it bundles `accrue` ahead of user flow. It applies event and final locks, then `final_lock`, `collect` and fee sweeps. It trips breakers when their on-chain conditions hold. |

Both keepers share these properties:
- **Config:** env + JSON + CLI, cluster-agnostic.
- **Logs:** JSON lines.
- **Metrics:** a Prometheus `/metrics` endpoint, plus `/healthz` and `/status.json`.
- **State:** restart-safe SQLite (`node:sqlite`).
- **Lookup tables:** each keeper deactivates and then closes its own tables once their rung has finished, and the rent returns to its wallet (below).
- **Dry run:** `--dry-run` prints every planned transaction (size, CU limit, programs, accounts) and sends nothing.
- **Mainnet:** they **refuse to act on mainnet** unless `AIRBAG_CLUSTER=mainnet` is set in the environment **and** `--i-understand-real-funds` is on the command line (exit code 3).
- **Hermes:** on mainnet, and on devnet unless `AIRBAG_PRINT_SOURCE=mirror` (next item), they refuse to start (`run`, `once`) without `HERMES_API_KEY` (exit code 4): the sampler, seeds and buys cannot work on free prints (Findings below), and devnet's sponsored push feeds are hours to days stale.
- **The mirror (devnet only):** with `AIRBAG_PRINT_SOURCE=mirror` they start on devnet without a key. Every ~5 s mainnet Pro push update is re-posted Full from its own signed payload (`kit/mirror.ts`; docs/DEVNET.md §8). Seeds, re-anchors, buys, proofs and fixings get fresh prints. The vol sampler still cannot run (no exact-second print), unless a Hermes key is set as well, which is then used only for those exact seconds. Mainnet is unchanged: the key stays required and the mirror is refused.
- **Devnet:** `scripts/devnet/run.sh factory|archivist` with `scripts/devnet/.env.devnet` (docs/DEVNET.md).
- **Mainnet:** `scripts/mainnet/run.sh factory|archivist|indexer` with `scripts/mainnet/.env.mainnet`. It sets `AIRBAG_CLUSTER=mainnet` and adds `--i-understand-real-funds` only to `run`/`once` without `--dry-run`. `HERMES_API_KEY` comes from the shell only (docs/MAINNET.md).

```bash
pnpm install                                   # repo root (workspace: clients/ts, keepers/*, indexer, cli, app)
pnpm -r build                                  # SDK (+ WASM engine) → archivist-prover (+ kit) → rung-factory
pnpm --filter "./keepers/**" test              # 53 + 37 tests; the VM files run when clients/ts/vm-bridge is built

cd keepers/archivist-prover
node dist/main.js once --dry-run               # one intake round + one tick; prints the plan, sends nothing
node dist/main.js run --config config/archivist.example.json
node dist/main.js archive --since 2026-11-27   # the public index of posts we used (JSONL)

cd ../rung-factory
node dist/main.js plan --schedule config/recoverable-first.json   # what the schedule wants right now
node dist/main.js once --dry-run --schedule config/recoverable-first.json
node dist/main.js run --schedule config/recoverable-first.json
```

## Environment

All values are optional unless marked. JSON keys in parentheses: see `archivist-prover/config/archivist.example.json` and `rung-factory/config/factory.example.json`.

| variable | used by | meaning |
|---|---|---|
| `AIRBAG_CLUSTER` (`cluster`) | both | `localnet` (default), `devnet` or `mainnet`. Acting on mainnet needs this **environment** variable set to `mainnet` plus the CLI flag; a JSON value or `--cluster mainnet` alone is refused. |
| `AIRBAG_RPC_URL` (`rpcUrl`) | both | The cluster RPC. Defaults per cluster: `http://127.0.0.1:8899`, `https://api.devnet.solana.com`, `https://api.mainnet-beta.solana.com`. Before the first live send, the RPC's genesis hash is compared with the configured cluster. A mainnet genesis behind a localnet or devnet config is refused. |
| `AIRBAG_PROGRAM_IDS` (`programIds`) | both | `{"rungs","vault","claims"}` as inline JSON or as a path to such a file. Defaults to the Airbag program ids (`@airbag/sdk` `PLACEHOLDER_IDS`, the real ids since 2026-11-25). |
| `AIRBAG_DEPLOYMENT` (`deployment`, `--deployment`) | both | The deployment manifest (`app/public/deployments/<cluster>.json`, the same file the app, the indexer and the CLI read): program ids, the collateral mint, and the cluster when `AIRBAG_CLUSTER` is unset. A manifest for another cluster, or an `AIRBAG_PROGRAM_IDS` / `AIRBAG_USDC_MINT` that contradicts it, is refused. |
| `AIRBAG_USDC_MINT` (`usdcMint`) | both | The deployment's collateral mint. Defaults to the manifest's, else mainnet USDC. On devnet it is the team's test token dUSDC (docs/DEVNET.md). |
| `AIRBAG_ASSETS` (`assets`) | both | Default `BTC,SOL`. Add `ETH` for Balanced or Traction. |
| `AIRBAG_KEYPAIR` (`keys.payer`) | archivist | **Required for live runs.** The prover key, a Solana CLI keypair JSON. It pays posts and proofs and earns the prover bounty when its USDC account exists. |
| `AIRBAG_FACTORY_KEYPAIR` (`keys.factory`) | factory | **Required for live runs.** It must be `Config.params.rung_factory`. It signs `create_rung`, pays, and owns the rung lookup tables. |
| `AIRBAG_KEEPER_KEYPAIR` (`keys.keeper`) | factory | It must be `VaultParams.keeper`. It signs `seed_rung`, `reanchor` and `claim_residuals`. Defaults to the factory key. |
| `AIRBAG_FEE_PAYER_KEYPAIR` | both | Reserved for a separate fee payer (Kora later); not used yet. |
| `AIRBAG_PRIORITY_FEE_MICROLAMPORTS` | both | SetComputeUnitPrice. |
| `AIRBAG_STATE_DIR` (`stateDir`) | both | SQLite file and throwaway keys. Default `./.state`, which `keepers/*/.gitignore` ignores. |
| `AIRBAG_ALT_CLOSEOUT`, `AIRBAG_ALT_CLOSEOUT_IDLE_S`, `AIRBAG_ALT_CLOSEOUT_EVERY_S` (`closeout.enabled`, `.idleS`, `.everyS`, `.maxPerPass`) | both | Lookup-table close-out (below). Defaults: on, 600 s idle after the rung has finished, a pass every 60 s, at most 4 deactivations + closes per pass. |
| `AIRBAG_METRICS_PORT`, `AIRBAG_METRICS_HOST` | both | Port `0` (the default) disables the HTTP server. The host defaults to `127.0.0.1`. |
| `AIRBAG_LOG_LEVEL` | both | `debug`, `info`, `warn` or `error`. |
| `HERMES_API_KEY`, `HERMES_URL` | both | **Required on devnet and mainnet**: `run` and `once` refuse to start there without a key (exit 4; `status`, `plan`, `archive` still work). On localnet the localnet oracle accepts any key. A 401 at runtime disables Hermes and the intake falls back to the ledger scrape. The key is sent as `Authorization: Bearer`. |
| `AIRBAG_PRINT_SOURCE` (`prices.source`) | both | `hermes` (default) or `mirror`: devnet only (refused on mainnet). `run`/`once` start without `HERMES_API_KEY`; the ledger scrape defaults to off (it reads the same public RPC). With a key as well, Hermes serves only `at(t)` (the sampler's grid points, ~2 requests a minute). |
| `MAINNET_RPC_URL`, `MAINNET_WS_URL` (`prices.mirror.rpcUrl`, `.wsUrl`) | both, pusher | Where the mirror reads the push feeds. Default: the public mainnet RPC, polled every second (`AIRBAG_MIRROR_POLL_MS`) behind a token bucket of 3 requests/s (`AIRBAG_MIRROR_MAX_RPS`) with back-off on HTTP 429. With a websocket (`wss://api.mainnet-beta.solana.com` works) the account changes arrive by `accountSubscribe` and the poll drops to every 5 s. |
| `AIRBAG_MIRROR_URL` (`prices.mirror.relayUrl`) | both | Subscribe to the local relay that `airbag devnet pusher --source mirror` serves (`http://127.0.0.1:8789`; `--serve` / `AIRBAG_MIRROR_SERVE` to bind elsewhere) instead of reading mainnet: one mainnet reader per machine. |
| `AIRBAG_PRINT_RPC_URL` (`prices.printRpcUrl`) | both | Where Pyth posts live, used for the scrape and push reads. Default: the public mainnet RPC, used gently. |
| `AIRBAG_SCRAPE`, `AIRBAG_SCRAPE_EVERY_S`, `AIRBAG_PUSH_READS` | both | Switches and cadence for the scrape (default every 20 s, 8 signatures per program, 250 ms apart) and the push reads (every 3 s). |
| `AIRBAG_CHAINLINK`, `AIRBAG_CHAINLINK_REPORT_CMD` | archivist | Rule (c) and voided checkpoints (feature build only). The command must print `{"compressedHex","observationsTimestamp","price","configAccount"}`. The Data Streams REST signing scheme is not documented in this repo, so no client is invented. |
| `AIRBAG_SCHEDULE`, `AIRBAG_PRESET` | factory | A schedule file (`config/*.json`) and/or a preset name. |
| `AIRBAG_CONFIG` | both | The keeper JSON (or `--config`). |

## How the archivist-prover works (each tick, default 2 s; a touching print wakes it at once)

1. **Intake.**
   - **Hermes.** With a key it streams prints over SSE and uses `at(t)` for exact seconds.
   - **Ledger scrape.** Without a key it scrapes signed payloads from public mainnet Pyth posts: `@airbag/sdk` `scrapeRecentPrints` with v1 transactions. These are re-postable as Full.
   - **Push accounts.** It reads the six push accounts, both Core and Pro-compatible. Their addresses are derived `[shard u16 LE, feed]` and match `spikes/oracles/fixtures/push_feed_addresses.json`. On mainnet a push account can be cited in an instruction with no post.
   - **Mirror** (`AIRBAG_PRINT_SOURCE=mirror`, devnet). It watches mainnet's Pro push accounts (`getMultipleAccounts` every second or `accountSubscribe`), finds each update's posting transaction (`getSignaturesForAddress` at the account's `posted_slot` → `getTransaction`), takes the message and Merkle proof, recovers the round's VAA (it is written into a fresh `EncodedVaa` account: byte 0 when the account is created, the rest in the transaction that verifies it and posts SOL), and checks that the message hashes to the VAA's root (keccak160) before the print enters the book as source `mirror`. Each (feed, publish time) once. Metric `airbag_mirror_latency_seconds{asset}`.
   - **Alarm.** `airbag_alarm{kind="no_full_print"}` and an alarm log line fire when an asset's newest print is older than 15 s.
   - **Raw payloads.** They stay in memory for 3 h, which covers the proof window, and are never served. `/archive.json` and the `archive` command expose only the post index: asset, feed, publish time, price, account, signature, slot, purpose and source.
2. **State.** It reads `getProgramAccounts` with Anchor-discriminator filters, plus `status == Open` for claims. The filter offsets are derived from the generated Codama codecs (Claim: rung at 40, status at 212, size 295), never hand-counted. It also finds lookup tables by authority at byte 22: the rung factory's, the vault keeper's and its own.
3. **Proofs.** The plan mirrors the program exactly (`pyth.rs` `is_through`, `rung_window`; `claim.rs` `single_rule_budget`; `claims/logic.rs` `claim_payable`):
   - For rule (a) it takes the earliest touching print, oldest claims first, within the rung's lifetime budget.
   - For the claims beyond that budget, or reached only by a wide print, it uses the earliest rule-(b) pair 1–10 s apart.
   - It never posts a print the proof could not use: the proof alone must fit a packet first.
   - The post and the first batch share one v0 transaction when they fit. Measured: 1,130 B and 0.215M CU for 2 claims with the real archived BTC payload.
   - Batches are ≤ 20 claims (the lock limit) and are shrunk until they fit 1,232 B.
   - It keeps a per-rung lookup table of `(claim, owner USDC)` pairs plus the receiver PDAs, so 20 claims and a post fit. Claims are armed 30 s after purchase, so the table is warm in time.
   - The rung table is the factory's. While a rung with open claims has no known rung table, the table scan runs every 10 s instead of every 5 minutes; the prover makes its own copy only if none exists 15 s before the first claim arms. (Before, a buy on a rung younger than the last scan made the prover pay for a duplicate rung table: seen on the localnet, 2026-11-25.)
   - Missing payout USDC accounts are created idempotently first.
4. **Fixing.** For slot k it takes the earliest valid Full print in `[t_k, t_k + 10 s]` (prev < publish, conf ≤ 1 %, price > 0):
   - It records immediately when it holds the exact-second print; otherwise it records once the window has closed.
   - During the 10-minute window it challenges a later record with an earlier print, or voids a slot with an equivocating message.
   - It settles when all five slots are final, using fallback settlement after T + 72 h, in batches of ≤ 25 rungs.
5. **Expiry.** After T + grace + extension it runs `expire_batch`, never during an oracle outage.
6. **Close-out.** Its own tables (the per-rung claims tables, and a rung table it had to make) are deactivated and then closed once their rung has finished (below).
7. **Gauges.** Open claims and cover, reserve coverage (`airbag_reserve_coverage_ratio`, with an alarm below 1: I1), the payout-latency histogram, SOL balance and last tick.

## How the rung-factory works (each tick, default 2 s)

1. **Breakers**, mirrored from `trip_breaker` so it never sends a trip the program would refuse:
   - pm-AMM ProgramData slot ≠ pin (kind 0); `clear_pm_amm_halt` once it matches again;
   - a 4σ move between grid crossings 300 s apart (kind 1);
   - two prints ≥ 30 s apart, both wider than 25 bps (kind 2);
   - 24 h drawdown (kind 3).
2. **Sampler.** Every grid point is fed in order with the print that crosses it (`prev < g ≤ publish`): Start, Sample, the P1-M1 skip, and Rebase after a stall longer than the half-life. When no print crosses the next point it sets `airbag_alarm{kind="vol_blocked"}`.
3. **Lifecycle.**
   - `final_lock` at T − 5 min.
   - `collect`: redeem pairs after the lock, `claim_winnings` after resolution and again after expiries.
   - `forward_creator_fees` + `sweep_fees` once a day.
   - Redemption of any dry-powder tokens.
4. **Re-anchoring.**
   - **Anchor.** The anchor score comes from the program's own gate (WASM `gateDstar`, bit-exact) at the anchor grid's smile for the print's k and τ (`gateEntry().sAnchorE4`, docs/TABLES.md V2.12). Re-anchoring also runs for an up rung in the refused smile regime (V2.15).
   - **When.** It acts above ½ of `max_dz` and always beyond `max_dz`, where buys are blocked.
   - **Aim.** It aims 90 % of the way to the anchor, never past it, sizes the step with the replica, and checks it with the program's `check_reanchor` rule.
   - **Inventory.** Ordinary drifts may use only 75 % of the vault's YES/NO; crashed rungs (≥ 3 bands) come first and may use everything. `claim_residuals` runs first when inventory falls short.
   - **Dry powder.** With `dryPowder.enabled`, a crashed rung the inventory cannot reach is re-priced with keeper-wallet USDC through a direct pm-AMM swap. It is bounded per rung and in total, and the tokens are redeemed after resolution (FINDINGS_v2 §1.4: about 1.2 × seed for a 4.5 % rung). It is **off** in the shipped launch schedules until the keeper wallet holds it. `dryPowder.minUrgency: 2` also re-prices an out-of-band rung (sales blocked) when no inventory step is possible; the hosted devnet schedule (`devnet-live.json`) turns this on with test dUSDC, $600 a rung and $2,400 in all, because far rungs whose pool the price had left behind otherwise stayed closed for sale.
   - **Residuals.** A rung short of inventory pulls its LP residuals at most every `reanchor.residualsEveryS` (600 s), then plans the step again on the new balances.
   - **Event-aware re-anchoring.** Around each scheduled print in the active tables (FOMC, CPI), opportunistic steps (pool still inside the band) wait for `reanchor.eventHoldS` (900 s) before the ±`event_lock_s` sales lock, so the rung's budget is whole when the print lands. Nothing re-anchors inside the lock. For `reanchor.eventAfterS` (900 s) after it, the rung goes first and is budgeted as crashed (`crashMult`), so the vault re-prices its own pools before an outsider takes the move from its liquidity. This is a keeper policy. Changing pool liquidity itself around an event (pulling and restoring part of the seed) would need a vault instruction that does not exist.
   - **Event windows.** A `fixed` product can carry a name tag: `tag: "FOMC"` names a rung ending 9 Dec `AIRBAG BTC<=… FOMC1209`. The hosted devnet schedule adds BTC and SOL rungs ending 2 h after the FOMC statement (9 Dec 2026 19:00 UTC) and the CPI print (10 Dec 13:30 UTC). Their premiums carry the tables' event add-on.
   - **Budget.** Every re-anchoring transaction (post + `reanchor`, a separate post, `claim_residuals`, dry powder) is booked against its rung in SQLite; a step that would exceed the rung's budget waits (below).
5. **New rungs.** For each schedule slot (product × k × window):
   - **Place.** B = S·exp(∓k σ̂ √τ) is rounded to $250 BTC, $0.25 SOL or $5 ETH. If that level prices outside the 1–35 % sales band (the premium D\*, the entry's smile), it is stepped one level at a time until D* is within 50 bps inside the band; an up rung in the refused smile regime (v̂·s² ≥ k, `SmileNotMonotone`, docs/TABLES.md V2.15) is stepped away from spot. At σ̂ 50 % the k 0.45 year-end down rung prices at D* 35.2 % and moves one level.
   - **Seed check.** The seed is priced at the anchor D\* (the anchor smile, docs/TABLES.md V2.12), and the seeded pool's score must sit within ½ `max_dz` of the anchor. `seed_rung` re-checks this on-chain (P1-M2) and refuses the up-smile regime.
   - **Send.** It posts a fresh print (≤ 3 s old, 5 s on the mirror whose prints arrive 2–4 s old; the program accepts ≤ 8 s back and ≤ 2 s ahead, docs/TABLES.md V2.13), then create + seed with the deployment lookup table (864 B, 0.98M CU measured on SBF), then `init_rung_escrow`, then the rung lookup table.
   - **Deferrals.** Event locks (on-chain tables plus `events` in the schedule), the free reserve (tracked within the tick), the vault's max seed, a stale sampler or a stale print each defer the slot.
   - **Retries.** On `MarketIdInUse` (6009) it retries with a fresh id; on `FixingFeedMismatch` (6038) it retries with T + 1 s (at most T + 2 s), re-planning the barrier and the seed at the shifted end. It never shifts an end from or onto Monday 00:00 UTC, because that would change the rung's tables class (docs/TABLES.md V2.19 C1). That slot is set to status `blocked` instead, with the reason in its note and the alarm `fixing_feed_mismatch` (log `alarm`, gauge `airbag_alarm{kind="fixing_feed_mismatch"}`), and is not retried until an operator deletes its `slots` row. A restart adopts a live rung whose end is the slot's or up to 2 s later (never across Monday 00:00).
   - **No twins.** A slot that became a rung is never created again. A creation interrupted by a restart is adopted if it landed. Matching live rungs found on-chain are adopted too.
6. **Accrue** (off by default; each one costs 0.46–0.49M CU): `accrue` on rungs with a claim in the last 10 minutes, every 2 s, ahead of user buys.
7. **Checks.** It compares the on-chain λ, reserve split, max seed and pool cap with the preset, and warns when an event is missing from the active tables. These are timelocked admin state, so it never acts on them.
8. **Tables roll.** After `activate_tables` moves the gates to a new Tables account, every buy cites it, and no existing rung table holds it: the app and `airbag buy` would refuse those rungs. The factory extends its live rung tables with it once per version (each then warms up for ≈ 32 slots).
9. **Close-out.** The rung tables of finished rungs are deactivated, then closed after the cool-down; the rent returns to the factory wallet (below).

### Re-anchor budget (`rung-factory/src/budget.ts`, `reanchorBudget` in the schedule)

On the localnet a short rung re-anchored about every 4–10 s, each a post + `reanchor` of 0.38–0.92M CU, and the minutely `claim_residuals` (0.5–0.6M CU) restarted the cycle (docs/QA-p1.md §6.4, §7). A volatile rung could therefore spend the factory wallet's SOL without bound, and keep paying for re-pricing attempts that lose the race to another trader. The budget caps that, per rung and rolling window, from a ledger in SQLite (`reanchor_spend`), so a restart or a crash loop does not reset it:

| key (schedule `reanchorBudget`) | default | meaning |
|---|---|---|
| `windowS` | 3,600 | rolling window, cluster time |
| `maxTxPerRung` | 30 | re-anchoring transactions per rung per window, failures included (a refused preflight costs nothing but still counts) |
| `maxCuPerRung` | 30,000,000 | CU consumed per rung per window (≈ 30 re-anchors) |
| `maxFeeLamportsPerRung` | 1,000,000 (mainnet presets: 5,000,000) | fees paid per rung per window (0.001 SOL; the mainnet presets allow 0.005 SOL, about 50 re-anchors at 100k µlamports/CU) |
| `maxFeeLamportsTotal` | 5,000,000 (mainnet presets: 20,000,000) | fees paid by all re-anchoring per window (0.005 SOL/h, at most 0.12 SOL a day: inside the factory's devnet funding, docs/DEVNET.md §1). The mainnet presets (`recoverable-first`, `balanced`, `traction`) allow 0.02 SOL/h, at most 0.48 SOL a day. Why (2026-11-25): a stale pool leaks more of a $250–1,000 seed to arbitrage than the fee cap saves, so the mainnet caps are set by priority fees in a re-pricing race, not by devnet base fees. On devnet the 30-transaction cap binds first. |
| `crashMult` | 2 | crashed rungs (≥ `crashBands`) may use 2 × the per-rung caps, never more of the total |
| `minIntervalS` | 20 | opportunistic steps (pool still inside the band) at most this often per rung; out-of-band and crashed rungs are not spaced |
| `backoffBaseS`, `backoffMaxS` | 10, 600 | after n failed re-anchors in a row (lost re-pricing races, slippage): wait 10 × 2^(n−1) s, at most 600 s |
| `alarmFrac` | 0.8 | the alarm fires from 80 % of a cap (the base cap, also for crashed rungs) |
| `enabled` | true | |

Fees and CU are what the chain reported (`meta.fee`, `computeUnitsConsumed`), else the planned CU limit and fee (5,000 lamports per signature plus the priority fee on the CU limit) when the transaction landed. Every shipped schedule (`config/*.json`, `scripts/localnet/grid.json`) carries these defaults.

- **Metrics:** `airbag_factory_reanchor_budget_used_ratio{rung,cap}` (tx, cu, fee; above 1 = into the crashed-rung allowance; every rung that spent in the window), `airbag_factory_reanchor_window_fee_lamports`, `airbag_factory_reanchor_cu_total{kind}`, `airbag_factory_reanchor_fee_lamports_total{kind}`, `airbag_factory_reanchor_skipped_total{reason,urgency}` (reason `tx`, `cu`, `fee`, `total`, `interval`, `backoff`).
- **Alarms:** `airbag_alarm{kind="reanchor_budget",asset}` while a rung of that asset has used ≥ 80 % of a cap or was held back by one; `asset="all"` from 80 % of the total. A rung whose sales are blocked (out of band or crashed) and whose budget is spent also logs `alarm: reanchor_budget` once per window: its buys stay refused until the window rolls or an operator raises the cap.
- **Status:** `/status.json` → `reanchorBudget` (the policy, the window's total fee and every rung's usage).

### Lookup-table close-out (`archivist-prover/src/kit/closeout.ts`)

A rung's tables cost ≈ 0.003–0.02 SOL of rent each. Once nobody can use them any more, each keeper gives back its own:

1. **Finished.** A table serves a rung (its store key `rung:<R>` / `claims:<R>`, else its content: a Rung address in it, or the rung named by the Claim accounts it lists). The rung is finished when it is settled, past its proof deadline (T + grace + outage extension; never during an outage), has no open claim left to expire, and — for the factory, whose `final_lock` and `collect` use the rung table — is final-locked with the vault's YES/NO fully collected. The deployment table and tables it cannot attribute are kept.
2. **Idle.** It must stay finished for `idleS` (600 s), counted from the first time it was seen finished (kept in SQLite).
3. **Deactivate.** Only with no transaction of this keeper in flight that uses the table (the store records each transaction's tables). The table first leaves every lookup of this keeper and its key is marked so it is never re-created; the other keeper drops it within one `refreshKnown()` (every tick re-reads the tables it offers). Then `deactivate_lookup_table`.
4. **Cool-down.** A deactivated table stays usable while its deactivation slot is listed in the SlotHashes sysvar (512 entries, `LookupTableMeta::status`): slot D + 513 without skipped slots, later with them. The keeper reads SlotHashes rather than counting slots. The cool-down is what lets a transaction signed before the deactivation still land (its blockhash lives ≤ 151 blocks).
5. **Close.** `close_lookup_table` with the keeper wallet as recipient; the log line `lookup table closed: rent returned to the keeper wallet` carries the lamports, the SOL and the signature.

Closing a table does not change how old transactions read: `getTransaction` returns the addresses a transaction loaded (`meta.loadedAddresses`), which is what the indexer, `airbag verify` and the app's Verify page use.

Each pass re-derives everything from the chain: the keeper's tables (getProgramAccounts on the ALT program by authority, plus the tables the store remembers, for RPCs that refuse getProgramAccounts), their state, and the rungs' state. A crash after a deactivation or a close resumes from what the chain shows; a pass with nothing to do sends nothing. A table deactivated by hand is closed too once it has cooled down.

- **Metrics:** `airbag_alt_tables{keeper,state}` (serving, idle, deactivating, closeable, deployment, unattributed), `airbag_alt_reclaimable_lamports{keeper}`, `airbag_alt_deactivated_total`, `airbag_alt_closed_total`, `airbag_alt_reclaimed_lamports_total{keeper}`.
- **Status:** `/status.json` → `closeout` (the policy, the lamports reclaimed so far, the ledger).

### Presets (`rung-factory/src/presets.ts`, `config/*.json`)

| | Recoverable-first (default) | Balanced | Traction |
|---|---|---|---|
| source | FINDINGS_v2 "Recommendation"; run_v2.py `SETUPS.recoverable_first` | `SETUPS.balanced` | `SETUPS.traction` |
| weekend cover (Fri 20:00 → Mon 00:00 UTC) | BTC, SOL down, k 1.6, $1,000 seed, claims ≤ $25 | BTC, SOL down, k 1.2 / 1.8, $1,000, ≤ $25 | BTC, SOL down k 1.0/1.6/2.2; ETH k 1.6/2.2; $1,000 |
| weekly (Mon → Mon) | — | — | BTC, SOL down k 1.0/1.6/2.2, $1,000 |
| Hit Board (→ 1 Jan 00:00 UTC) | BTC, SOL × down/up, k 0.45 / 0.9, $250 (8 rungs) | + ETH (12 rungs), $250 | BTC/SOL/ETH × down/up, k 0.8 / 1.6, $1,000 |
| reserve · tier cap · split | $3,000 · $100 · cover ≤ 30 % / ladder ≤ 70 % | $8,000 · $250 · 30/70 | $25,000 · $500 · none |
| peak seeds (all windows open) | $4,000 | $7,000 | $26,000 (FINDINGS_v2's $32K counts weekly overlap) |
| λ · max seed per rung | 0.30 · $5,000 | 0.30 · $5,000 | 0.30 · $5,000 |

`config/localnet-demo.json` uses 6-hour rolling windows and $100 seeds for a localnet demo; it is not a launch setup.

`config/mainnet-canary.json` is the team-only mainnet canary (docs/MAINNET.md §7). It has BTC and SOL in both directions at k 1.0, $50 seeds and 2-hour rolling rungs, created only while at least 65 minutes remain. It runs before `recoverable-first.json`; it is not a launch setup. Its 2-hour rungs stay sellable under the tables hardening, but the 25 bps k margin spans two to four k buckets at that horizon: their premium is a median 1.19× the print's own-bucket price at creation (docs/MAINNET.md §7).

## Localnet (contract with `scripts/localnet`)

`scripts/localnet/up.sh` (docs/DEMO.md) starts a `solana-test-validator` with our programs and the mainnet dependency ELFs at their mainnet addresses (pinned ProgramData slots), bootstraps the deployment, starts the **localnet oracle** and writes `scripts/localnet/.env.localnet` (or the path in `AIRBAG_LOCALNET_ENV`):

```
AIRBAG_CLUSTER=localnet
AIRBAG_RPC_URL=http://127.0.0.1:8899
AIRBAG_PROGRAM_IDS=<path to {"rungs","vault","claims"}>
AIRBAG_USDC_MINT=<the localnet USDC mint: the mainnet address, minted by a local key>
AIRBAG_KEYPAIR=<funded prover key>
AIRBAG_FACTORY_KEYPAIR=<Config.params.rung_factory, funded>
AIRBAG_KEEPER_KEYPAIR=<VaultParams.keeper, funded>
AIRBAG_STATE_DIR=<scripts/localnet/.state/keepers: reset with the ledger>
HERMES_URL=http://127.0.0.1:8788   HERMES_API_KEY=localnet
AIRBAG_SCRAPE=false  AIRBAG_PUSH_READS=false
```

- **Prints on localnet.** The validator's clock is wall time, and the free sources cannot drive the sampler, the seeds or the buys (see Findings). So the localnet runs a Hermes-compatible oracle (`cli/src/oracle`). It signs one Pyth-format update per second with a **localnet guardian set**, an extra account under the real Wormhole receiver `HDw2E`. The real `rec2HHDD` bytecode verifies these updates Full. Both keepers use it unchanged through their Hermes code path: `at(t)` for grid points and checkpoints, and SSE for the stream. The mainnet scrape and push reads are off on localnet, because real prints would collide with localnet-signed ones as equivocations.
- `up.sh` also runs the rung-factory on `scripts/localnet/grid.json`: the Recoverable-first grid with the weekend cover window shortened to rolling 2 hours. From a fresh validator to 10 seeded rungs with their lookup tables took **57 s**.
- The smoke scripts (`pnpm --filter @airbag/<pkg> smoke:localnet`) pass against it. They refuse any RPC whose genesis is devnet, testnet or mainnet, and without the file they print `SKIPPED` and exit 0.
  - archivist: `once --dry-run`, `status`, `once`;
  - factory: `plan`, `once --dry-run`, `once` with `config/localnet-demo.json`.

### Kit fixes from the first real-validator runs (docs/QA-p1.md §6)

- **Lookup tables are ready when rooted.** The leader resolves address lookup tables against the root bank. A v0 transaction whose table's last extension is not yet rooted is dropped at sanitization, silently: preflight, which runs on the confirmed bank, passes. Here that is about 31 slots, ≈ 13 s.
  - What it caused: a `create_rung + seed_rung` on a 1-slot-old deployment table, and a `claim_residuals` on a fresh rung table, each hung to the 90 s deadline; a buy waited 14 s.
  - The fix: `AltManager` now compares `readySlot` with the finalized slot (`refreshRoot()`, once per tick), and the prover reads that slot too.
- **Rebroadcast.** `RpcChain.send` resends the same signed bytes every 2 s until the transaction confirms or its blockhash expires. Before, it relied on the RPC's 3 retries.
- **Fees and tables per transaction.** The sender records each transaction's fee (`meta.fee`, else the planned fee when it landed) and the lookup tables it used, for the re-anchor budget and the close-out's in-flight check.

## Verification (what was run, 2026-11-25)

| check | result |
|---|---|
| `pnpm --filter "./keepers/**" build`, `typecheck` | clean (TypeScript 6.0.3, strict) |
| archivist-prover unit tests (mocked RPC/HTTP) | `kit.test.ts` 15, `prints.test.ts` 7, `rules.test.ts` 8, `archivist.test.ts` 7, all passing. They cover: the real-funds guard matrix and the genesis check; config precedence; codec-derived offsets (Claim 295 B, status at 212; Rung 385 B); the ALT layout; ref idempotence across restarts; the packet limit; push accounts from mainnet snapshots; the ledger scrape on mainnet tx `t1LDvJFt…`; Hermes REST + SSE + 401 fallback; the 15 s alarm; `is_through`, rung windows, budgets and pairs; the fixing rules; post + prove with only armed claims; rule (b) with two posts; dry run; checkpoints; challenge; settle; expiry; the reserve-coverage alarm |
| rung-factory unit tests | `plan.test.ts` 15, `factory.test.ts` 9, all passing. They cover: presets against FINDINGS_v2; windows; slots; barrier math; seed vs anchor on the WASM engine (D* 35.2 % → stepped into the band); re-anchoring on replica pools with the `check_reanchor` mirror; breaker conditions; the shipped schedule files; Saturday dry run (6 creates within a packet, 4 deferred for reserve); live no-twin creation; event lock; mainnet refusal; final lock + collect; keeper-signed re-anchor; the dry-powder swap on a crashed rung (keeper USDC, UsdcToYes, within the $1,200 per-rung budget, creator fee to our ATA); pm-AMM trip/clear; conf-breaker trip |
| **VM end to end, archivist** (`vm.archivist.test.ts`, LiteSVM via `clients/ts/vm-bridge`: our SBF programs + mainnet ELFs) | It finds 2 open claims and posts the **real archived BTC payload** Full through rec2HHDD + `prove_touch` in one tx (1,130 B, 215,024 CU): both claims paid, the account verified Full. A second pass sends nothing. It records 5 checkpoints by citing on-chain prints (327 B, 14,902 CU each), runs `settle_rungs` (329 B, 25,132 CU; NO wins) and `expire_batch` (326 B, 49,681 CU) |
| **VM end to end, both keepers** (`vm.keepers.test.ts`) | Factory: starts the sampler (417 B, 16.1K CU), creates + seeds 2 schedule rungs (864 B, 0.987M / 0.981M CU; seed 1,719 / 1,464 bps accepted by the program's anchor check), then samples (296 B, 67.3K). After a 0.3 % drop it runs `claim_residuals` (350 B, 0.565M) and re-anchors (509–543 B, 0.746–0.763M). A user buys at the SDK quote; the archivist proves the wick (378 B, 65.8K CU, citing the account); the factory final-locks (350 B, 0.47–0.52M); the archivist records 5 checkpoints and settles 2 rungs (395 B, 34.9K); the factory collects (321 B, 65–68K): **the reserve rose by 2,029.49 USDC** |
| RPC path on a throwaway `solana-test-validator` (`scripts/rpc-selftest.mjs`) | Clock sysvar = wall clock; preflight failure parsed from logs; send + confirm; a confirmed ref skipped on resend; lookup table create (1,080 B, 23.5K CU) + extend (804 B, 10.6K CU); found again by a real `getProgramAccounts` memcmp on the authority. It **caught a bug**: a table's `recentSlot` must already be in SlotHashes ("175 is not a recent slot"), so the kit now uses the finalized slot |
| CLI | `help`; `status` on an undeployed localnet gives a clear error. Mainnet with neither the env var nor the flag, with the flag only, or with the env var only is refused with exit 3 before any key or RPC is touched. `--dry-run` on a mainnet config only reads |
| Live, read-only (public mainnet RPC, ~25 requests) | Genesis `5eykt4Us…` = `GENESIS_HASH.mainnet`; Clock sysvar = wall clock; 6 push accounts decoded (all Full); the scrape recovered signed BTC prints. Pro-compatible BTC/SOL pushes every 5 s at publish_time ≡ 4 (mod 5), 4–5 s old when read. Core BTC is 15 h stale, ETH push 22–252 s, so the 15 s alarm fired for ETH |
| rest of the workspace | `pnpm -r build` and `pnpm -r test`: SDK 33, app 83, indexer 41: green. No Rust was changed |
| **mirror (2026-12-06)** | `mirror.test.ts` 23 on one real mainnet push round (publish time 1796584160; `test/fixtures/mirror`): the push accounts (Full, prev = publish − 1), the BTC and SOL posts, the VAA re-assembled from its two writes (292 B, 3 signatures, byte 0 at creation), both Merkle paths to the VAA root, keccak-256 vectors, 5 requests per round and no repeat, the EncodedVaa-history fallback, a missing post, dedupe across poll and websocket, fan-out past a throwing listener, 429 back-off, the token bucket, the hedge, the relay (HTTP + SSE, tampered prints dropped), the intake (source `mirror`), Hermes used only for `at(t)` beside the mirror, config, and the devnet waiver (mainnet still refuses). Live: four 12-minute `airbag devnet mirror-measure` runs, reading the public mainnet RPC and posting into a local validator with the mainnet rec2HHDD bytecode: 812 posts, none refused, 190/190 read-backs Full (docs/DEVNET.md §8.1) |
| **localnet session (2026-11-25, docs/QA-p1.md §8.1)** | `airbag localnet up`, then both keepers with close-out idle 60 s. **Budget:** a 9-minute BTC cover rung hit its 30-transaction cap 5 min after creation; the log alarm `re-anchor budget exhausted on a rung whose sales are blocked … 31 transactions in the last 3600 s (cap 30)` fired and `airbag_alarm{kind="reanchor_budget",asset="BTC"}` went to 1. In the 6 min after a factory restart (the ledger carried over): 157 holds for `tx`, 65 for `interval` and 1 for `backoff` (after a failed crashed-rung re-anchor), with 0.00079 SOL paid for 47M CU. **Tables roll** (localnet admin, `update_tables(2)` + `activate_tables`): the factory extended 11 live rung tables within 1.5 s. **Duplicate table:** before the fix the prover had made its own copy of the factory's fresh rung table (`F6jA…` next to `Dtzt…`); the close-out returned its rent. **Close-out:** the 9-minute rung settled at T + 2 min and its one claim expired at T + 1 h. 60 s later the prover deactivated its claims table and its rung-table copy; the factory deactivated its rung tables once the post-expiry `collect` had landed (that `collect` first failed for want of CU: `CU.collect` is now 150K). All four were closed at the first pass after the cool-down (the factory's BTC table at D + 514), returning 0.0285 SOL to the two wallets (each close-transaction wallet delta = table lamports − 5,000). |
| **close-out and re-anchor budget (2026-11-25)** | archivist-prover `closeout.test.ts` 6: the slot-hashes rule (513 slots without skips, later with them, the 513-slot floor without a SlotHashes read); when a rung no longer needs its tables (live, proof window open, open claims, outage); a full pass on a mock chain that enforces the ALT program's rules (idle, a transaction in flight holds the deactivation, the table leaves every lookup first and is never re-created, the other keeper drops it on refresh, no close during the cool-down even 512 slots later with skipped slots, close once out of SlotHashes with the rent back to the owner, idempotent second pass); a restart with an empty store resuming from the chain; the factory's own check; dry run. rung-factory `budget.test.ts` 7: tx / CU / fee / total caps, the crash multiple, the window rolling over, the opportunistic interval, back-off after lost races, restart safety, schedule config; and the factory holding a volatile rung back (`budget: tx`, the alarm once per window, the metrics) and backing off after landed failures. `factory.test.ts` +1: live rung tables extended with the new Tables account once after a tables roll. `archivist.test.ts` +2: the prover re-scans for the factory's table of a fresh rung instead of paying for a copy, and makes its own only when none exists 15 s before the claims arm. Totals: archivist-prover 53, rung-factory 35 |

## Findings and limits

- **Without Hermes the volatility sampler cannot run on the deploy build, so nothing can be seeded or sold.** (On devnet this is resolved since 2026-12-06 by the mirror plus D1, the devnet-only sampler tolerance: docs/DEVNET.md §8.1–8.2, docs/TABLES.md D1.)
  - `vol_sample` accepts only the print that crosses the next 60 s grid point (`prev < g ≤ publish`).
  - Under the routers `prev = publish − 1`, so that is the print published at exactly g.
  - The free sources never land on g: the Pro-compatible pusher publishes at ≡ 4 (mod 5), as live-read above, and the scraped posters at arbitrary seconds.
  - With a missed point the sampler blocks in order. After 30 min `VolStale` stops buys, seeds and re-anchors; a Rebase also needs a fresh exact-second crossing.
  - The factory raises `vol_blocked` and documents this. The fixing, by contrast, works without Hermes: its window is 10 s and the pusher ticks every 5 s.
- **Seed, re-anchor and buy freshness was 5 s (now ≤ 8 s back, ≤ 2 s ahead: docs/TABLES.md V2.13/V2.19).** Free prints are 4–7 s old by execution: the push accounts on mainnet, and the scrape, which is coarser still. The factory waits for a print ≤ 3 s old, so in practice it needs the Hermes stream.
- **The mirror (2026-12-06, docs/DEVNET.md §8.1)** gives devnet fresh signed prints without Hermes: every ~5 s BTC/SOL Pro push update, postable 3.4–3.9 s (p50) after its publish time; p90 7.4–9.6 s over whole 12-minute runs on the lead's lossy network, 6.5 s in the minutes the link held. The floor is mainnet's own pusher (the account is visible at p50 2.6 s, p90 4–6 s). It does not lift the first finding: the push feeds publish at ≡ 4 (mod 5) with prev = publish − 1, so no mirrored print crosses a 60 s grid point and the sampler stays blocked (`vol_blocked`) unless a Hermes key serves the exact seconds (`at(t)` only, ~2 requests a minute) or the devnet build relaxes `vol_sample`.
- **The ETH push is sparse (22–252 s),** so the ETH alarm fires without Hermes, consistent with NOTES.md §5d. Ship ETH (Balanced) only with a key.
- **Chainlink rule (c)** is plumbed (an operator command supplies the compressed report) but inert: the deploy build returns `FeatureDisabled`.
- **Expiry belongs to the archivist.** It is the keeper that knows no proof is pending. The factory collects again after expiries.
- **Not done.**
  - There are no Jito bundles: `accrue` is a separate transaction.
  - The 1 h adverse-selection breaker in PLAN is not an on-chain instruction, so the factory cannot trip it.
  - Native Catch is not in the programs.
- **Unattributed tables are kept.** A table the close-out cannot tie to a rung (a claims table whose Claim accounts were all closed by their owners, after the keeper's store was lost) stays open; it shows in `airbag_alt_tables{state="unattributed"}` and can be deactivated by hand, after which the keeper closes it.
- **The shared runtime lives in `archivist-prover/src/kit`**, because the task scoped the workspace to the two packages. Moving it to `keepers/kit` is a pure move.

## Files

```
keepers/README.md
keepers/archivist-prover/  package.json tsconfig*.json vitest.config.ts .gitignore .env.example README.md
  config/archivist.example.json
  scripts/smoke-localnet.mjs scripts/rpc-selftest.mjs
  src/main.ts src/index.ts
  src/kit/{index,config,cluster,log,metrics,store,chain,sender,keys,prints,mirror,mirror-relay,postbox,alts,closeout,batch,state,runtime}.ts
  src/archivist/{touch,prover,fixing,service}.ts
  test/{kit,prints,mirror,rules,archivist,alts,closeout,deployment,vm.archivist}.test.ts   test/fixtures/mirror/ (one real mainnet push round)
  test/support/{mockChain,world,runtime,vmChain}.ts
keepers/rung-factory/  package.json tsconfig*.json vitest.config.ts .gitignore .env.example README.md
  config/{recoverable-first,balanced,traction,localnet-demo,mainnet-canary,factory.example}.json
  scripts/smoke-localnet.mjs
  src/{main,index,presets,plan,reanchor,budget,breakers,factory,config}.ts
  test/{plan,factory,budget,vm.keepers}.test.ts
```
