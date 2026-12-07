# Eject and a Phoenix-mark trigger: not built

Status 2026-12-07 (UTC). This note covers the two Phoenix items after attached cover, Open + Airbag and native Catch: **Eject** (on a touch, a reduce-only order on the owner's position, placed by our program under a delegated permission) and a **Phoenix-mark trigger** (paying on Phoenix's mark instead of a signed Pyth print). Neither is in the code. The reasons are below, with the measurements behind them.

**Evidence.** `spikes/phoenix/harness/tests/eject_permission.rs`, run on the dumped mainnet Phoenix ELF (deploy slot 471,017,960) and Hawkeye ELF (466,314,629) inside Phoenix's own LiteSVM localnet fixture (`phoenix-rise-litesvm-test` 0.10.2). Results: `spikes/phoenix/harness/results/eject_permission.json` and `mark_authority.json`. Only fixture test keys sign. Nothing was sent to any cluster.

## 1. Eject

**What it needs.** A program PDA that can place an order on the owner's trader account when a touch is proven, without the owner signing then. Phoenix offers this through a user-granted permission with bit 1 << 13 (`POSITION_AUTHORITY_PERMISSION` in the Rise TS SDK, used by TWAP) and `place_market_order_delegated` (rise `rust/ix/src/market_order.rs`).

**Measured.** The owner (`taker0`) holds a 0.01 BTC long (100 base lots) on its cross account and grants a fresh delegate, standing in for an Airbag PDA, one permission. The delegate then sends:

| grant | reduce-only sell of 50 lots | risk-increasing buy of 50 lots | sell of 300 lots, not reduce-only | `withdraw_funds` of 1 USDC |
|---|---|---|---|---|
| 1 << 13 | **ok**, 100 → 50 (46,035 CU) | **ok**, 50 → 100 | **ok**, the long becomes a 200-lot short | refused (`IncorrectAuthority`) |
| 1 << 13, `allowed_signer_actions` = 1 | ok, 100 → 50 | refused (no uses left) | refused | refused |
| 1 << 12 (deposit, the Catch grant) | refused | refused | refused | refused |

**Why it is not built.** The grant that makes Eject possible is a trading grant, not a reduce-only one: Phoenix lets the 1 << 13 delegate increase, flip and enlarge the position. "Reduce-only" would be enforced by our program's code alone. Our programs are upgradeable (one deployer key on devnet, no audit). An upgraded or buggy program holding outstanding grants could trade every granting user's account, and value can leave an account through trades even without a withdraw, for example by selling into a resting order an attacker placed far from the market. The use cap limits how many orders the delegate may send, not which orders. Catch avoids this by design: the 1 << 12 grant can only add money to the owner's own account (tested in NOTES.md §8.2 and by `tests/litesvm/tests/phoenix_fixture.rs`). Eject would need trading rights, so we did not build it.

**What would make it safe.**
- A Phoenix permission limited to reduce-only orders (asked in NOTES.md §12 Q6). Eject would then be a CPI of `place_market_order_delegated` with `OrderFlags::ReduceOnly`, the side opposite the position and a size of at most the position read from `view_margin_for_asset`: about 46K CU per order as measured above, inside `prove_touch`'s budget.
- Or a client-side Eject, like Catch v1: on a touch the app asks the owner (or their session key, if it is the Phoenix authority) to sign the reduce-only order. No grant is needed.

## 2. Phoenix-mark trigger

**What it needs.** Paying when Phoenix's mark, the price its liquidations use, reaches the barrier, read through Hawkeye.

**Measured.** In the fixture, one `UpdateOraclePricesWithOrdering` sent by the price-oracle key moved the mark that Hawkeye's `view_margin_for_asset` reports for a BTC long from **100,000 to 50,000**, with the book unchanged at 99,500 / 100,500. That key holds an oracle permission that the exchange's authority granted in the fixture's setup. 100,000 slots later, with no further update, the view still returned 50,000. Phoenix's order path refuses a mark that old (`OracleMarkPriceUnavailable ... stale`, seen when the exported exchange traded at a later slot without a refresh: `export_localnet.rs`), but the view does not check its age.

**Why it is not built.**
1. **Who could trigger it.** A mark trigger pays whenever Hawkeye reports the mark through the barrier. The oracle update carries the exchange perp price and the spot price. Mainnet's mark is documented as the median of the adjusted oracle price, the book price and an exchange price (NOTES.md §6), so the update sets two of its three inputs. Whoever holds or compromises Phoenix's price-oracle key could then trigger every payout on a mark rung and empty the reserve. Today every payout needs a Full-verified Pyth print (3 of 5 Pyth Pro router signatures, checked by a pinned Pyth receiver), and anyone can re-check it later (`airbag verify`).
2. **No proof after the fact.** No historical mark is stored on chain. A mark touch can be shown only while it lasts, by whoever submits it in time. It cannot be re-checked from chain data, and a missed submission means a missed payout.
3. **Staleness.** The view returns a mark without enforcing its age (above), so our program would have to read the mark's update slot from the perp asset map itself: an on-chain parser of an account of about 1.6 MB on mainnet (NOTES.md §9.6).
4. **Pricing.** The tables are calibrated on Pyth touch rates (docs/TABLES.md). A mark trigger would need its own calibration of the mark against Pyth, which we do not have.

**What would make it viable.** A signed, timestamped Phoenix mark that a program can verify like a Pyth print, for example one published through Pyth or Wormhole. Until then claims stay on Pyth touches, and the Liquidation Radar shows the mark and the mark-to-Pyth basis off-chain (NOTES.md §9.1).
