# P0 status: gates and spikes

Status as of 2026-11-20 (UTC), **[pre-launch]**. This report checks each P0 item in `.private/research/PLAN.md` ("Build phases → P0") against what is actually in the repo. The test results below come from runs made for this report, not from the agents' summaries. Nothing has been committed, no transactions were sent, and no outreach has gone out.

> **Update, later the same day: the P0 exit gate is MET** through the documented fallback (LiteSVM 0.16.0 with the mainnet-dumped ELFs, Surfpool not needed). Our three programs build for SBF (`docs/SBF_BUILD.md` §3, reproducible) and run as bytecode next to the deployed pm-AMM, SPL, Metaplex, Pyth, Wormhole, Chainlink, Hawkeye and Phoenix ELFs: `cd tests/litesvm && cargo test` → **30/30** (re-verified 2026-11-24, §2a; it was 29/29 before the verification pass added one test). Every spike gate that needed our code (rows 7a, 7c, 7d, 7e) is answered with measurements in `docs/CU_TABLE.md`; the one deploy blocker found on the way (config too large for a packet, `docs/REVIEW-p1.md` P1-H1) is fixed. See the updated rows of §1, the new §2a and §6. The rest of this report is the original P0 snapshot.

## Executive summary

1. **P0 is mostly done on the host, but its exit gate is not met.** Nothing of ours has run as SBF bytecode yet, because the Agave CLI (`cargo-build-sbf`) and Surfpool are not installed. Installing them (§3.1) is the one blocker that stops P1.
2. **Every test run for this report passed:**
   - `cargo test --workspace`: 161/161, and 217/217 with `--all-features`;
   - the four spike harnesses: 38/38 on dumped mainnet bytecode;
   - the calibration and Monte Carlo self-tests: 12/12 each.
3. **The pm-AMM, Pyth, Chainlink, Hawkeye, Phoenix and Flight programs all run unmodified in LiteSVM** from bytes dumped off mainnet. Most PLAN assumptions held. The corrections are in §4.
4. **Biggest new risk: pools are shallow.** The deployed pm-AMM gives a rung a pool worth only 1–13% of its seed at 1–10% odds. A $100 cover at 5% odds costs +44% over spot with a $1K seed, and +5.6% with $10K.
5. **The Monte Carlo got this wrong.** It treats pool value as equal to the seed (`research/montecarlo/airbag_mc/sim.py:315`), so its "halve the pool seeds" advice is unsafe. Re-run it before committing any capital (§5).
6. **Monte Carlo verdict as computed:** the plan as written fails for Starter (break-even λ 0.40–0.51) and for Target. With half seeds, Starter passes from λ 0.15–0.20. Ruin is 0.00% at the 15% leakage gate in every tier.
7. **Recommendation:**
   - Launch at Starter, with λ = 0.30 published.
   - Set seed sizes only after the corrected re-run.
   - Plan on about 115–150 claims and an all-in result of about −$1.3K after sunk costs.
8. **Two pieces of good news:**
   - A Full-verified Pyth post fits in one transaction (about 99K CU through `rec2HHDD`).
   - Native Catch works through a user-granted Phoenix `DEPOSIT_PERMISSION`. It needs no grant from Ellipsis and no vault trader account.
9. **Our own code still has five open high or medium items:**
   - the self-sandwich premium floor exists in `airbag_math` but is not wired into `buy_claim` (F7);
   - the volatility sampler can be biased (P6/O1);
   - an anchor clamp is missing (I6);
   - dependency re-pins take 72 h instead of 24 h (O2);
   - the timelock can be set to zero (O3).
10. **Owner actions for today:**
    - install the toolchains;
    - send the organizer and Spark drafts, after filling in their placeholders;
    - get a Hermes trial key;
    - register a Flight builder;
    - set up Squads;
    - save the corrected Monte Carlo REPORT.md.

---

## 1. P0 checklist

Legend: **DONE** = met with evidence. **PARTIAL** = substantive work done but the item as written is not met. **BLOCKED** = cannot proceed without the owner or a missing tool.

