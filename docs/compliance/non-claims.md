# Non-claims

> **DRAFT. REQUIRES LEGAL REVIEW** (wording and regulatory characterization). Version 0.1, 2026-11-19.

This page lists what Airbag does **not** claim. If a page, video, post or code comment contradicts it, this page wins and the other is a bug. Please report it as an issue at [github.com/<owner>/airbag](https://github.com/<owner>/airbag/issues). Every correction is logged in `BUILD_LOG.md`.

## The one thing we do claim

> **Permissionless, signature-verified touch proofs on Solana, paid to the claim owner and deliverable into an order-book perp account (Phoenix), with every claim collateralized by PREDICT pm-AMM digitals.**

What this means in practice:
- **v1 delivery** goes to the owner's wallet. An optional deposit into the user's *own* Phoenix account follows as a separate transaction the user authorizes.
- **Atomic delivery into Phoenix margin**, through Phoenix escrow, is a stretch goal. It depends on a permission from Ellipsis that we do not have yet.

You can verify the claim through the steps in [`JUDGES.md`](../../JUDGES.md).

## Words we never use, and what we say instead

| We never say | We say | Why |
|---|---|---|
| insurance, insured, "cover your losses" | **touch claim** | It pays on an oracle event, not on a loss. Calling it insurance would misstate the product and could create regulatory problems. |
| protect, protection, safe, guarantee, risk-free | "pays a fixed amount if a verified print touches your level" | Nothing about the outcome is guaranteed, and the premium can be lost. |
| same slot, instant, real-time payout | **seconds** (we publish a measured latency histogram) | A prover must notice the print and submit it, and posting verified oracle data can take more than one transaction. |
| liquidation odds | **Pyth-touch odds** | Phoenix liquidates on its own mark price, which differs from Pyth prints (basis). |
| trustless (unqualified) | "no resolver key; outcomes come from verified oracle signatures" | We still trust the Pyth and Chainlink signers, the pm-AMM upgrade key, Phoenix's operators, Solana, and our own timelocked upgrade path. |
| no oracle | (never) | Airbag is oracle-based. |
| non-custodial (unqualified) | "we never take custody of users' Phoenix margin or wallet funds" | Our programs **do** hold the reserve (team capital) and each claim's escrowed pm-AMM tokens until payout, expiry or sell-back. |
| hedged vault | "fully reserved, unhedged" | The red team's Monte Carlo showed that hedging the touch book on Phoenix cost more than the premium. We don't hedge. |
| audited | (only after an audit, naming the auditor, the scope and the commit) | Nothing is audited today. The pm-AMM is unaudited. |
| first, only, novel (unqualified) | "the combination above" | See the prior art below. |

## Prior art we acknowledge

| Prior art | What it shows | Source (retrieved 2026-11-19 UTC) |
|---|---|---|
| **Kalshi, "Bitcoin monthly one touch"** (series `KXBTCMAXMON`, settled on CF Benchmarks) | Touch markets are mainstream and regulated in the US. | https://api.elections.kalshi.com/trade-api/v2/series/KXBTCMAXMON; contract terms https://assets.kalshi.com/regulatory/product-certifications/CRYPTOMINMAX.pdf |
| **Polymarket "what price will BTC hit" ladders** (the 2026 BTC ladder had about $90.9M of volume) | Proven demand for the format. These settle off-chain, hours later. | Polymarket gamma API, as recorded in our research brief on 2026-11-19 (not re-checked today) |
| **Synthetix "Wick Insurance"** (blog post, 2025-12-05) | Dynamically priced wick cover for perps. It **freezes** the account during a protection window instead of paying cash, and is labeled "experimental… Season 2 of our trading competition". | https://blog.synthetix.io/wick-insurance/ |
| **Other-chain hackathon repos** | Liquidation cover is a recurring idea: [pandeyVasu/wick-refund](https://github.com/pandeyVasu/wick-refund) (Somnia, created 2026-11-15); [hong-kao/safekeeper](https://github.com/hong-kao/safekeeper) (Hyperliquid, "Runner Up in the DeFi track at DeFy 2026"); [raj-1106/NoTell](https://github.com/raj-1106/NoTell) (parametric liquidation insurance, Monad testnet, created 2026-10-02). | GitHub API |
| **Jupiter Forecast** (Solana mainnet) | Verifying Chainlink Data Streams and Pyth Pro reports **inside a program** is already done on Solana. Forecast lets only one allowlisted key resolve. Our difference is that anyone can resolve. | Research brief §2 and fills (RPC and binary inspection, 2026-11-19) |
| **grad_resolver** (devnet `73G7X9…`) | A PDA acting as pm-AMM market authority with a permissionless resolve crank already exists. | Research fills (devnet RPC, 2026-11-19) |
| **Phoenix escrow requests** (`CreateEscrowRequest` Cash/LockedDeposit, `AcceptEscrowRequest`) | Phoenix could ship a native version of payout-into-margin itself. | Ellipsis-Labs/rise-public `ts/src/generated/programMetadata.ts` @ `f67e8b4` |
| **Other entries in this hackathon** | Several "protected perps" submissions are likely. Submissions stay private until judging. | Red-team report |

## What we do not claim about the product

1. **A claim does not prevent liquidation.** A Catch deposit can arrive after the liquidation or be too small to matter. Phoenix liquidates partially, on a median mark.
2. **It is not for the traders who get liquidated most.** At 25–40x leverage, fair cover near the liquidation line costs roughly 6–15% of the cover *per hour* (red-team data). We target 3–10x holders over weekends and events, plus level-callers on the Hit Board.
3. **Prices are not "fair value".** On two years of data, flat-volatility GBM underprices 24–52 h tails by 2–2.7x. We apply an empirical path multiplier and a published margin, sell only windows where calibration holds, and publish the calibration error.
4. **Demand is not proven.** Whether people will pay for fairly priced cover is unknown. We measure it and publish what we find.
5. **Team capital is not safe.** The reserve fully backs open claims, but a crash weekend with cover maxed out can pay out most of the reserve. pm-AMM LPs earn no fees, and plain seeding loses about half the seed in expectation unless our vault re-anchors first.
6. **Traction numbers are not blended.**
   - Outside, team and promo-funded wallets are reported separately.
   - The vault's re-anchors count as team volume.
   - Prover bounties are reported on their own.
   - Pre-launch work is marked in `BUILD_LOG.md`.
7. **Claim pricing is not two-sided price discovery.** Perp orders, matching and liquidations stay on Phoenix's on-chain order book. Claim prices come from fully collateralized pm-AMM pools, which are pool-based, times a published multiplier.
8. **Proof rule (b) does not add independence.** Two Pyth prints come from the same signer set. Only Chainlink rule (c) adds independent signers.
9. **Payouts can still be stopped by something.** No key can redirect or block a payout, but payouts can still be stopped by:
   - a Solana outage;
   - the absence of any qualifying print;
   - nobody proving before the deadline;
   - a bug or a timelocked upgrade in our own programs.
10. **The geofence is not airtight.** The programs are permissionless (see [geofence-policy.md §5](geofence-policy.md)).
11. **We are not building "game-day mode".** Kyle Samani's Request for Startups idea is an analogy at most.
12. **Dependencies are not decentralized.**
    - The pm-AMM has a single upgrade key.
    - Pyth's signer set and receiver configuration are set by Pyth governance.
    - Chainlink's DON runs the Data Streams signers.
    - Phoenix's operators can freeze accounts and upgrade Eternal and Hawkeye.
