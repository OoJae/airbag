# Airbag threat model

> **Status: pre-launch.** No Airbag program is deployed yet. Every mitigation below is **planned** until the "Status" column links a test or a transaction. Version 0.2, 2026-11-20: rows T10, T17, T18, T20 and T21 updated after the deployment-hardening pass (`docs/REVIEW-p1.md` §8); their tests run on SBF bytecode in LiteSVM next to the mainnet-dumped dependency ELFs (`tests/litesvm`, 30/30). Version 0.2.1, 2026-11-24: T17 extended by the verification pass (`docs/REVIEW-p1.md` §9, P1-L7).
> Sources: `PLAN.md` (sections "Airbag spec", "Architecture" > "Safety", "Verification"), the champion spec §4.5, and the red-team report. On-chain facts come from mainnet RPC reads at slot 471,517,128 (2026-11-19 23:19 UTC) unless noted.

## 1. Scope

Covered:
- the three programs `airbag_rungs`, `airbag_claims` and `airbag_vault`;
- the shared crate `airbag_guard`;
- the two keepers (`archivist-prover`, `rung-factory`);
- the indexer and dashboard;
- the app (Privy embedded wallets, Kora fee payer);
- every external program we read from or call.

Not covered: Phoenix's own solvency and liquidation engine; Solana consensus; the internals of the Pyth and Chainlink signer networks. We treat these as trusted dependencies and bound our exposure to them (see §5).

## 2. Assets

| # | Asset | Where it lives | Worst case if lost |
|---|---|---|---|
| A1 | **Reserve USDC** (team capital plus premium loading). Invariant: ≥ Σ open cover | `airbag_vault` reserve token account | Unpaid claims; loss of team capital |
| A2 | **Rung pool liquidity** (vault seeds in pm-AMM markets) | pm-AMM market vaults, LP position owned by our PDA | Seed loss, up to the ~$3K Starter tier |
| A3 | **Escrowed rung tokens** (2X per open claim) | `RungEscrow` PDA token accounts | Claim backing lost (the reserve still pays) |
| A4 | **Claim state** (owner, X, window, status) | `Claim` PDAs | Double pay or missed pay |
| A5 | **Fixings and settlement outcomes** | `Fixing` and `Rung` PDAs; pm-AMM `resolve_market` | Wrong rung outcome, mispaid LP and claim value |
| A6 | **Config, tables (s, m), allowlists** | `Config` and `Tables` PDAs | Mispricing; acceptance of forged oracles |
| A7 | **MarketAuthority PDA**: SOL for rent, plus its creator-fee USDC account | `airbag_rungs` | Rung creation halts; fee theft |
| A8 | **Admin keys** (Squads members), pause-guardian keys | Hardware wallets | Malicious upgrade or config change (timelocked) |
| A9 | **Keeper hot keys and bounty balances**; Hermes API key | Keeper hosts | Stale or missing proofs; leaked key cost |
| A10 | **Users' wallets and session-signer policies** (Privy), **Kora fee-payer SOL** | Privy, Kora | Unauthorized user transactions; fee-payer drain |
| A11 | **Users' own Phoenix accounts** (never custodied; Catch v1 deposits into them) | Phoenix | Misdirected deposit |
| A12 | **Integrity of public numbers** (dashboard, transaction index, archive) | Indexer and Postgres | Misleading traction claims; loss of judge trust |
| A13 | **Compliance posture** (geofence, terms) | App and API | Regulatory exposure (see `docs/compliance/`) |

## 3. Trust boundaries

```
 user wallet ──(signs)──► app/API ──(builds tx)──► [airbag_claims] ──CPI──► pm-AMM swap (user is signer)
      │                                               │  ├─reads──► Pyth PriceUpdateV2 (owner = receiver program)
      │                                               │  ├─CPI────► Chainlink verifier (Gt9S41…)
      │                                               │  └─CPI────► Hawkeye views (read-only)
      └─(signs, same tx)─► Flight proxy_instruction ─► Phoenix Eternal   (we never write-CPI into Phoenix)
 keepers ──(permissionless ixs)──► [airbag_rungs]/[airbag_vault] ──CPI──► pm-AMM initialize/resolve/LP ops
 Squads (3-of-5, 72 h timelock) ──► upgrades, config, tables     pause guardian (2-of-3) ──► pause sales/re-anchor only
```