| # | P0 item (PLAN.md) | Status | Evidence | What is left |
|---|---|---|---|---|
| 1 | Send the outreach questions | **PARTIAL** | Five drafts plus a send order (private correspondence, not published). All unsent. | Owner sends them (§3.3). Three drafts predate the spike results and need edits first. |
| 2 | Get a Hermes key | **BLOCKED (owner)** | Hermes returns 401 without a key (`spikes/oracles/fixtures/hermes_unauthenticated_probe.txt`). Self-serve signup includes a free trial (docs.pyth.network/pro/pyth-core-upgrade.mdx, cited in private correspondence, not published). | Sign up (§3.2). |
| 3 | Register as a Flight builder | **BLOCKED (owner)** | Self-serve at flight.phoenix.trade (docs.phoenix.trade/builder-codes.md). Mainnet fee cap is 10 bps (`spikes/phoenix/NOTES.md` §3.2). | Register with a team wallet (§3.2). |
| 4 | Set up Squads | **BLOCKED (owner)** | Programs implement Config with an admin, a guardian and a timelock (`programs/airbag_rungs/src/instructions/admin.rs`). No multisig exists. | Create a Squads v4 multisig (§3.2). |
| 5 | Write the geofence and terms | **DONE (drafts)** | `docs/compliance/{geofence-policy,terms-of-use,risk-disclosure,non-claims,legal-memo-brief}.md`, each marked as a draft needing legal review. | Legal review. |
| 6 | Commission a legal memo if affordable | **BLOCKED (owner decision)** | The brief is ready: `docs/compliance/legal-memo-brief.md`. | Decide. Recommendation: make it a hard gate before public mainnet sales (§4, row 21). |
| 7a | Fork spike: PDA create_rung → user-signed swap via CPI → resolve | **DONE (SBF, LiteSVM)**: `tests/litesvm/tests/lifecycle.rs` runs create + seed (one tx) → user-signed `buy_claim` swap by CPI → prove → 5-checkpoint settle → `resolve_market` by the MarketAuthority PDA → collect, reconciled to the base unit against the bit-exact replica. Wrapper-CPI swap: 182–192K CU, no penalty over a top-level swap (`docs/CU_TABLE.md` §3). Original status: **PARTIAL** | Deployed pm-AMM ELF (sha256 `cd12a8a7…a457`) runs in LiteSVM 0.16.0. Full lifecycle, all 6 swap directions, 109 bit-exact golden vectors. An off-curve PDA acts as authority, LP and swapper with signature checks disabled (`spikes/pm-amm/harness_results.json` `pda_signer_simulation`; `INTERFACE.md` §10). | **Not measured: the extra compute of calling the swap through our own program.** That needs an SBF build of our programs. |
| 7b | Fork spike: one Full-verified Pyth post, one transaction or several? | **DONE** | One transaction, two ways: `rec2HHDD` `post_update_atomic` at 99,274 CU in a 1,079 B legacy transaction, or the encoded-VAA path on `rec5EKMG` at ~118.2K CU, 1,322 B (needs v1 or a lookup table). `rec5EKMG` `post_update_atomic` records only Partial{3}. Sources: `spikes/oracles/fixtures/replay_results.txt`; `NOTES.md` §0, §5e. | None. |
| 7c | Fork spike: Hawkeye CPI read | **DONE (SBF, LiteSVM, feature build)**: `features.rs::attached_cover_reads_hawkeye_on_the_trader_snapshot`, `view_liquidation_price` 27,601 CU by CPI from `buy_claim`. Original status: **PARTIAL** | All five views run on mainnet Hawkeye bytecode against a one-slot snapshot of a real trader, e.g. `view_margin` 13,598 CU and `view_liquidation_price` 27,601 CU (`spikes/phoenix/harness/results/hawkeye_views.json`). A third-party mainnet CPI of `view_margin` uses 13.1–13.2K CU. | Run the CPI from our program on SBF. `harness/src/onchain.rs` only type-checks on the host. |
| 7d | Fork spike: a Flight order plus buy_claim in one transaction | **DONE (composed)**: 0.77–1.24M CU, ≈ 57 keys, from the measured attached buy (437K) and the mainnet Flight order (0.32M) (`docs/CU_TABLE.md` §5); running both in one LiteSVM transaction needs Phoenix's localnet fixture next to our programs (open). Original status: **PARTIAL** | A Flight `proxy_instruction(place_market_order)` plus another user-signed instruction runs in one transaction on mainnet Flight and Phoenix bytecode, with the builder fee paid at 10 bps (`spikes/phoenix/harness/results/fixture_flows.json`). Mainnet Flight order measured at ~0.32M CU. | Run with a real `buy_claim` once it is built for SBF. Estimated total 1.06–1.10M CU. |
| 7e | Fork spike: measure every CU budget | **DONE (SBF, LiteSVM)**: all 48 instructions measured (`docs/CU_TABLE.md` §1–2; raw frames in `tests/litesvm/results/*.json`). Original status: **PARTIAL** | Measured on dependency bytecode: pm-AMM per instruction (`INTERFACE.md` §10), Pyth and Chainlink (`spikes/oracles/NOTES.md` §5e), Hawkeye and Flight (`spikes/phoenix/NOTES.md` §2.3, §3.4). | Our own instructions have no CU numbers: `buy_claim`, `prove_touch` per payout, `create_rung` + `seed_rung`, `reanchor`. Tracked as `TODO(sbf)` in code and in `docs/ARCHITECTURE.md` §9. |
| 8 | Calibration notebook: 2 years of 1-minute data → m and smile tables | **DONE (Binance proxy)** | `research/calibration/run.py`; `out/{tables.json,k_tables.json,backtest.json,…}`; `REPORT.md` is on disk. Self-test 12/12 (run for this report). | Data is Binance spot, not Pyth: Pyth has no free 1-minute history (404/401, `out/pyth_access.json`). Refit on Pyth once access is bought. |
| 9 | Monte Carlo launch gate | **PARTIAL** | `research/montecarlo/run.py`; `out/results.json` (`verdict` block); self-test 12/12 (run for this report). Verdict in §5. | Pool value is modelled as equal to the seed, which is wrong for the deployed program (§5.2). Re-run before committing capital. `REPORT.md` on disk still has a known false line (§3.4). |
| 10 | Initialize the repo, tag at launch, keep BUILD_LOG.md | **PARTIAL** | git initialized with no commits; `BUILD_LOG.md` is kept. The event's `launch_date` is still `null` and its status is `scheduled` (hackathons.solana.com page data, fetched 2026-11-20). | Owner makes the first commit, then tags at launch (§3.5). |
| — | **Exit: every spike passes, or a documented fallback is chosen** | **MET** via the documented fallback (LiteSVM with mainnet ELFs): 30/30 VM tests on the hardened build (re-verified 2026-11-24, §2a); every user, keeper and admin flow fits 1.4M CU and one 1,232-byte packet; every admin instruction also fits a Squads v4 proposal (`docs/CU_TABLE.md` §7). Original status: **NOT MET** | The fallback for Surfpool (LiteSVM with mainnet ELFs) is documented and working for every dependency. | Open gate: build our programs for SBF and measure the wrapper-CPI swap, `prove_touch` and `create_rung` CU. Needs §3.1. |

