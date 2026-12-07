# Airbag Terms of Use

> **DRAFT. NOT LEGAL ADVICE. REQUIRES REVIEW BY QUALIFIED COUNSEL BEFORE PUBLICATION.**
> Version 0.1, 2026-11-19. Everything in `<ANGLE_BRACKETS>` is a placeholder. Every `[COUNSEL: …]` note is an open point for the lawyer; see [legal-memo-brief.md](legal-memo-brief.md).
> The numeric parameters below (windows, caps, thresholds) follow PLAN.md and may change before launch. The binding values are the ones in the on-chain program configuration when you buy, which is published and changes only after a timelock.

**Effective date:** `<EFFECTIVE_DATE>`. **Operator:** `<OPERATOR_ENTITY>`, `<JURISDICTION_OF_INCORPORATION>` ("we", "us"). [COUNSEL: entity, jurisdiction, and whether connecting a wallet can count as acceptance.]

## 1. Summary in plain words

- Airbag sells **touch claims**. A touch claim pays a fixed amount if a verified oracle price print reaches a chosen level within a time window.
- **A touch claim is not insurance, protection or a guarantee.** It pays on an oracle event, whether or not you suffer a loss, and it may not pay when you do.
- **The most you can lose is the premium you paid,** plus network fees.
- The software is new, it depends on other protocols, and parts of it are unaudited. You can lose your premium through bugs or outages as well as through ordinary expiry.
- The service is **not available** to US, Canadian, UK, EEA, Australian or South Korean persons, to sanctioned persons, or to anyone under 18 (see §2).

## 2. Eligibility

2.1 You must be at least **18 years old** and legally able to accept these Terms.

2.2 You may not use the Services if you are a **Restricted Person**. A Restricted Person is anyone who:
- is located in, resident in, incorporated in, or a citizen of a jurisdiction listed in our [Geofence Policy](geofence-policy.md); or
- is on a sanctions list; or
- acts for, or for the benefit of, any of the above.

2.3 You may not use a VPN, proxy, Tor or any other tool to hide your location or identity. You may not give false statements about your location, residence, citizenship or age.

2.4 Before your first transaction, and again when these Terms change, we will ask you to **sign an attestation** with your wallet. We may refuse, block or stop serving any wallet, location or person, at any time, in our interface.

## 3. What a touch claim is

3.1 **Definition.** A touch claim ("Claim") is a record kept by the Airbag on-chain programs. It is defined by:
- an asset (for example SOL/USD);
- a direction (down or up);
- a **barrier** B;
- a **window** that starts 30 seconds after purchase (t0 + 30 s) and ends at T;
- a **cover amount** X.

3.2 **When it pays.** A Claim pays X **once** if a **Qualifying Print** is proven on-chain before the **Proof Deadline**. A Qualifying Print is any one of:
- (a) one fully verified Pyth price update, from an allowlisted Pyth receiver program, for the Claim's feed, with a publish time inside the window, a price at or through B, and a confidence interval of at most 0.25% of the price;
- (b) two fully verified Pyth price updates for the Claim's feed, inside the window and at or through B, each with a confidence interval of at most 2% of the price, at least 1 second apart and within 10 seconds of each other;
- (c) a Chainlink Data Streams report for the Claim's feed, verified on-chain, inside the window and at or through B.

Claims above the size threshold shown at purchase require (b) or (c). The Proof Deadline is T + 1 hour, extended by the length of any pause.

3.3 **Who can trigger it.** Anyone can submit the proof, and payment always goes to the Claim's owner. Proofs are usually submitted by keepers, including ours. **We do not promise that anyone will submit a proof in time.** You can submit one yourself with our open-source tools.

3.4 **Backing.** Each Claim is backed in two ways:
- At purchase, the program escrows prediction-market tokens equal to twice the cover amount (2X) in the matching PREDICT pm-AMM market.
- The vault keeps a USDC reserve at least equal to the total cover of all open Claims.

