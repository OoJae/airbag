# Legal memo brief: questions for counsel

> **DRAFT. INTERNAL. REQUIRES LEGAL REVIEW: THIS DOCUMENT *IS* THE REQUEST FOR THAT REVIEW.** Version 0.1, 2026-11-19. Owner: `<NAME>`.
> Nothing here is legal advice. It sets out facts and questions for a qualified lawyer, ideally one experienced in derivatives and gambling law plus crypto/VASP regulation, with reach into `<TEAM_JURISDICTIONS>`.

## 1. What we need, and by when

- **Deliverable.** A short written memo, at most 5 pages plus an annex per jurisdiction. It should give:
  - a characterization of the product;
  - a go / no-go / conditions list per jurisdiction;
  - comments on the draft [terms-of-use.md](terms-of-use.md), [risk-disclosure.md](risk-disclosure.md) and [geofence-policy.md](geofence-policy.md).
- **Deadline.** `<DATE>`. The public mainnet launch (PLAN.md, P1 "Starter launch") is gated on this memo. The hackathon submission deadline is 2026-12-05 21:00 UTC.
- **Budget.** `<BUDGET>`. PLAN.md lists the memo under sunk costs ("a legal memo, if commissioned").

## 2. Facts for counsel

**Product.** "Airbag" sells **touch claims** on crypto prices (BTC, SOL, later ETH). Each claim has:
- an asset;
- a barrier price B and a direction;
- a window from purchase + 30 s to an expiry T;
- a fixed cover amount X: up to $100, $250 or $500 depending on the capital tier, and $50 when bought with promo credit.

A claim pays X once, in USDC, if a **cryptographically signed oracle price print** (Pyth, or Chainlink Data Streams) at or through B and inside the window is submitted to the program before T + 1 h. Anyone can submit the proof. Payment always goes to the claim owner. The buyer can lose at most the premium. Windows run from hours to a month: weekends, events, weekly, month-end and year-end.

**Two ways to buy:**
- **"Cover":** attached to the user's own Phoenix perpetual-futures position. Cover is capped at the position's on-chain verified size. The user can optionally have the payout deposited into their own Phoenix account in a separate, user-authorized transaction.
- **"Hit Board":** a standalone call on a level, for example "BTC hits $X by Dec 31".

**Mechanics:**
- The user's wallet signs a purchase on the PREDICT pm-AMM, a third-party on-chain automated market maker. The purchase buys tokens in a market "price at T ≤ B", and our program escrows twice the cover amount (2X) of those tokens.
- Our program's address (a PDA) creates and settles those markets from signed oracle prints. No human decides outcomes.
- Payouts come from a **reserve** of USDC that is always at least the total open cover. The reserve is funded by **team capital** and by premium loadings.
- Team capital also seeds the pm-AMM markets. No outside investors' or users' funds are pooled.

**Money flows:**
- The premium goes into the pm-AMM purchase.
- The 2% pm-AMM fee splits 1% to the PREDICT DAO treasury and 1% to our market authority.
- Our loading goes to the reserve.
- Swept fees are split 40% reserve, 25% keeper/prover bounties, 15% fee-sharing promoters ("captains"), 20% treasury.
- We may also earn Phoenix **Flight builder fees** on perp orders routed through our app.

**Parties:**
- The operator is `<OPERATOR_ENTITY or "unincorporated team">`, with team members in `<TEAM_JURISDICTIONS>`, none of them in the US, CA or UK.
- Users connect self-custodied or embedded (Privy) wallets. Gas is sponsored through Kora.

**Geofence (proposed).** Blocked:
- the US, Canada, the UK, the EEA, Australia and South Korea;
- sanctioned jurisdictions and persons;
- anyone under 18.

The proposed enforcement is IP checks, wallet screening, a signed attestation, and optionally an on-chain "sales pass".

**Context.** Hackathon entry; small capital (Starter tier: about $3K of pool seeds and a $3K reserve); expected to run at least until judging ends on 2026-12-19, then wind down or continue.

## 3. Questions

### A. Characterization
1. In each target jurisdiction (§B), is a touch claim a **binary option / derivative**, a **security**, an **event contract**, **gambling or wagering**, or **insurance**? Does the answer change between "Cover" (attached to an existing position, capped at its size) and "Hit Board" (standalone)?
2. Does calling it a "touch claim", and never "insurance", "protection" or "guarantee", meaningfully reduce insurance-law risk? Or does attached cover capped at verified exposure look like indemnity insurance regardless (see C)?
3. The pm-AMM purchase is signed by the user, and outcomes are settled automatically. Does this affect who is "offering" or "dealing" in the product: us, the PREDICT DAO, or the protocol?

### B. Jurisdictions
4. Please **confirm or correct** the blocklist rationale in [geofence-policy.md §2](geofence-policy.md):
   - US;
   - Canada (CSA MI 91-102 covers one-touch options under 30 days);
   - UK (FCA ban; FCA perimeter view that financial prediction-market products are binary options);
   - EEA (ESMA 2018 and later national measures);
   - Australia (ASIC order to 2031);
   - South Korea (Criminal Act gambling).