**Done ahead of schedule (P1 head start, host only):**
- **`crates/airbag_math`:** 76 tests. Bit-exact replica of the pm-AMM math, fixed-point Φ/Φ⁻¹ with documented error bounds, and premium and quote functions. Two adversarial reviews: `REVIEW.md` F1–F7 and P1–P6.
- **`crates/airbag_guard`, `crates/pm_amm_cpi` and the three programs:**
  - `programs/airbag_{rungs,vault,claims}` with 18 / 18 / 6 instructions;
  - IDLs build with `anchor idl build`;
  - a cross-program lifecycle model (`programs/airbag_claims/tests/lifecycle.rs`) that conserves USDC to the base unit.
- **Program review:** `docs/REVIEW-programs.md`. Findings R1–R7 are fixed; O1–O16 are open.
- **Skeletons:** `JUDGES.md`, `THREAT_MODEL.md` (25 threats) and `README.md`.

## 2. Verification run for this report (2026-11-20)

| Command | Result |
|---|---|
| `cargo test --workspace --offline` (repo root) | 161 passed, 0 failed, 26 test binaries, 37 s |
| `cargo test --workspace --all-features --offline` | 217 passed, 0 failed |
| `cargo test --offline` in `spikes/pm-amm/harness` | 9 passed |
| same in `spikes/oracles/decoder` | 10 passed (3 + 7) |
| same in `spikes/oracles/replay` | 8 passed (2 + 6) |
| same in `spikes/phoenix/harness` | 11 passed (2 + 3 + 6) |
| `python3 -I run.py --selftest` in `research/calibration` | 12 tests OK |
| `python3 -I run.py --selftest` in `research/montecarlo` | 12 tests OK |
| Code cross-checks (grep) | `airbag_guard::pricing::buy_cost` still calls the unfloored `premium::claim_premium` (`crates/airbag_guard/src/pricing.rs:245`), so F7 is open on-chain. `pricing::anchor_z` has no clamp before Φ⁻¹ (`pricing.rs:115`), so I6 is open. `vol_sample` still accepts any fresh print (`programs/airbag_rungs/src/instructions/oracle.rs:37-56`), so P6/O1 is open. Program ids are placeholders (`declare_id!("AirbagRungs111…")` etc.). |

Not re-run for this report: the full Monte Carlo (about 1 h), the full calibration (about 80 s from cache), and any RPC dump script.

## 2a. Verification run for the exit gate (2026-11-20, deployment-hardening pass; re-run 2026-11-24)

The 2026-11-20 run was reproduced independently on 2026-11-24 before any change (189 / 251 host, 29/29 VM in both feature modes, results byte-identical). The verification pass then added one `create_rung` guard (`docs/REVIEW-p1.md` §9, P1-L7) and re-ran everything. The table shows the current numbers, with the 2026-11-20 ones in parentheses.

| Command | Result |
|---|---|
| `cargo test --workspace` | **190 passed**, 0 failed, 26 test binaries (189) |
| `cargo test --workspace --all-features` | **252 passed**, 0 failed (251) |
| `cargo clippy --workspace --all-targets [--all-features] -- -D warnings` | clean in both modes |
| SBF build, rustup-free (`docs/SBF_BUILD.md` §2), and a clean rebuild in a fresh target dir | identical: rungs `72ccc378…6a6f`, vault `2e03b3ae…4b12`, claims `1594a0e9…b04a` (was `44452899…` / `876f4505…` / `4c1688ae…`); ELF flags `0x0`; no frame beyond 4 KB; rustup toolchains unchanged |
| `cd tests/litesvm && cargo test` (LiteSVM 0.16.0, mainnet-dumped ELFs), and with `--features "chainlink phoenix"` | **30/30** in both modes: admin 2, adversarial 11, cu 5, features 2, hardening 5, lifecycle 1, review_p1 3, smoke 1 (29/29) |
| spike harnesses (`spikes/pm-amm/harness`, `spikes/oracles/{decoder,replay}`, `spikes/phoenix/harness`), `cargo test --offline` | **38/38** (9 + 10 + 8 + 11), re-run 2026-11-24 |

Exit-gate evidence: the swap through our program costs 182–192K CU (no wrapper penalty); create + seed 0.73–1.18M; buy 0.35–0.44M (0.80–0.90M with accrual); `prove_touch` 51K + 29.9K per paid claim, 20 per transaction; a real archived Pyth payload re-posted Full through `rec2HHDD` pays rule (a); the 5-checkpoint fixing resolves the pm-AMM market from the MarketAuthority PDA. All in `docs/CU_TABLE.md`.