The reserve is funded by our capital and by premium loadings. Payouts come from the reserve.

3.5 **Wording.** In the app, "market odds" and "historical odds" are estimates of how often a Pyth print touches the barrier. They are **not** the probability that your perp position is liquidated.

## 4. What a touch claim is not

4.1 **Not insurance.** It pays on an oracle event, not on your loss. We do not assess losses and we do not indemnify you. You do not need to hold any position to buy one. A Claim attached to a Phoenix position is capped at that position's verified size, but its payout still does not depend on any loss. [COUNSEL: insurance characterization, especially for attached cover; see memo §C.]

4.2 **Not protection or a guarantee against liquidation.** Phoenix liquidates positions using its own mark price, which differs from Pyth and Chainlink prints. A Claim may pay when your position was not liquidated. It may not pay when your position was liquidated. A payout may also arrive after a liquidation.

4.3 **Not a deposit, savings or yield product. Not investment, legal or tax advice.** [COUNSEL: securities and derivatives characterization in each permitted jurisdiction; see memo §A.]

## 5. Buying a Claim

5.1 Before you sign, the app shows the premium, the cover, the barrier, the window, the fees, and the estimated time a payout could take.

5.2 The premium includes:
- the pm-AMM market price for the escrowed tokens;
- the pm-AMM fee: 2% on the USDC side of the trade, of which 1% goes to the PREDICT DAO treasury and 1% goes to the market creator, which is the Airbag market authority;
- a published path multiplier and underwriting margin;
- any published event add-on;
- an estimate of proof gas.

Prices can change between your quote and your signature. Your transaction includes a slippage limit you can see.

5.3 **Your wallet signs the pm-AMM purchase.** Our program cannot buy on your behalf without your signature.

5.4 **Sales can be refused or paused.** We may refuse or pause sales of new Claims, for example:
- outside allowed windows or prices;
- near scheduled events or the market close;
- when caps or reserve limits are reached;
- when the oracle is stale or noisy;
- when a circuit breaker trips;
- when a dependency changes (see §9).

Pauses never stop payouts, expiries or settlement.

5.5 **Caps.** Per-Claim, per-market and per-asset caps apply. They are shown in the app.

## 6. Payouts and optional delivery to Phoenix

6.1 When a valid proof lands, the program pays X in USDC to the **Claim owner's wallet**.

6.2 **Optional "Catch" delivery.** If you turn it on, a separate transaction **you authorize** (for example through a session key with limited permissions) deposits the payout into **your own** Phoenix account.
- We never take custody of your Phoenix account or margin.
- Phoenix's own terms, fees, queues and outages apply.
- The deposit can fail or arrive too late to change a liquidation. If it fails, the funds stay in your wallet.

## 7. Expiry and selling back

7.1 If no valid proof lands before the Proof Deadline, the Claim **expires worthless** and you lose the premium.

7.2 You may sell a Claim back before it expires, if this is available. You receive the market proceeds of its escrowed tokens, less fees. **The loading part of the premium is not refunded.** Selling back uses the pm-AMM, so it may be unavailable while our pm-AMM safety guard is active (§9) or near the market close.

7.3 Each Claim ends exactly once: paid, expired, or sold back.

## 8. Your maximum loss

Your maximum loss on a Claim is the **premium**, plus network fees and the fees of any optional services you use. You will never owe us more, and there are no margin calls. This does not limit losses you may suffer on other products, such as your Phoenix positions.

## 9. Risks you accept

These risks are summarized in the [Risk Disclosure](risk-disclosure.md). You confirm that you understand them.

9.1 **Oracle risk.** Pyth and Chainlink prints can be wrong, late, noisy or unavailable.
- Pyth price updates are signed by a small set of signers that Pyth operates. A compromise of those signers, or a change Pyth's governance makes, could produce false prints or stop prints.
- During fast moves, confidence intervals can widen. A wide interval can stop a print from qualifying.

