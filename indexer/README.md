# @airbag/indexer

The Airbag indexer and read API. It polls `getSignaturesForAddress` / `getTransaction` for the three Airbag programs,
the PREDICT pm-AMM and our Flight builder code. It decodes everything into `node:sqlite` with **@airbag/sdk**, and
serves the dashboard, the Hit Board, the cover and verify pages, and Prometheus `/metrics` over `node:http`.

Status 2026-11-25, **[pre-launch]**: the indexer runs against the Airbag program ids (the real ids since 2026-11-25; not deployed to a public cluster). It is tested on transactions
recorded from the VM suite's deployment and on real mainnet transactions. It has also run against a local
`solana-test-validator` and, read-only, against public mainnet RPC. It never sends a transaction.

```bash
pnpm install                                   # repo root (workspace)
pnpm --filter @airbag/sdk build                # the SDK's dist (the indexer imports it)
pnpm --filter @airbag/indexer build            # tsc → indexer/dist
pnpm --filter @airbag/indexer test             # vitest: 8 files, 54 tests, < 3 s, no network

node indexer/dist/main.js run                  # ingest (poll loop) + API on 127.0.0.1:8787
node indexer/dist/main.js run --once --no-api  # one cycle, then exit
node indexer/dist/main.js api                  # API only, from an existing database
node indexer/dist/main.js reindex              # rebuild every derived table from the stored raw transactions
node indexer/dist/main.js status               # cursors, queue, lag (JSON)
node indexer/scripts/record-fixtures.ts        # re-record test/fixtures/vm_lifecycle.json (needs the SDK's vm-bridge)
```

Requirements: Node ≥ 22.13 (`node:sqlite` without a flag; developed on 26), pnpm 11. There are no native modules and no
database server.

## Configuration (all optional)

| env | default | meaning |
|---|---|---|
| `AIRBAG_RPC_URL` | `http://127.0.0.1:8899` | JSON-RPC endpoint (read-only methods only) |
| `AIRBAG_INDEXER_RPS` | `4` | request rate. Public mainnet RPC is rate-limited, so keep it ≤ 4 there |
| `AIRBAG_COMMITMENT` | `confirmed` | or `finalized` |
| `AIRBAG_INDEXER_MAX_TX_VERSION` | `1` | `maxSupportedTransactionVersion`. Pyth posters already send v1. Falls back to 0 once if the node refuses (-32602) |
| `AIRBAG_INDEXER_DB` | `./data/indexer.sqlite` | database file (WAL). `--db` overrides |
| `AIRBAG_PROGRAM_IDS` | the Airbag program ids (`@airbag/sdk` `PLACEHOLDER_IDS`) | `rungs=…,vault=…,claims=…` (or JSON, or a path to a JSON file) to override |
| `AIRBAG_DEPLOYMENT` | — | the deployment manifest (`app/public/deployments/<cluster>.json`, `@airbag/sdk` `parseDeploymentManifest`): program ids, the collateral mint and the cluster. An `AIRBAG_PROGRAM_IDS`, `AIRBAG_USDC_MINT` or `AIRBAG_CLUSTER` that contradicts it is refused |
| `AIRBAG_CLUSTER` | the manifest's, else `localnet` | `devnet` enables the devnet faucet route (below) when a faucet key is set |
| `AIRBAG_USDC_MINT` | the manifest's, else mainnet USDC | the collateral mint (devnet: the team's test token dUSDC) |
| `AIRBAG_FAUCET_KEYPAIR` / `_AMOUNT` / `_TRUST_PROXY` | — / `250` / off | devnet only: the dUSDC mint authority's keypair (keys/devnet/admin.json), the grant in whole dUSDC (≤ 1,000), and whether to take the client IP from the proxy's headers (only behind your own proxy: `X-Real-IP`, else the last `X-Forwarded-For` hop, never the client-set first entry; `api.ts` `clientIp`) |
| `AIRBAG_TEAM_WALLETS` | — | comma list. These wallets count as team, not outside: keepers, factory, admin, team test buyers. Changing the list needs no reindex |
| `AIRBAG_FLIGHT_BUILDERS` | — | our Flight builder authorities. Their proxied orders are flagged `ours`, and the address is polled |
| `AIRBAG_INDEXER_EXTRA_ADDRESSES` | — | further addresses to list |
| `AIRBAG_INDEXER_POLL_MS` / `_ACCOUNTS_MS` | `5000` / `15000` | transaction poll period / account sweep period |
| `AIRBAG_INDEXER_PAGE_LIMIT` | `100` | signatures per `getSignaturesForAddress` page |
| `AIRBAG_INDEXER_BACKFILL` / `_BACKFILL_PAGES` / `_BACKFILL_MIN_SLOT` / `_BACKFILL_RECENT_SLOTS` | `1` / `2` / see below / `216000` | history backfill: on or off, pages per cycle, lowest slot, and the window behind the chain head used when no lowest slot is known |