## 3. Blockers that need the owner

### 3.1 Toolchains (unblocks the P0 exit gate and all of P1 on-chain work)

Installing these was denied to the agents. Run them yourself:

1. **Agave CLI** (provides `solana` and `cargo-build-sbf`). Anza's install page (docs.anza.xyz/cli/install) accepts the channel names `stable`, `beta` or `edge` in place of a version:
   ```bash
   sh -c "$(curl -sSfL https://release.anza.xyz/stable/install)"
   # then paste the PATH line the installer prints (active release dir: ~/.local/share/solana/install/active_release)
   solana --version && cargo-build-sbf --version
   ```
2. **Surfpool**. The repo has moved to `solana-foundation/surfpool`; the README at commit `7832d6e4` gives:
   ```bash
   curl -sL https://run.surfpool.run/ | bash
   surfpool --version
   ```
   Alternative with no host install: Docker is already present, and the same README documents `docker run surfpool/surfpool --version`.
3. **Optional: Rust 1.97.1 or later** (`rustup update stable`). This lets the harnesses use litesvm 0.17/0.18. Everything currently pins litesvm 0.16.0 for Rust 1.96.
4. **Then run, in this order (P1 step 3):** `anchor build` at the repo root, then the SBF stack check, `.so` hashes and CU measurements in `docs/ARCHITECTURE.md` §9.

### 3.2 Accounts, keys and keypairs

Use a team identity for all of these, never a personal one. Keep secrets in `.env` or `keys/`; both are git-ignored.

| Action | Where | Notes |
|---|---|---|
| Hermes API key (free trial, then Starter $500/mo) | app.pyth.com/signup | Starter has "No redistribution rights", so do not mirror raw payloads publicly (`spikes/oracles/NOTES.md` §3). The calibration code reads `PYTH_PRO_TOKEN` (`research/calibration/airbag_calib/venues.py`). |
| Flight builder registration | flight.phoenix.trade (self-serve, docs.phoenix.trade/builder-codes.md) | Fee cap is 10 bps. Request a larger onboarding allowance through the Discord ticket. Use a dedicated onboarding key and fee payer for gasless activation (`spikes/phoenix/NOTES.md` §3.3). |
| Squads v4 multisig | Squads app (docs at docs.squads.so; app.squads.so returned HTTP 429 to our check) | Needed before the mainnet canary, not before devnet. It becomes the program upgrade authority and the Config admin. Suggested: 2-of-3 with hardware keys. The programs have their own config timelock: set it to 72 h, because no floor is enforced yet (O3). Add Squads' time lock for upgrades. |
| Program deploy keypairs | the deployment machine | Generate the keypairs, run `anchor keys sync`, and update `crates/airbag_guard/src/ids.rs`. Never commit the keypairs (`*.keypair.json` and `keys/` are ignored). |

### 3.3 Outreach: what to send first

The send order follows the outreach drafts (private correspondence, not published). Fill in `<NAME>`, `<TEAM_NAME>`, `<REPO_URL>` and `<CONTACT>` with team identities first.

1. **Organizers** (`organizers.md`), Day 0, as is. `launch_date` is still null, and the answer decides what counts as in-window work.
2. **Spark / PREDICT** (`spark-predict.md`), Day 0. Add before sending:
   - our user-signed swaps are inner (CPI) instructions: how are users and volume counted?
   - deposit plus withdraw in one transaction is a fee-free `mint_pair`;
   - the first-deposit accrual bug (InsufficientVault 6015 unless initialize and first deposit share a transaction);
   - the status of PRs #6 and #7.
3. **Ellipsis / Phoenix** (`phoenix-ellipsis.md`), Day 0–1. **Edit first.** Q1 asks for an escrow-sender permission that the spike showed we do not need. Replace it with the spike's open questions (`spikes/phoenix/NOTES.md` §12):
   - is `DEPOSIT_PERMISSION` (1<<12) stable for third-party PDAs?
   - what does bit 1<<9 mean?
   - notice and a timelock for Hawkeye and Phoenix upgrades;
   - reduce-only position authority;
   - mark-price history;
   - the liquidation fee.
4. **Pyth** (`pyth.md`), Day 1. **Edit first.** Q3 ("one transaction?") is answered: yes. Add instead:
   - BTC/USD and ETH/USD sponsorship on Solana (they are not in the free list);
   - historical 1-minute data for calibration;
   - whether `rec5EKMG` will be redeployed with the 3-of-5 quorum;
   - who runs the 5-second Pro-compatible pusher;
   - redistribution rights for an archive.
5. **Chainlink** (`chainlink.md`), Day 1. Add:
   - will verification stay open to any signer (the access list is empty today)?
   - `expiresAt` is not enforced by the verifier;
   - mainnet pricing.

Add one more question, by email to notices@phoenix.trade: does Terms Annex A (Referral Terms) bind Flight builders?

### 3.4 Files to fix by hand (outside the agents' write paths)

- **`research/montecarlo/REPORT.md` is the uncorrected version.**
  - Line 46 says ruin is "0.00% … up to 30% leakage". It actually reaches 0.32% (Starter as written).
  - It also cites §3.6, which should be §2.6a, and says 11 self-tests (now 12).
  - The corrected text is at `<SESSION_SCRATCHPAD>/mc_backup/REPORT.corrected.md`, in the P0 workflow session's scratchpad. The full path is in the workflow's final report; it is kept out of this file because it contains a local user path. Copy it over soon: the scratchpad does not survive a reboot.
  - The report will need another revision after the re-run in §5.2 anyway.