5. For the **review list**, can we serve users in each place, and on what conditions:
   - India (Promotion and Regulation of Online Gaming Act, 2025);
   - Singapore;
   - Taiwan;
   - Nigeria;
   - Vietnam;
   - Brazil;
   - `<OTHERS>`?

   PLAN.md names Superteam chapters in Nigeria, India, Vietnam and Brazil as user channels "subject to the legal memo".
6. Which jurisdictions, if any, can we positively **allow** at launch? Should the geofence be an allowlist rather than a blocklist?

### C. Insurance
7. Could attached cover, which is sold to a holder of a perp position and capped at that position's size, be **insurance business** in any target jurisdiction, even though it pays on an oracle event and not on a loss? Would removing the cap, or offering only standalone claims, change the answer?

### D. Gambling and promotions
8. Are touch claims **gambling** anywhere we intend to serve? Do the 18+ attestation and the absence of non-financial events help?
9. **Promo credits** are disclosed, worth $5 in real USDC each, one per person, with total spend capped at $1K. Are they an unlawful inducement anywhere? What disclosures do they need?
10. **Fee-sharing "captains"**: promoters paid a share of fees for referrals. What does affiliate or finfluencer law require (registration, disclosures, content rules)?

### E. Licensing, AML and sanctions
11. Does running the app, the reserve and the keepers make us a **VASP**, money transmitter, broker, dealer or operator of a trading venue in any target jurisdiction? Does the answer depend on whether we run the front end, the programs or both?
12. **Sanctions with permissionless payouts.** By design, no key can block a payout to a claim owner. If a wallet is designated *after* buying a claim, what are our obligations? Is screening at the point of sale enough?
13. **Prover bounties.** Can we pay bounties to anonymous wallets that submit proofs, including possibly restricted persons? Do we need to screen them?
14. **On-chain sales pass (geofence L5).** Is an interface-only geofence enough? Or should new sales require an on-chain "sales pass" signed by a compliance key? That key could only allow or refuse new sales, never payouts.
15. Are there AML or tipping-off issues when we block a wallet for a sanctions match?

### F. Third-party terms
16. **Phoenix Terms (July 27, 2026):**
    - Does Annex A (Referral Terms) bind us as a Flight builder?
    - Does §2.3 ("for the benefit of" a Restricted Person) create exposure if a Restricted Person reaches our programs directly?
    - Does §1.4 (geofence applies to Phoenix's own interface) help us by analogy?
17. **Pyth:** do the Hermes / Pyth Terminal terms allow us to publish an archive of signed price updates? (We are asking Pyth too: private correspondence, not published.)
18. **Chainlink Data Streams:** what are the terms of use, redistribution and attribution?
19. **PREDICT pm-AMM:**
    - What is the license of `sparkfun-labs/pm-amm`?
    - What does the 2% fee to the DAO and to us mean legally?
    - What are the terms of the bounty's "$1,000 investment (not a grant)"?
20. **Privy (embedded wallets, session signers) and Kora (fee sponsorship):** does sponsoring gas or holding session-signer policies create custody or money-transmission questions?

### G. Consumer protection, disclosures and privacy
21. Are the draft Terms and the one-screen Risk Disclosure adequate and enforceable when accepted by a wallet signature? We also need the minimum content for limitation of liability, arbitration and a class-action waiver, if any of these are appropriate.
22. Is the 18+ self-attestation enough, given that we have no age verification?
23. What does a **privacy notice** need to cover for IP geolocation, wallet screening and attestation records? Does blocking EEA visitors still trigger GDPR obligations? What retention periods should we use?

### H. Structure, tax and the hackathon
24. Should the team form an entity before launch, and where? What are the tax consequences of premiums, payouts, the reserve and prizes for the operator and for team members?
25. Hackathon payouts are by invoice to the Swiss Solana Foundation, and the PREDICT prize is an "investment". Are there KYC or tax steps we should prepare now?
26. **Wind-down.** If we stop after judging, what must we keep running, and for how long? Claims run to expiry, and payouts and settlement are permissionless.

## 4. Documents we will provide

- PLAN.md, especially the sections "Airbag spec", "Capital plan", "Architecture" and "Safety".
- [THREAT_MODEL.md](../../THREAT_MODEL.md) and [non-claims.md](non-claims.md).
- The draft Terms, Risk Disclosure and Geofence Policy in this folder.
- The Phoenix Terms of Use (version of July 27, 2026), and the pm-AMM repository's MAINNET.md and license.
- Program IDs and verified-build hashes, once deployed (see [JUDGES.md](../../JUDGES.md)).

## 5. What happens with the answers

- Each answer is recorded here as `[ANSWERED <date>: summary]`. Each one triggers a change to the policy and Terms files and a dated entry in `BUILD_LOG.md`.
- **No public mainnet sales before the memo's go/no-go list exists.** A team-only canary with team wallets may run earlier, subject to counsel's view.