**The backfill floor.** Back-filling the pm-AMM's whole devnet history costs about 150 MB a day, almost all of it other teams' markets, so the default is never "everything". The lowest slot is the first of these that is set:
1. `AIRBAG_INDEXER_BACKFILL_MIN_SLOT` (`0` back-fills all history on purpose);
2. the deployment manifest's `deploySlot` or `bootstrapSlot` (`AIRBAG_DEPLOYMENT`), when it records one. Nothing of ours is older than that;
3. otherwise the chain slot at the first cycle minus `AIRBAG_INDEXER_BACKFILL_RECENT_SLOTS` (≈ 1 day). It is stored in the database (meta `backfill_min_slot`), so restarts do not move it.

The tail (everything new since the head) is never limited.
| `AIRBAG_INDEXER_HOST` / `_PORT` / `_CORS` | `127.0.0.1` / `8787` / `*` | API |
| `AIRBAG_INDEXER_CONFIG` | — | a JSON file with any `IndexerConfig` fields (`src/config.ts`), applied under the env |

No Hermes key, Privy app id or Kora node is used here. When a proof's print was posted in a separate transaction, the
indexer finds that post in the price account's own history on the chain.

## What it ingests and derives

```
getSignaturesForAddress ─► sig_queue ─► getTransaction ─► raw_txs ──► Processor ──► derived tables ──► API, /metrics
   (cursor per address:              (retry + backoff,     (JSON as        (pure function of raw_txs;
    tail head + backfill frontier)    parked after N)       received)       idempotent, order-independent)
getMultipleAccounts (sweep) ─────────────────────────────► accounts_latest, market_snapshots, vault_snapshots
```