- **`tests/README.md` test counts are stale** (programReview). Current counts: 161 default, 217 all-features; the rungs IDL has 31 errors.

### 3.5 Decisions only the owner can make

1. **Legal memo.** Recommendation: commission it, and make it a hard gate for public mainnet sales.
2. **Capital.** Seed sizes and claim-size caps, after the corrected Monte Carlo run (§5.3).
3. **Repo.** When to make the first commit and push, and when to tag. Agents were told not to commit.

## 4. Technical risks that change the plan

Each row gives the evidence and the recommended edit to PLAN.md. Rows 1–5 matter most.

| # | Risk discovered | Evidence | Recommended PLAN.md edit |
|---|---|---|---|
| 1 | **Shallow pools.** The deployed pm-AMM sizes L₀ so the larger reserve equals the deposit. Pool value per seeded dollar: 1.1% at 1% odds, 2.3% at 2%, 6.2% at 5%, 13% at 10%, 29% at 20%, 60% at 35%, 100% at 50%. A $100 cover costs, over spot: +69.8% at 2% / $1K seed; +44% at 5% / $1K; +5.6% at 5% / $10K; +28.6% at 10% / $1K. | `spikes/pm-amm/INTERFACE.md` §10 (depth and seed-sizing tables), §13.4.5, §13.6.1. Closed form, reproduced here: V/D = φ(u)/(uP + φ(u) − u) for P ≤ ½. | **Capital plan:** size each rung's seed from a target pool value, D = V_target ÷ v(P₀). Cap cover per claim on deep rungs so average price impact stays ≤ 10% at the real depth. Note that LVR exposure is on V only, while the whole seed D sits in the unaudited, single-key pm-AMM vault. |
| 2 | **The Monte Carlo used pool value = seed.** | `research/montecarlo/airbag_mc/sim.py:315` (`V = PR.pool_value(seed, …)`) and line 81 (`lvr_benchmark_usd = Σ seed / 2`). 92% of Starter's simulated weekend cover was sold at D* < 5% (mean D* 1.5% and 3.4%), where a $350 seed is a $6–14 pool. | **Launch gate:** re-run with V₀ = seed × v(P₀) and benchmark = Σ V₀/2 before any capital decision. Do not adopt "halve the seeds" until then (§5). |
| 3 | `initialize_market` and the first `deposit_liquidity` must share a transaction. Otherwise every USDC-in swap fails with 6015 for about as long as the gap. | `INTERFACE.md` §0.2, `harness_results.json` `first_deposit_gap_experiment` (180/180 predicted). Already enforced by instruction introspection in `create_rung` (`docs/ARCHITECTURE.md` §11). | **Architecture → create_rung:** "init + first deposit in one transaction; never re-seed after a full withdrawal". Add a CI test that buys on every new rung. |
| 4 | **Accrual dominates compute.** It costs 321–563K CU per market per clock second. A follow-up deposit with accrual pending is 1.24–1.33M CU, too heavy to wrap in a CPI. | `INTERFACE.md` §10 CU table. | **CU table:** buy_claim pm-AMM part 0.19M (fresh) to 0.75M (pending accrual), plus our logic (unmeasured). Put a permissionless `accrue` in front of user transactions in the same bundle. Drop follow-up deposits through our program. |
| 5 | **Fee-free `mint_pair` exists** (deposit + withdraw all new shares in one transaction). | `harness_results.json` `synthetic_mint_pair`. | **Replace the design note "there is no mint_pair".** Use it for re-anchoring inventory, from a dedicated LP identity, bundled after `accrue`. State that outside flow can avoid the 2% fee. Report fee-paying pm-AMM volume separately for the bounty. |
| 6 | Pyth Core `rec5EKMG` `post_update_atomic` records Partial{3}. A Full post fits in one transaction through `rec2HHDD` (99K CU) or the encoded VAA (118K CU). | `spikes/oracles/NOTES.md` §0.2–0.3, §5e. | **Trigger (a):** accept both receivers' accounts, keep Full only, and post through `rec2HHDD` atomic or the encoded VAA. Never post through `rec5EKMG` atomic. CU row: "Pyth Full post: 1 transaction, 99K CU". |
| 7 | BTC/USD and ETH/USD are not free sponsored feeds on Solana; only SOL/USD is. | `NOTES.md` §0.4; `fixtures/push_cadence.json`. | **Capital plan → sunk:** Hermes is required, not optional. **Keeper fallback chain:** Hermes stream → scrape others' Pyth posts from the ledger (re-postable as Full) → direct push-account reads → Chainlink. Alarm if no Full print lands for 15 s. |
| 8 | Pyth Core ticks at 1 Hz, and publish-to-on-chain latency is 2–4 s. | `NOTES.md` §0.7, `fixtures/chain_archive_scan.json`. | **Sales conditions:** buy freshness 5 s, not 2 s. **Rung settlement:** use the earliest valid Full print with t_k ≤ publish_time ≤ t_k + 10 s, replaceable by an earlier valid print within a 10-minute challenge window. Equivocation means two valid prints with the same publish_time and different content. |
| 9 | The size threshold for proof rules (b)/(c) never fires: $1,000 against per-claim caps of $100–500. | `THREAT_MODEL.md` T4; docs agent. | **Trigger:** apply the threshold to the total paid per proof, or per rung and window, not per claim. |
| 10 | The Chainlink verifier does not enforce `expiresAt`, and its access list is empty. | `spikes/oracles/replay/tests/chainlink.rs`; `NOTES.md` §0.8. | **Trigger (c):** our program enforces observation-time windows itself. Pass our PDA as `user`. Chainlink pricing is "subscription, price TBD". |
| 11 | **Native Catch needs no Ellipsis grant.** A user-granted `DEPOSIT_PERMISSION` (1<<12) lets our PDA deposit into the user's own cross or isolated account but never withdraw. Phoenix's Flame program uses this on mainnet. | `spikes/phoenix/NOTES.md` §0.2, §8.2 (verified on mainnet bytecode). | **P2:** native Catch through `DEPOSIT_PERMISSION` (Ember wrap + `deposit_funds`, about +25K CU per payout) behind a flag. Catch v1 stays must-ship. **Remove "vault PDA Phoenix activation (co-sign)"** from the blockers. Keep escrow as a partner option only. |
| 12 | Phoenix and Hawkeye redeploy about every 9 days. Their multisigs have time lock 0, and Hawkeye's is 1-of-9. Most liquidations hit isolated subaccounts. | `spikes/phoenix/onchain-programs.json`; `NOTES.md` §0.5, §0.7. | **Safety:** pin Hawkeye's ProgramData slot (now 466,314,629) and drop attached cover to wallet mode when it changes. Leave Phoenix Eternal and Flight out of the 24 h re-allowlist guard. **Attached cover:** read `view_liquidation_price` + `view_margin_for_asset` (about 40K CU), and bind the trader account and subaccount index. |
| 13 | **Self-sandwich (F7).** Fee-free YES→NO, then `buy_claim`, then NO→YES inside the z-band cuts the reserve's loading by 10–42%. | `crates/airbag_math/REVIEW.md` F7; `tests/review2.rs` R11/R12. The fix exists in the crate but is not used by `airbag_guard::pricing::buy_cost` (`pricing.rs:245`). | **Price:** π = X·[2·max(p̄, D*)·m·(1+λ) + 2p̄·f + e] + g, with f = 1/49 and p̄ = ⌈swap_in / 2X⌉. Call `claim_premium_floored` with the gate's I80F48 D*. |
| 14 | **Volatility-sampler bias (P6/O1).** Choosing which print to crank drives σ̂ to about 0.72σ, which moves a 10% D* to 3.6%. | `REVIEW.md` P6; `tests/review2.rs` R13; `docs/REVIEW-programs.md` O1. | **Vault → EWMA sampler:** sample on a fixed grid using the print that crosses each grid point (the crossing rule). Until then, the keeper cranks every 60 s and alerts on samples it did not post. |
| 15 | Pyth's Wormhole receivers can forge Full prints for an unchanged receiver, and Pyth governance can change `config.wormhole` and `minimum_signatures` without a redeploy. | `docs/REVIEW-programs.md` R1 (fixed: both pins checked); docs agent (`programs/pyth-solana-receiver/src/lib.rs` @ `de5612d4`). | **Safety → Pins:** pin both the receiver and its Wormhole receiver on every print path. Also watch the receivers' Config accounts and the guardian-set index. |
| 16 | Re-pins go through the 72 h config timelock, not PLAN's 24 h. `timelock_s` can be set to 0. | `docs/REVIEW-programs.md` O2, O3. | **Safety:** add a separate pin-only re-allowlist queue with a 24 h delay, and a compile-time timelock floor (72 h) on mainnet builds. |
| 17 | **Weekend pricing.** The calibration's generic weekend tables underprice to-Monday windows 1.5–1.8×. GBM with a constant σ is the source of the red team's "2–2.7× underpricing"; with an EWMA σ, GBM is within 0.8–1.3× inside the gate. | `research/montecarlo/out/checks.json` `weekend_pricing`; `research/calibration/REPORT.md` §0. | **Price:** anchor D* = D(σ̂·s(k, class, horizon)) with a loading m(k, class, horizon), pooled across assets. Use to-Monday tables for weekend and weekly cover, and an event σ multiplier of about 1.7 for FOMC/CPI. Add a 1 h adverse-selection breaker (absolute 1 h return > 2σ̂ → pause sales 60 min). Refuse claims rather than borrow a neighbouring horizon's table. |
| 18 | **Demand fit.** The k ≤ 2.33 gate serves mostly 6–10x positions. Starter sells about 115–150 claims, not 500–1,000. | `research/montecarlo/out/results.json` `tiers.starter.main.caps.volume`. | **Spec → Who it serves:** say "6–10x holders" and let the Hit Board carry volume. Set the bounty traction target to match. |
| 19 | A pm-AMM behaviour that matters for deep pools has been reported privately to the pm-AMM maintainers. Details are withheld until they have responded. Airbag caps each rung's seed at $5K as a mitigation. | `crates/airbag_math/REVIEW.md` P1. | **Capital plan:** cap the per-rung seed at $5K. Retry buys that hit 6015 in the next second. Set the minimum cover to ≥ 1 USDC. |
| 20 | Bounty attribution: our users' swaps are inner instructions, and the pm-AMM emits no swap or resolve events. | `INTERFACE.md` §13.6.5, §13.6.9. | **Indexer:** walk inner instructions and decode Market diffs. Ask Spark (§3.3). |
| 21 | Compliance: India's 2025 Online Gaming Act conflicts with the Superteam India channel. Phoenix Terms Annex A may bind builders. | `docs/compliance/geofence-policy.md`, `legal-memo-brief.md`. | **Safety → Geofence:** hold the India channel. Make the legal memo a hard gate for public mainnet sales. Treat Annex A marketing rules as binding on the X bot and captains. |
| 22 | Unclosed accounts: about 0.0132 SOL per rung of our own accounts, plus 0.039 SOL of pm-AMM rent. Sell-back stops when the pm-AMM slot guard trips. | `docs/REVIEW-programs.md` O7; docs agent. | **Sunk costs:** add the 0.0132 SOL per rung until close instructions exist. **Disclosure:** state that sell-back pauses during a pm-AMM upgrade. |