| Boundary | What crosses it | What we assume |
|---|---|---|
| B1 user ↔ app/API | quotes, unsigned transactions, attestation | The frontend can be compromised. Wallet simulation is the user's last check (T23). |
| B2 app ↔ our programs | instructions | Every account is validated on-chain. Nothing from the client is trusted. |
| B3 our programs ↔ pm-AMM `GV1FMG…` | CPI (initialize, swap, resolve, LP) | The code can change at any time under a single key (T13). |
| B4 our programs ↔ Pyth receivers | account reads (`PriceUpdateV2`) | Signatures are checked by the receiver. Its signer set and config are governed by Pyth (T4). |
| B5 our programs ↔ Chainlink verifier | CPI `Verify` | The DON signs honestly. Access-control terms are still unconfirmed. |
| B6 our programs ↔ Hawkeye | read-only CPI | The output format can change at any redeploy (T14). |
| B7 keepers ↔ chain / Hermes | permissionless instructions; paid data API | Keepers can fail or be compromised, but hold no privileged on-chain role (T18, T19). |
| B8 admins ↔ programs | timelocked upgrades and config | Social engineering and pre-signed (durable-nonce) transactions are possible (T16, T17). |
| B9 indexer ↔ public | numbers on the dashboard | Must reconcile with on-chain state (T22). |

## 4. Actors

- **Honest user**: buys and holds claims.
- **Informed or latency-advantaged buyer**: trades on stale pools or momentum.
- **Prover**: anyone. May be adversarial: forges, replays, spams.
- **Outside arbitrageur**: against our pm-AMM pools.
- **Oracle signers**: Pyth routers / guardian set and receiver governance; the Chainlink DON.
- **pm-AMM upgrade authority**: `2TBg1fasPKnBczbtJpvD6LmEUxNnCoigTDQHB3VnUpv7`.
- **Phoenix operators**: Eternal/Flight/Ember upgrade authority `GPgADQ…`; Hawkeye upgrade authority `Ghcyhai…`.
- **Our admins and pause guardian**; a **compromised insider**.
- **Griefers and spammers.** **MEV searchers and validators.**
- **Restricted persons** trying to get around the geofence.
- **Phishing sites** impersonating Airbag.

## 5. External dependency snapshot

From mainnet `getAccountInfo` on each program and its ProgramData at slot 471,517,128 (2026-11-19 23:19 UTC); deploy times from `getBlockTime`. The program-ID sources are listed under the table.