| table | from | notes |
|---|---|---|
| `txs` | every transaction | fee payer, signers, error code (failed transactions are kept: refused buys show in the funnel), top-level instruction names (Codama discriminators), CU, truncated-log flag |
| `events` | `decodeEvents` (SDK) | every Anchor event of rungs/vault/claims, attributed by the invoke stack |
| `rungs`, `fixings`, `checkpoints` | `RungCreated`, `RungSeeded`, `EscrowInitialized`, `ResidualsClaimed(final_lock)`, `CheckpointRecorded/Challenged`, `FixingSettled`, `RungSettled` | each column is written only by the event that owns it |
| `claims` (+ view `claims_v`) | `ClaimBought`, `ClaimPaid`, `ClaimSold`, `ClaimExpired`, `ClaimClosed` | status precedence paid > sold > expired > open; `wallet_class` joins `team_wallets` |
| `payouts` | `ClaimPaid` + the batch's `TouchProven` | **latency** = payout block time − print `publish_time`, and payout slot − `posted_slot` |
| `proofs`, `pyth_prints` | `TouchProven`; receiver / push-oracle instructions (SDK wire decoders) | the signed print (VAA, Merkle message and proof) used by a proof. If it was posted in another transaction, enrichment lists the price account's history before the proof and fetches the post (`aux_txs`) |
| `swaps` | `decodePmAmmSwaps` (SDK): top-level **and inner** pm-AMM swaps | attributed to the **signing user** (a `buy_claim` CPI is credited to the buyer). A `sell_back` through the escrow PDA is credited to the claim owner, and re-anchoring to the vault authority. Each swap is split fee-paying (USDC in/out) vs fee-free (YES↔NO). DAO and creator fees come from the token deltas of the swap's `dao_usdc` / `creator_usdc` accounts. With several swaps sharing those accounts, or no token balances, the program's `fee_of` split is used for USDC-in swaps (INTERFACE.md §5) |
| `vault_flows` | `RungSeeded`, `ReserveLocked`, `ReserveReleased`, `ClaimPaidOut`, `Collected`, `TeamDeposited`, `WithdrawalExecuted`, `FeesSwept` | every reserve movement, with `reserve_delta` |
| `fee_flows` | pm-AMM swaps, `CreatorFeesForwarded`, `FeesSwept`, `BountyPaid` | `pm_dao`, `pm_creator`, `creator_forwarded`, `swept_*`, `bounty_paid` |
| `flight_orders` | Flight `proxy_instruction(place_market_order)` (layout per spikes/phoenix NOTES §3.1, re-encoded byte for byte by the SDK) | builder authority, trader, side, lots, flags, `ours`, `with_buy_claim`, Phoenix return data (raw) |
| `vol_samples`, `breakers` | `VolSampled`, `BreakerTripped` | |
| `program_upgrades` | BPF loader instructions on the pm-AMM or our programs | `Upgrade`, `ExtendProgram`, `SetAuthority`… A pm-AMM upgrade halts sales until re-pinned |
| `market_snapshots` | account sweep | **Market diffs**: one row per pm-AMM Market change. It holds the pool price and z from the SDK's WASM engine, reserves, L₀, LP shares, the collateral vault and YES/NO supplies |
| `vault_snapshots`, `accounts_latest` | account sweep | decoded Vault books, rung terms, fixings, escrows, inventories and open claims, written only when the bytes change |
| pricing tables (`accounts_latest` kind `tables`, `meta` `tables_*`) | account sweep + `TablesStaged` / `TablesActivated` / `TablesCancelled` events | the `Tables` account of the version `Config.active_tables_version` names, read in every sweep (below) |

**Pricing tables follow the active version.** The gates read `Tables` at `Config.active_tables_version`, and a roll
(`update_tables(v + 1)`, then `activate_tables` after the timelock; docs/TABLES.md §7) moves it. Each account sweep
reads Config and then the `Tables` PDAs (`@airbag/sdk` `tablesPda`) of: the active version; `active + 1` (a staged roll
whose `TablesStaged` event has not been indexed yet); and every version above the active one that a tables event named
or an earlier sweep saw. The batch uses the version the previous sweep found; when the fresh Config names another
(the first sweep, or a roll) the missing versions are read in a second `getMultipleAccounts` in the same sweep, so the
switch needs no restart. A `Tables` account that does not decode (a changed tables format) is stored as
`{ error }` and listed with `status` from its last event; it never stops the sweep. `meta` keeps
`tables_active_version`, `tables_active_address`, `tables_versions` (every version seen) and `tables_pending` (staged
versions above the active one).

**Restart safety.** Several steps each commit in a single SQLite transaction:
- listing a page together with moving the cursor;
- fetching a transaction together with dequeuing it;
- processing a transaction together with marking it processed.

So a crash at any point loses nothing and duplicates nothing. Re-processing first deletes that signature's rows. A
transaction whose processing throws is rolled back and parked (`process_error`) so it cannot stall the rest; it is retried
on the next start or on `reindex`. If the program ids, the pm-AMM, the USDC mint or the builders change, the indexer
re-derives on open. `/metrics` shows lag, queue depth, parked items and truncated logs.

## API (GET, JSON, plus one devnet-only POST; amounts are 6-decimal base units, i128 and fixed-point values are decimal strings)