## 5. Monte Carlo launch gate

### 5.1 Verdict as computed

The gate: ruin < 1% at caps, leakage at 15% of the V₀/2 benchmark, and expected vault P&L ≥ 0. Source: `research/montecarlo/out/results.json` → `verdict`, 10,000 out-of-sample paths per tier and demand level.

| Tier | Plan as written | With half the pool seeds |
|---|---|---|
| Starter ($3K reserve, $3K seeds) | **FAIL**. Break-even λ 0.40 at caps, 0.47 realistic, 0.51 in the worst data half. | **PASS** from λ 0.15; 0.20 in both data halves. |
| Lean ($8K, $7K) | **PASS** only at λ 0.30, and it loses in the 2024–25 half. | **PASS** from λ 0.10; 0.15 in both halves. |
| Target ($25K, $26K) | **FAIL**. Break-even λ 0.30 / 0.50 / 0.52. | **PASS** at λ 0.30. |

- **Ruin:** 0.00% in every tier at 15% leakage. At 30% it reaches 0.32% (Starter as written); at 50%, 1.6–2.7% (Starter).
- **Leakage decides the verdict.** At 0% leakage every tier passes at λ 0. At 30% every tier fails at every λ tested.
- **Starter in dollars** (half seeds, λ 0.30, 15% leakage):
  - expected vault result +$200 at caps, +$133 realistic;
  - 1-in-100 month −$1,594;
  - sunk costs about $1,550, so the all-in result is about −$1,315;
  - the worst historical weekend (30 Jan 2026) with a full book takes 93% of the reserve.