| Dependency | Program ID | Upgrade authority | Last deploy (slot, UTC) | How we use it |
|---|---|---|---|---|
| PREDICT pm-AMM | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` | `2TBg1fasPKnBczbtJpvD6LmEUxNnCoigTDQHB3VnUpv7` | 457,158,853 (2026-10-15 07:45) | CPI: initialize, swap, resolve, LP ops |
| Phoenix Eternal | `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih` | `GPgADQrhzGoUgLqxsZMKvSpwcLaJFVTq6gEixKhmcwpm` | 471,017,960 (2026-11-18 17:28) | None from our programs. Users sign Flight orders. |
| Phoenix Hawkeye | `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj` | `GhcyhaiSvr6Sd9FDp5Bpe4LT4ny4WqZfwZEvnFxAgMgE` | 466,314,629 (2026-11-07 00:42) | Read-only CPI (`ViewMargin`, `ViewLiquidationPrice`) |
| Phoenix Flight | `F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W` | `GPgADQ…` | 454,308,634 (2026-10-07 18:52) | User-signed `proxy_instruction` in the same transaction |
| Phoenix Ember | `EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy` | `GPgADQ…` | 395,020,704 | Catch v1 wrap, user-authorized |
| Pyth receiver (Core) | `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` | `6oXTdojyfDS8m5VtTaYB9xRCxpKGSvKJFndLUPV3V3wT` | 327,047,637 | Owner of accepted `PriceUpdateV2` accounts |
| Pyth receiver (Core Compatible) | `rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp` | `6oXTdojy…` | 417,825,260 | Same, if allowlisted (open question to Pyth) |
| Pyth Pro verifier | `pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt` | `6oXTdojy…` | 330,575,503 | Not used in v1 |
| Chainlink Data Streams verifier | `Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c` | `AAL4q1SZddd2SzdSa5ZBGDPHxRcoZE5RB7kNytK2edAD` | 306,675,177 | CPI `Verify` (proof rule (c), checkpoint fallback) |

Sources for the program IDs:
- **Phoenix:** `ts/src/generated/programMetadata.ts` and `rust/ix/src/flight/constants.rs` in github.com/Ellipsis-Labs/rise-public @ `f67e8b450d29a2c1031eb4669c6c70afefdab9fc`.
- **Pyth receivers:** `target_chains/solana/pyth_solana_receiver_sdk/src/lib.rs` in github.com/pyth-network/pyth-crosschain @ `de5612d4a7a9f86de1a84308578c204184e8b767`.
- **Pyth Pro:** https://docs.pyth.network/pro/contract-addresses.mdx.
- **Chainlink:** https://docs.chain.link/data-streams/tutorials/solana-onchain-report-verification.
- **pm-AMM:** PLAN.md and research; the RPC read confirmed the ProgramData.

**Observed cadence.** Phoenix Eternal was redeployed about 30 hours before this snapshot. The red team also saw a redeploy about 2 days before Nov 19. Plan for weekly or more frequent Phoenix redeploys (affects T14).

## 6. Threats and mitigations

Status codes: **P** = planned (in PLAN.md), **T** = covered by a named test (link it), **L** = verified live (link the transaction), **O** = open design item (§8).

### 6.1 Oracle and settlement

| ID | Threat | Impact | Mitigation (PLAN.md) | Test | Status |
|---|---|---|---|---|---|
| T1 | **Oracle forgery**: a fake `PriceUpdateV2` (wrong owner or discriminator), a **partially verified** update, the wrong feed, or a print outside the confidence cap | False payout; reserve drain | `airbag_guard` checks: owner ∈ receiver allowlist; Anchor discriminator; `VerificationLevel::Full` only (the receiver records `Partial{num_signatures}` when below quorum); feed ID; conf ≤ 0.25% of price for rule (a), ≤ 1% for checkpoints | adversarial: "forged or partially verified updates", "wrong feed" | P |
| T2 | **Replay**: a valid print reused outside its window, or used to pay the same claim twice | Double pay; out-of-window pay | Window `t0+30 s ≤ publish_time ≤ T`; proofs accepted until T + 1 h; one terminal state per claim (I3). Reusing **one** print across **many** claims is correct, because a touch is a fact. **Implementation note:** a `PriceUpdateV2` account can be **overwritten in place** by its `write_authority` (`init_if_needed` plus a write-authority constraint in the receiver at `de5612d4`), and closed through `reclaim_rent`. Proofs must therefore copy (feed_id, publish_time, prev_publish_time, price, conf) into our own event or account at proof time, and never rely on the account address as an identity. | adversarial: "replays", "out-of-window prints" | P / O |
| T3 | **Equivocation**: two different valid signed updates for the same feed and checkpoint | Settlement manipulation; inconsistent outcomes | 5-checkpoint median at T, T+15, T+30, T+45 and T+60 s using the crossing rule `prev_publish_time < t_k ≤ publish_time`. `challenge_checkpoint` voids an equivocated checkpoint during a 10-minute window, and Chainlink replaces it. No instruction takes an outcome argument (I5). | adversarial: "equivocating checkpoints" | P |
| T4 | **Signer-set compromise or governance change** at Pyth: the router quorum, or the receiver's `config.wormhole` and `minimum_signatures`, which governance can change **without a program redeploy** | Forged "Full" prints. Every claim near the price could pay. | Claims above the size threshold need rule (c) Chainlink. Rule (b) uses the same signers, so it is **not** independent. Caps per claim, per rung and per asset-direction; breakers on conf and staleness; reserve ≥ open cover bounds the total loss. **Add:** watch the receiver **Config** account and the guardian-set account as well as ProgramData; any change pauses sales and re-allowlists after 24 h. | fork test: Config change trips the guard | P / **O** |
| T5 | **Oracle outage, staleness, or conf widening during a wick** | A real touch is never provable (the claim expires unpaid). Stale buys. | Disclosed as oracle and basis risk. Buys need a Pyth update ≤ 2 s old. Breakers: staleness > 5 s, conf > 0.25% for 30 s. The proof window extends during pauses. Settlement fallback after 72 h (I9). | unit: freshness and breaker conditions | P |
| T6 | **Basis**: the Pyth print differs from Phoenix's liquidation mark | The user is liquidated and not paid, or paid and not liquidated | Wording: "Pyth-touch odds", never "liquidation odds". Barrier buffer shown at purchase. P4 adds a Phoenix-mark trigger through Hawkeye. | — | P (disclosure) |
| T7 | **Settlement manipulation near T**: pushing a print at the checkpoint instant | Wrong rung outcome; mispriced LP and escrow value | Median of 5 checkpoints over 60 s; conf ≤ 1%; per-rung manipulation-cost bound published; final lock at T − 5 min withdraws liquidity | Monte Carlo and adversarial | P |
| T8 | **Rung never settles** (no data) | LP and escrow value stuck | `fallback_settle` after 72 h: median of ≥ 3 checkpoints, else the first verified print after T + 60 s (I9) | fuzz: "every rung settles within 72 h" | P |

### 6.2 Market and pricing

| ID | Threat | Impact | Mitigation (PLAN.md) | Test | Status |
|---|---|---|---|---|---|
| T9 | **Stale pools and adverse selection**: latency arbitrage against stale pm-AMM rungs; momentum buyers after the first leg of a cascade; informed buyers before events | Underwriting loss; LVR above budget | Sales only while 1% ≤ D* ≤ 35% and T − t ≥ 10 min; fresh Pyth ≤ 2 s; quotes rescaled to the current time (PRs #6/#7 math, vendored); vault re-anchors first and band-checked toward the on-chain anchor; event lock ±5 min; breakers (\|5-min return\| > 4σ; 24 h drawdown > 10% NAV); t0 + 30 s delay; LVR launch gate < 15% | adversarial: "stale-pool buys"; Monte Carlo gate | P |
| T10 | **Pool manipulation before a buy**: push the rung price down (YES↔NO swaps are free once you hold inventory), buy cheap cover, unwind | Underpriced claims | `buy_claim` rejects when the pool's z lies outside `max_dz` of the on-chain anchor D* (`PoolOutOfBand`), and the loading is floored at the gate's D* (F7). Near a table-bucket boundary the dearer bucket applies, so the buyer cannot pick a cheaper bucket by choosing the print or the second (P1-L4). | `adversarial.rs::self_sandwich_is_priced_on_the_floor_or_refused`; host `table_and_event_lookups` | **T** |
| T11 | **Model error and correlated tails** (GBM underprices 24–52 h tails 2–2.7x) | Systematic underwriting loss | Empirical path multiplier m and smile s, timelocked tables; margin λ; sell only calibrated windows; publish calibration error | calibration backtest | P |
| T12 | **Market-ID squatting or look-alike markets** (global u64 `market_id` namespace) | CPI into an attacker's market; fake escrow | Random 48-bit IDs; check `market.authority == MarketAuthority PDA` on every CPI; the `Rung` PDA pins the market pubkey | adversarial: "squatted market IDs" | P |

### 6.3 Dependencies and upgrades

| ID | Threat | Impact | Mitigation (PLAN.md) | Test | Status |
|---|---|---|---|---|---|
| T13 | **pm-AMM upgrade** (single key; unaudited) changes semantics or drains vaults | A2 and A3 lost; mispriced sales | ProgramData slot guard (expected 457,158,853) blocks **every** pm-AMM CPI on mismatch. Payouts and expiries **never call the pm-AMM**, so they keep working from the reserve. Caps keep seeds at the Starter tier. Final lock withdraws liquidity. Ask Spark for upgrade notice. | fork: patched ProgramData slot → buys, re-anchors and sell-backs revert; payouts succeed | P |
| T14 | **Phoenix or Hawkeye change**: redeploys (Eternal 2026-11-18, Hawkeye 2026-11-07), view format changes, admin freeze or reduce-only, Ember withdrawal queue | Attached-cover sizing wrong or failing; Catch deposits fail | No write CPI into Phoenix. Hawkeye is used only to cap attached cover at verified exposure. A Hawkeye ProgramData change re-allowlists by multisig after 24 h; attached-cover sales pause meanwhile, wallet mode is unaffected, and proofs are untouched. Pinned Rise SDK; mainnet-fork CI. If Catch v1 fails, the payout simply stays in the wallet. | fork CI against current bytecode | P / **O**: guard scope (see §8) |
| T15 | **Pyth or Chainlink program upgrade** | Account semantics change | Re-allowlist after 24 h; the proof window extends meanwhile | fork | P |

### 6.4 Governance and keys

| ID | Threat | Impact | Mitigation (PLAN.md) | Test | Status |
|---|---|---|---|---|---|
| T16 | **Durable-nonce admin attack** (the Drift vector: pre-signed admin transactions held and replayed later) | Malicious config or upgrade executed without fresh consent | Admin instructions are rejected when instruction 0 is `AdvanceNonceAccount`. Solana identifies durable-nonce transactions exactly this way: instruction index 0 (`NONCED_TX_MARKER_IX_INDEX = 0`) must be System `AdvanceNonceAccount` (anza-xyz/solana-sdk `svm-transaction/src/svm_message.rs`, `get_durable_nonce`, @ `129a6da`). The 72 h timelock applies on top. | adversarial: "durable-nonce admin transactions" | P |
| T17 | **Admin key compromise or malicious upgrade of our programs** | Any logic change after 72 h | Squads 3-of-5 hardware keys plus a 72 h timelock on upgrades, config and tables (compile-time 72 h floor). Every admin instruction fits one packet and one Squads v4 proposal: the 1,237 B config is staged in ≤ 620 B chunks and finalized by its sha256, readable in `PendingConfig` for the whole timelock (P1-H1). **Open claims keep their rung's frozen terms** (arm delay, grace, conf caps, feed, rule-(a) budget), so a config change binds new rungs only, and the terms it may give them are bounded (P1-L1). A feed change cannot split a new rung across two feeds: a rung joins an existing fixing only on the feeds that fixing froze (`FixingFeedMismatch`, P1-L7). The pause guardian can pause sales and re-anchoring only. No admin path to outcomes, payouts or the locked reserve (I5, I7). Verified builds still to do. The dashboard shows pending timelocked actions. `airbag_rungs` becomes immutable after 4 incident-free weeks. Open: a guardian veto over queued changes (review O3). | `hardening.rs::admin_instructions_fit_a_packet_and_a_squads_proposal`, `hardening.rs::frozen_terms_survive_a_config_change`, `hardening.rs::a_rung_joins_a_fixing_only_on_its_frozen_feeds`, `adversarial.rs::durable_nonce_admin_transactions_are_rejected` | **T** / O (veto, verified build) |
| T18 | **Keeper or rung-factory key compromise** (or a keeper bug: a stale σ, wrong units) | Bounty theft; bad re-anchors; **a mis-seeded pool** whose first outside trader takes up to the pool's curve value (≈ 60 % of the deposit at a 35 % seed; $418 of expected value per $1,000 traded in the review's case) | Keepers hold no privileged on-chain role for payouts or settlement. **Both re-anchors and seeds are band-checked against the on-chain oracle anchor D*** (fresh Full print from a pinned receiver + Wormhole receiver, fresh EWMA σ̂, active table smile): a re-anchor may only move the pool toward D* inside `max_dz`, and `seed_rung` refuses a seeded pool outside `max_dz` of `Φ⁻¹(D*)` (`SeedOutOfBand`, P1-M2), so a rogue keeper or factory can mis-price a rung only within the band and cannot withdraw. Seeds come from free reserve only, ≤ `max_seed_per_rung` ($5,000 at launch). The sampler the anchor depends on cannot be steered (in-order grid; an unusable grid print is skipped, not chosen, P1-M1). Minimal SOL on hot keys; rotation. Residual: the keeper role (`VaultParams.keeper`) is one key that can still choose WHEN to re-anchor and seed within the band. | `review_p1.rs::seed_price_must_match_the_oracle_anchor` (35 % seed vs fair 4.72 % → refused; 1.1 × D* accepted); `cu.rs::buy_sell_and_reanchor_variants` (`ReanchorNotToward`); `adversarial.rs::sampler_and_breakers_cannot_be_steered` | **T** / O (keeper role split) |

### 6.5 Liveness, solvency and griefing

| ID | Threat | Impact | Mitigation (PLAN.md) | Test | Status |
|---|---|---|---|---|---|
| T19 | **Keeper failure** (no proofs posted, no locks, no settlement) | A touched claim goes unpaid if nobody proves by T + 1 h; rungs unsettled | Everything is permissionless: `npx airbag prove`, `settle_rungs`, `trip_breaker`, `expire_batch`. Prover bounties (25% of swept fees). Multiple keeper instances. Public archive. Dashboard alarms. **Residual:** the T + 1 h deadline can leave a touched claim unpaid; this is disclosed. | fork e2e: a third wallet proves | P |
| T20 | **Reserve exhaustion**: a reverting wick triggers every rung above it, and the escrowed digitals then expire worthless | The reserve pays out heavily | Invariant reserve ≥ Σ open X (I1), enforced at buy through `lock_reserve`. Caps (timelocked): per claim by tier ($100/$250/$500; $50 with promo credit); per rung ≤ 25% of reserve and, when on, ≤ k × the vault's **own** share of pool value (outside liquidity cannot lift it, P1-L3); per asset-direction ≤ 60% of reserve; **per product class: cover ≤ 30%, ladder ≤ 70% of reserve** (capital model v2, "Recoverable-first": the split bounds the worst historical weekend below 30% of the reserve). The v2 launch default turns the 5 × V cap off (it discarded 32–48% of claims; VERIFY_v2 §9: the 1-in-100 month at caps is $214–$353 worse without it at Starter/Lean sizes). Monte Carlo gate: ruin < 1% at caps (0.00% in all v2 setups). Scale tiers only after a live weekend lands within calibration. **Worst case is loss of team capital, not unpaid claims.** | host: randomized vault sequences (both param sets), `pool_cap_off_and_class_shares`; SBF: `hardening.rs::recoverable_first_parameters` (`ClassCapExceeded`), `outside_liquidity_does_not_lift_the_rung_cap` | **T** |
| T21 | **Griefing**: invalid-proof spam; dust claims that use up cap headroom; malicious `trip_breaker`; oversized payout batches; promo-credit sybils; consuming a queued change early; outside LP deposits | Higher costs; sales downtime | Cheap early rejection; minimum claim size (1 USDC) and per-wallet caps; breaker conditions are objective, on-chain and auto-resume, and pause sales only; the pm-AMM halt clears permissionlessly once the pin matches, so consuming a queued params change early no longer extends it (P1-L2); payout batches allocate no heap and are capped at 32 pairs (20 claims per transaction under the lock limit); lookup tables; promo credits disclosed, capped ($50 per claim, $1K total), screened, and reported separately. Residual: an outside `deposit_liquidity` blocks USDC-in swaps for the rest of that second (pm-AMM 6015, buyers retry) and can deepen a pool beyond the keeper's re-anchoring stock (sales on that rung pause until partial re-anchors catch up); alert on foreign LP positions | `cu.rs::prove_touch_batch_limits`; `adversarial.rs::pm_amm_program_data_slot_mismatch`; `hardening.rs::outside_liquidity_does_not_lift_the_rung_cap` | **T** / O (foreign-LP alert) |
| T22 | **Misreported numbers**: inflated traction, hidden team volume | Loss of judge and sponsor trust | Dashboard totals reconcile with on-chain accounts; team wallet list published; promo flows tagged; DAO fee inflows cross-checked; open-source indexer | reconciliation job | P |

### 6.6 App and off-chain

| ID | Threat | Impact | Mitigation (PLAN.md) | Test | Status |
|---|---|---|---|---|---|
| T23 | **Frontend or API compromise**, phishing, DNS hijack | Users sign malicious transactions | Wallet simulation; Kora program allowlist; Privy session-signer policies limited to buy, roll (weekly cap) and Catch deposit into the user's **own** Phoenix account; CSP; open-source app; Verify page re-checks proofs in the browser | e2e policy tests | P |
| T24 | **Kora fee-payer drain** | Gasless service halts | Allowlisted programs; rate limits; only API-built transactions for screened users; capped SOL balance | load test | P |
| T25 | **Geofence bypass** | Regulatory exposure | IP, wallet screening, attestation, 18+; optional on-chain sales pass (sales only) (`docs/compliance/geofence-policy.md`) | geofence test matrix | P / O (memo) |

## 7. Invariants (fuzzed; PLAN.md "Verification")

| ID | Invariant |
|---|---|
| I1 | reserve ≥ Σ open X |
| I2 | escrow = 2X per open claim |
| I3 | at most one terminal state per claim (paid, expired or sold) |
| I4 | every payout cites a valid in-window print |
| I5 | no instruction takes an outcome argument; settlement is deterministic |
| I6 | the fee split is exact |
| I7 | funds move only to the owner, or with the owner's signature |
| I8 | caps hold |
| I9 | every rung settles within 72 h + ε when any data exists |

## 8. Open design items found while writing this

1. **(Resolved in P1: the rule-(a) budget is per rung, `RungEscrow.single_rule_paid`.) The Chainlink threshold never fires.** The champion spec requires rule (b) or (c) for "claims over $1,000", but per-claim caps are $100–$500. Apply the threshold to the **aggregate payout per proof** or per rung and window, or lower it below the tier cap. Otherwise a single forged "Full" Pyth print can pay every open claim on a rung (T4).
2. **Dependency guard on Pyth receiver Config.** Pyth governance can change `wormhole` and `minimum_signatures` without a redeploy. Watching ProgramData alone misses this (T4).
3. **Dependency-guard scope.** Guard what we CPI into or parse: the pm-AMM, Hawkeye, the Pyth receivers and Config, and the Chainlink verifier. Pausing on every **Eternal** redeploy (roughly weekly) would idle attached cover for 24 h each time, and our programs never call Eternal (T14).
4. **Proof data capture.** `PriceUpdateV2` accounts are mutable by their write authority. Copy the price message at proof or checkpoint time (T2).
5. **(Resolved: `PoolOutOfBand` at buy, F7 floor, P1-L4 buckets.) Pool band at buy.** Make the anchor band check on `buy_claim` explicit (T10).
6. **Sell-back during the pm-AMM guard.** Sell-back calls the pm-AMM, so it is blocked when the slot guard trips. Disclose this (done in the Terms §7.2), or offer a reserve-funded exit at a conservative price.

## 9. Incident response (skeleton)

1. **Detect.** Alarms fire on:
   - reserve coverage < 100%;
   - dependency ProgramData or Config changes;
   - breaker trips;
   - keeper lag;
   - payout latency.
2. **Contain.** The pause guardian pauses sales and re-anchoring. Payouts, expiries and settlement continue.
3. **Communicate.** Post a status note on the dashboard and repo within 1 hour, and log it in `BUILD_LOG.md`.
4. **Fix.** Ship timelocked upgrades through Squads (72 h). No emergency upgrade path exists by design.
5. **Disclose.** Publish a post-mortem. Bug reports go to `<SECURITY_CONTACT>`; bounty terms are TODO.