| path | for |
|---|---|
| `/health`, `/v1/status` | liveness, lag, cursors, queue, processing errors; `/v1/status` also carries `tables: { activeVersion, activeAddress, pendingVersion, pendingActivatesAt }` |
| `/v1/dashboard` | claims by status, cover sold and open, premiums, payouts, outside vs team buyers. It also covers rungs; the vault (reserve, locked cover, coverage alarm, reconciliation); pm-AMM traction (fee-paying USDC volume, fee-free volume, outside wallets, fees); payout latency; calibration; breakers; program upgrades; and `tables` (the same summary as `/v1/status`) |
| `/v1/tables` | the pricing tables: `activeVersion`; `active` (`version`, `address`, `status`, `stagedAt`, `activatesAt`, `slot`, decoded `params`); `pending` (staged versions above the active one, same shape); `versions` (every version seen, `superseded` for an older active one, without params); `history` (`TablesStaged` / `TablesActivated` / `TablesCancelled` with version, ETA, params hash, slot, block time, signature) |
| `/v1/hitboard?asset=BTC&class=ladder` | rungs grouped by asset and expiry. Each has its barrier, status (live / touched / locked / settled), pool price, reflection odds `2·p`, claims, cover and outcome |
| `/v1/rungs?asset=&class=&status=`, `/v1/rungs/:rung` | the rung with its claims, proofs, checkpoints, fixing, Market history, swaps and decoded accounts |
| `/v1/claims?owner=&rung=&status=`, `/v1/claims/:claim`, `/v1/wallets/:address` | the cover page |
| `/v1/verify/:claim` | the Verify page. It returns the claim window and barrier, the accepted proof, and the signed print (VAA hex, message hex, Merkle proof) for in-browser signature checks. It also returns server-side checks: armed before the print, before expiry, through the barrier, print price = proven price, feed = asset, rule-(a) conf cap |
| `/v1/payouts`, `/v1/latency` | recent payouts and the latency distribution |
| `/v1/calibration` | predicted `2·D*·m` (stored at purchase) vs realized touches. Reported in buckets with Wilson 95 % intervals, by asset × direction × class × horizon, with the Brier score and loss ratio |
| `/v1/volume?by=day`, `/v1/fees`, `/v1/vault`, `/v1/flight?ours=1`, `/v1/upgrades`, `/v1/tx/:signature` | traction, fee flows, vault books, Flight orders, the upgrade watch, and one decoded transaction |
| `/v1/metrics/weekly?end=&days=` | one period's traction (default: the 7 days to now; `end` unix seconds or ISO 8601, `days` 1–31, `src/weekly.ts`): claims bought, cover, premiums and loadings, each split team / outside (`team_wallets`); claims paid, expired, sold; payouts with print-to-payout latency (p50, p90, max); fee flows, with the pm-AMM DAO cut as `daoReceipts`; fee-paying pm-AMM swaps and volume by wallet class; distinct wallets (team / outside / protocol); rungs created and settled, fixings settled; re-anchors; the reserve at both ends. Labels say test dUSDC and no real users on devnet. `pnpm weekly-post [--end 2026-12-08] [--days 7] [--base URL]` renders it as a short markdown post (`scripts/weekly-post.ts`, one GET to the devnet API by default) |
| `/v1/odds` | the public touch-odds API (`src/odds.ts`): every rung whose window is open, with pool odds (2·YES price), the anchor's D* at the anchor smile and its reflection, the historical odds min(0.99, 2·D*·m) at the premium entry (the Hit Board's numbers), `touched` (the newest stored print is through the level, as the board shows it), `lastProvenTouchAt` (the newest accepted proof's print time: a past touch does not stop sales, since a claim bought later needs its own touch), and `sellable` with `reasons` (touched, not seeded, pauses, breakers, final/event lock, stale σ̂, sales band, up refusal, pool off its anchor). From stored state only, no RPC call: the active tables, Config's policy, the Vault, each `VolState` (σ̂ and its last sampled print) and the newest indexed print of the feed (`spot.ageS` says how old). Cached 5 s (`cache-control: public, max-age=5`); 503 without the WASM engine |
| `/v1/odds/quote?asset=&level=&direction=&end=` | touch odds for any level and window, as a rung created now would be gated: `asset` BTC or SOL, `level` a decimal price (0.2×–5× spot, ≤ 8 decimals), `direction` up/down (optional: inferred from the spot; a level already reached is refused), `end` unix seconds or ISO 8601 with a zone (60 s to 400 d ahead). Same engine and cache as `/v1/odds`; 400 on any bad input |
| `POST /v1/devnet/faucet` `{"wallet"}` | **devnet only** (`AIRBAG_CLUSTER=devnet` + `AIRBAG_FAUCET_KEYPAIR`; 404 elsewhere): creates the wallet's dUSDC account and mints the grant (default 250 dUSDC). One grant per wallet per 24 h, 5 per IP per 24 h, 60 per hour in all, kept in the SQLite `meta` table. The key must be the mint authority and the RPC must not be mainnet or testnet, else 503 (`src/faucet.ts`, docs/DEVNET.md §10) |
| `/metrics` | Prometheus 0.0.4: ingestion health, RPC counters, claims, cover, premiums, payouts, reserve and coverage (with the I1 alarm), pm-AMM swaps and volume by fee class / wallet class / context, fees, the **payout-latency histogram**, calibration, loader instructions, and the tables roll: `airbag_tables_active_version`, `airbag_tables_pending_version` (0 when none), `airbag_tables_pending_activates_at_seconds` (while one is staged) |

## Verification (what was run, 2026-11-24)

| check | result |
|---|---|
| **VM lifecycle fixture** (`test/fixtures/vm_lifecycle.json`). `scripts/record-fixtures.ts` drives clients/ts/vm-bridge (tests/litesvm World: our SBF programs + mainnet-dumped pm-AMM / SPL / Metaplex / Pyth / Wormhole ELFs). It ran 34 SDK-built transactions. Each was recorded in exact `getTransaction(json)` shape: signatures, header, ALT lookups, inner instructions with stack heights, logs, lamport and SPL token balances, CU. It also recorded account deltas after every transaction | The scenario: vol samples (start, sample, gap catch-up); 2 rungs on one fixing (cover + Hit Board ladder); 5 buys (4 outside wallets, 1 team wallet; fresh, accrue-bundled, pending accrual, post-touch, ladder); 1 refused buy (6006 PremiumAboveMax); a team deposit; claim_residuals + a fee-free re-anchor; a sell-back; the archived BTC print posted Full and proven in one transaction (2 paid, 1 sold claim skipped); the conf breaker; 2 final locks; 5 checkpoints; one settle for both rungs; 2 collects; creator fees forwarded and swept; 2 expiries; close_claim |
| replay through the real ingestion path (`test/lifecycle.test.ts`) | Every claim equals its final on-chain `Claim` account field for field. Payout latency is 3 s and 0 slots after the post. The proof is linked to its signed print, and all verify checks pass. **Reserve change on chain = sum of event reserve flows (unexplained 0).** Every Vault lifetime book since the first sweep (premiums, paid, released, seeded, collected, team deposits) equals the event sums. **DAO fees = the DAO token account's change; creator fees − forwarded = the creator account's change**; the sweep splits exactly. Swaps: 5 `buy_claim` CPIs credited to the buyers, the sell-back to the owner (gross = net + fees), the re-anchor fee-free and `protocol`. 4 outside wallets, the team wallet excluded. Calibration: 5 resolved, 3 touched (the sold claim counts as touched) |
| restart safety (`test/ingest.test.ts`) | Pages of 2 signatures with one cycle per slot (tail + backfill) give the same rows as one shot, and each transaction is fetched once. Backfill page by page. A crash mid-fetch with failing RPC, then a restart on the same file: identical, no duplicates. An exception inside processing rolls back, parks without stalling the rest, and is retried after restart. Null `getTransaction` results back off and are parked after `maxAttempts`. Reindex, double processing and **reverse-order** processing all reproduce the same rows. A fingerprint change re-derives |
| real mainnet transactions (`test/mainnet.test.ts`) | Flight order `5ggEfTnj…`: the order is decoded and re-encoded byte for byte with the SDK, and indexed as ours through the builder address. Pyth `t1LDvJFt…`: the VAA, message and Merkle proof equal the archived payload, and enrichment links a proof to a post made in a separate transaction. pm-AMM `Upgrade` `38tQQzzj…` at slot 457,158,853 (the pinned deploy): recorded as a pm-AMM upgrade |
| API (`test/api.test.ts`) | Every route on a real `node:http` server. `/metrics` lines all parse. 400 / 404 / 405 / CORS behave as expected |
| tables roll (`test/tables.test.ts`, 2026-11-25) | The VM lifecycle replay (Tables v1 active), then a staged v2 (a real `TablesStaged` event through the processor, the fixture's own Tables bytes re-encoded with the generated codec): v2 is `pending`, the active version stays 1. Then Config.active_tables_version = 2 and v2 active: the next sweep reads v2 (and probes v3), no longer v1; `/v1/tables` shows v2 with its own params and v1 `superseded`; `/v1/status`, `/v1/dashboard` and `/metrics` report version 2. The first sweep (no stored version) reads the version Config names in the same sweep. A v4 announced only by an event is read, an undecodable v4 is listed without failing the sweep, and `cancel_tables(4)` clears it |
| tables roll on a local validator (2026-11-25) | `indexer run` (fresh database) against `airbag localnet up`, then a real roll with the localnet admin key: stage, `update_tables(2)`, `activate_tables`. Before: `/v1/tables` active v1, nothing pending. Within one sweep after: active v2 (`BNbaTfqc…`), v1 `superseded`, `history` with the `TablesStaged` / `TablesActivated` events of v1 and v2 and their signatures; `/v1/status` and `/v1/dashboard` `tables.activeVersion` 2, `airbag_tables_active_version 2` (docs/QA-p1.md §8.1) |
| RPC client (`test/rpc.test.ts`) | Retries on 429 / 5xx, no retry on a fatal JSON-RPC error, lossless integers beyond 2^53, the v1 → v0 fallback, chunking |
| live, local | `solana-test-validator` (Agave 4.1.2): a cycle on an empty chain, then a localnet airdrop to a throwaway address indexed through `getTransaction(maxSupportedTransactionVersion 1)`. `run` mode served `/health` and `/metrics` and stopped on SIGTERM in < 0.5 s |
| live, mainnet (read-only, about 20 requests at 2 rps) | The 10 newest pm-AMM transactions: 6 failed July transactions with older discriminators (`pmAmm.unknown`), a failed `InitializeVault` (2026-11-21), and 3 loader transactions (2 `Upgrade`, 1 `ExtendProgram`). None had a swap: mainnet pm-AMM traffic is still near zero |

## Known limits

- **Flight fills.** The indexer records the order as sent (side, lots, limits, builder, trader) and Phoenix's raw return
  data. The fill sizes and the builder fee are not decoded. The layouts of the `place_market_order` return data and of
  Phoenix's log events are not in the spike notes, and this repo does not invent interface facts. The perp-api fills
  endpoint (NOTES §5) is the documented source to join on later.
- **Logs.** Events come from logs. A node that truncates logs (`Log truncated`) loses events. Such transactions are
  counted in `/metrics`. Open claims are also read on every account sweep (`accounts_latest`), which gives the on-chain
  status to reconcile against.
- **Calibration.** A touch counts only when someone proved it. A touch on a rung with no armed claims is not seen. The
  fixing median is recorded separately.
- **Market diffs.** These are account snapshots at sweep time (`AIRBAG_INDEXER_ACCOUNTS_MS`), not per transaction: RPC
  has no historical account state. Each swap's own amounts and fees are exact from the transaction.
- **Scale.** SQLite with WAL holds the expected launch volume (hundreds to thousands of claims). Moving to Postgres would
  mean replacing `src/db.ts` only. The PLAN's Yellowstone / Helius streaming is not used, by design: plain JSON-RPC
  polling needs no key.