### 5.2 Why the seed conclusion cannot be used yet

The simulator sets each pool's initial value V₀ equal to its seed in dollars, and the leakage benchmark to Σ seed / 2 (`sim.py:81`, `sim.py:315`). The deployed program gives V₀ = seed × v(P₀), with v from row 1 of §4: 1.7% at the 1.5% mean D* of Starter's weekend sales, and 4.1% at 3.4%.

Correcting this pulls in two opposite directions:
- **Leakage cost shrinks.** It is charged on V₀, so the leakage cost falls by a factor of v(P₀). The verdict's deciding cost gets much smaller.
- **Price impact grows,** by 1/v(P₀):
  - Starter's weekend fills would mostly breach the 10% impact limit or the $10 minimum fill;
  - the "5 × pool value" rung cap would bind;
  - the deep weekend cover that was 92% of simulated weekend sales would largely become unsellable at Starter seeds.

The net effect on the verdict is unknown until the model is re-run. The direction of the seed advice is likely reversed: depth needs **larger** seeds per rung (risk 1), not half seeds. Larger seeds also put more capital inside the single-key pm-AMM.

### 5.3 Recommendation

1. **Tier: Starter.** Reserve $3K and the reserve caps as planned. Move up a tier only after the corrected gate passes, measured leakage is ≤ 15% of the corrected benchmark, and one live weekend lands inside calibration with vault P&L ≥ 0.
2. **λ = 0.30, published.**
   - The Monte Carlo needs 0.30 for Target; Starter needs 0.15–0.20 with half seeds.
   - The calibration recommends 0.25 (0.20–0.30) on point tables.
   - An m that is 20% too low adds 0.25–0.35 to every break-even λ.
   - Do not combine upper-CI m tables with λ ≥ 0.25.
3. **Seeds: decide after the re-run.** Re-run `research/montecarlo` with V₀ = seed × v(P₀). Make seed per rung and the claim-size cap per rung joint decision variables, and include a "fewer, deeper-seeded rungs" variant. Until then:
   - fund no pool seeds on mainnet beyond the $50 canary in PLAN "Verification";
   - prefer Hit Board rungs at D* 10–35%, where v = 13–60%;
   - limit deep weekend cover to small claims.

## 6. P1: ordered next steps

1. **Owner unblockers (Day 0):**
   - toolchains (§3.1);
   - organizer and Spark outreach;
   - Hermes trial key, Flight builder registration, Squads;
   - save the corrected Monte Carlo report.