9.2 **Basis risk.** A Claim tracks oracle prints, not your venue's mark price, the order book, or any centralized exchange.

9.3 **Timing.** Payouts take **seconds or longer, not the same block.** Someone has to submit the proof, and posting verified oracle data can take more than one transaction.

9.4 **Smart-contract risk.**
- Airbag's programs are new and **unaudited**, and so is the PREDICT pm-AMM they build on.
- The PREDICT pm-AMM is **unaudited**, and **a single key can upgrade it** (on 2026-11-19 the key was `2TBg1fasPKnBczbtJpvD6LmEUxNnCoigTDQHB3VnUpv7`).
- Phoenix, Hawkeye, the Pyth receiver programs and the Chainlink verifier can each be upgraded by their own operators. Phoenix's operator can freeze accounts.
- Solana itself can halt or degrade.
- Bugs or malicious upgrades in any of these can cause loss.

9.5 **Our safety design and its limits.**
- Upgrades to our programs and changes to their settings go through a multisig with a 72-hour timelock.
- A pause guardian can pause only new sales and re-anchoring.
- No key can change a market's outcome or redirect payouts.
- These measures reduce risk; they do not remove it.

9.6 **Model risk.** Premiums are based on historical data and models. History may not repeat, so prices may turn out too high or too low for the risk taken.

9.7 **Service risk.** The app, our keepers, embedded wallets (Privy), the gas sponsor (Kora), RPC providers and the indexer can fail. The programs keep working without our app, but using them directly takes technical skill.

## 10. Promotions and credits

Promotional credits are disclosed. They can be used only to buy Claims, with a smaller per-Claim cap, and they cannot be withdrawn or transferred. Each person may receive them only once. We may revoke credits that were obtained by abuse, such as multiple accounts. Activity funded by promotions is reported separately in our public metrics.

## 11. Prohibited conduct

You must not:
- manipulate or try to manipulate oracle prints, pm-AMM prices or settlement;
- exploit bugs (report them to `<SECURITY_CONTACT>` instead; we credit responsible disclosure);
- create multiple identities to get promotions, or wash-trade;
- impose unreasonable load on our services;
- get around the geofence;
- use proceeds of crime or sanctioned funds.

## 12. No advice; no fiduciary duty

We do not give investment, legal or tax advice. Nothing in the app is a recommendation. "Add Airbag" comparisons, such as the cost of a Claim compared with posting more margin, are calculations, not advice. You alone decide whether a Claim suits you.

## 13. Taxes

You are responsible for any taxes on your premiums and payouts. [COUNSEL]

## 14. Open-source software and third-party services

14.1 Airbag's code is open source under the MIT License ([LICENSE](https://github.com/<owner>/airbag/blob/main/LICENSE)). It is provided **"as is", without warranty.**

14.2 Phoenix, Pyth, Chainlink, the PREDICT pm-AMM, Privy, Kora, wallets and RPC providers are **third-party services under their own terms.** We do not control them.

## 15. Privacy

See the `<PRIVACY_NOTICE_URL>`. We process limited data to run the geofence and sanctions screening: a country code from your IP, your wallet address, and your signed attestation. [COUNSEL: privacy notice and retention.]

## 16. Disclaimers, limitation of liability and indemnity

[COUNSEL: standard provisions, adapted for a non-custodial interface to permissionless programs and checked against consumer-protection law in the permitted jurisdictions.]

## 17. Changes, suspension and wind-down

17.1 We may change these Terms. Material changes apply to new Claims only, after notice in the app. Claims you already hold run under the program rules that applied when you bought them.

17.2 If we wind down:
- we stop new sales;
- existing Claims run to payout or expiry;
- reserve funds that back open Claims cannot be withdrawn while those Claims are open.

## 18. Governing law and disputes

`<GOVERNING_LAW>`; `<DISPUTE_RESOLUTION>`. [COUNSEL]

## 19. Contact

`<CONTACT>`