2. **Close the correctness items found in P0** (host only; no toolchain needed):
   - F7: `airbag_guard::pricing::buy_cost` calls `claim_premium_floored`, and `buy_claim` passes the gate's I80F48 D*;
   - I6: clamp the anchor to [1e-4, 1 − 1e-4] before Φ⁻¹;
   - P6/O1: a grid-based, crossing-rule volatility sampler, and the same for the 4σ breaker's earlier print (O10);
   - O2: a 24 h pin-only queue;
   - O3: a compile-time timelock floor;
   - O8: midpoint median for an even count;
   - update `tests/README.md`.

   Gate: `cargo test --workspace` and `--all-features` stay green.
3. **Re-run the Monte Carlo with the corrected pool value** (§5.3), then update PLAN's capital plan. This is a hard gate before any pool-seed capital goes on mainnet.
4. **SBF build (DONE, `docs/SBF_BUILD.md`):**
   - `anchor build` for all three programs, plus `airbag_math` for SBF;
   - the stack check on `buy_claim` and `prove_touch` (31 accounts each) and `create_rung` (19);
   - record `.so` sizes and hashes; produce verified builds.
5. **LiteSVM CPI suites on the dumped mainnet ELFs (DONE: 30/30, `tests/README.md` §4)** (litesvm 0.16.0 on Rust 1.96):
   - create_rung + seed_rung in one transaction, then a buy on the new rung;
   - user-signed `buy_claim`, with and without pending accrual;
   - `prove_touch` with archived prints re-posted as Full through `rec2HHDD`;
   - sell_back, expire, the 5-checkpoint fixing, settle, final_lock, collect;
   - CU for every instruction, which closes the P0 wrapper-CPI gate.

   `programs/airbag_claims/tests/lifecycle.rs` is the balance oracle.
6. **Adversarial VM cases and fuzzing** (`docs/ARCHITECTURE.md` §9.6, §9.11):
   - a squatted market id;
   - pre-created ATAs;
   - a wrong reserve account;
   - a durable-nonce admin transaction;
   - a ProgramData slot mismatch;
   - R1–R3 and R6 (`docs/REVIEW-programs.md`);
   - the self-sandwich and selective-crank cases (R11, R13).
7. **Surfpool fork end to end:** PLAN "Verification" steps 1–6, reconciled to the base unit.
8. **Clients:** Codama bindings from `idls/pm_amm.json` and our generated IDLs into `clients/ts` (Kit 8.x). Add the new accounts from programReview: the four ProgramData accounts on `apply_config`, and the `wormhole_program_data*` accounts.
9. **Keepers:**
   - `keepers/archivist-prover`: Hermes stream with the ledger-scrape fallback, Full posts through `rec2HHDD`, proofs, checkpoints;
   - `keepers/rung-factory`: create + seed in one transaction, `accrue` bundling, re-anchoring through the synthetic mint, the volatility sampler every 60 s, final lock and collect.

   Quote with `airbag_math::claim_quote_floored` at the cluster clock.
10. **Indexer:** inner-instruction decoding of pm-AMM swaps, our events, Pyth posts, Flight fills; Postgres plus an API.
11. **App:**
    - the Hit Board;
    - the Verify page (`spikes/oracles/decoder/src/wire.rs` compiled to WebAssembly);
    - Privy + Kora;
    - the geofence from `docs/compliance/geofence-policy.md`;
    - the dashboard.
12. **CI:**
    - workspace tests in both feature modes, clippy;
    - pm-AMM ProgramData slot 457,158,853 and ELF sha256 `cd12a8a7…a457`;
    - Pyth, Wormhole and Hawkeye pins;
    - CU assertions;
    - nightly Phoenix harness.
13. **Release path:** devnet (the pm-AMM bytecode is the same there), then a team-only mainnet canary with $50 seeds, then a Starter launch. The launch is gated on the corrected Monte Carlo, the legal memo and the organizers' answers.

**P1 exit (unchanged):** a stranger's wallet proves a payout, a rung settles permissionlessly, and a DAO fee receipt is visible on-chain.

## 7. Where things are

| Area | Paths |
|---|---|
| pm-AMM spike | `spikes/pm-amm/{INTERFACE.md, pm_amm.so, golden.json, harness_results.json, harness/, provenance/, tools/}`, `idls/pm_amm.json` |
| Oracle spike | `spikes/oracles/{NOTES.md, decoder/, replay/, fixtures/, tools/}` |
| Phoenix spike | `spikes/phoenix/{NOTES.md, harness/, market-snapshot.json, onchain-programs.json, scripts/}` |
| Calibration | `research/calibration/{REPORT.md, run.py, airbag_calib/, out/}` |
| Monte Carlo | `research/montecarlo/{REPORT.md (needs replacing), run.py, airbag_mc/, out/results.json, out/tables.md, out/checks.json}` |
| Math crate | `crates/airbag_math/{README.md, REVIEW.md, src/, tests/}` |
| Programs | `programs/airbag_{rungs,vault,claims}/`, `crates/airbag_guard/`, `crates/pm_amm_cpi/`, `docs/ARCHITECTURE.md`, `docs/REVIEW-programs.md` |
| Outreach and compliance | outreach drafts (private correspondence, not published), `docs/compliance/` |
| Judge-facing | `JUDGES.md`, `THREAT_MODEL.md`, `README.md`, `BUILD_LOG.md` |
| Not started | `app/`, `cli/`, `clients/`, `indexer/`, `keepers/` (empty) |
