# Geofence policy

> **DRAFT. NOT LEGAL ADVICE. REQUIRES REVIEW BY QUALIFIED COUNSEL BEFORE USE.**
> Version 0.1, 2026-11-19. Owner: `<NAME>` (compliance owner). Status: proposed; nothing is enforced yet (pre-launch, P0).
> The open legal questions are collected in [legal-memo-brief.md](legal-memo-brief.md).

## 1. Purpose and scope

Airbag sells **touch claims**: fully collateralized claims that pay a fixed amount if a verified oracle print reaches a price level within a time window. Regulators in several places treat products of this shape (one-touch / binary options, event contracts) as restricted retail products. Our perps venue, Phoenix, also bars certain persons.

This policy covers every surface **we operate**: the web app, our public API and transaction-building endpoints, the hosted keepers' public interfaces, promotions, and all marketing.

It cannot cover the on-chain programs themselves, which anyone can call directly. Section 5 explains what the geofence can and cannot do.

## 2. Who is blocked

| # | Blocked | Why | Source |
|---|---|---|---|
| 1 | **United States** (located in, resident or citizen) | Phoenix bars US persons, and its Terms also bar use "on behalf of, or for the benefit of" a Restricted Person. Our attached cover and one-tap open route users to Phoenix. Selling binary options or event contracts to US persons also raises US derivatives and state-law issues (counsel to confirm). | Phoenix Terms of Use §2.2(a), §2.3 (last updated July 27, 2026); research brief §4 on US court actions against prediction markets |
| 2 | **Canada** | Phoenix bars Canadian persons. The Canadian Securities Administrators prohibit advertising, offering or selling binary options with a term under 30 days to individuals, and the prohibition explicitly covers "one-touch" options whatever they are called. British Columbia acts through its own notice rather than the instrument. Our weekend, weekly and month-end windows are all under 30 days. | Phoenix Terms §2.2(a); CSA Multilateral Instrument 91-102 *Prohibition of Binary Options*, effective 2017-12-12 (CSA release: https://www.securities-administrators.ca/?p=816; OSC companion policy: https://www.osc.ca/sites/default/files/pdfs/irps/csa_20171207_91-102_cp_pro-binary-options.pdf) |
| 3 | **United Kingdom** | Phoenix bars UK persons. The FCA permanently bans selling, marketing and distributing binary options to retail consumers (in force 2019-04-02). The FCA's 2026 Perimeter Report says: "Our current view is that the financial PMPs [prediction market products] we have seen are binary options… they remain subject to the FCA's permanent ban". | Phoenix Terms §2.2(a); https://www.fca.org.uk/news/statements/fca-confirms-permanent-ban-sale-binary-options-retail-consumers; PS19/11; https://www.fca.org.uk/publications/corporate-documents/fca-perimeter-report (first published 26/03/2026, updated 16/07/2026) |
| 4 | **EEA** (EU-27 plus Iceland, Liechtenstein, Norway) | ESMA agreed on 27 March 2018 to prohibit the marketing, distribution and sale of binary options to retail investors. Member states later adopted national measures (counsel to confirm the current status in each country). | https://www.esma.europa.eu/press-news/esma-news/esma-agrees-prohibit-binary-options-and-restrict-cfds-protect-retail-investors |
| 5 | **Australia** | ASIC's product intervention order bans issuing and distributing binary options to retail clients. It was extended until 1 October 2031. | ASIC 21-064MR and 22-243MR (https://www.asic.gov.au/about-asic/news-centre/find-a-media-release/2022-releases/22-243mr-asic-s-binary-options-ban-extended-until-2031) |
| 6 | **South Korea** | The Criminal Act prohibits gambling by Korean citizens, and the prohibition is reported to apply to Koreans abroad. Police are reported to be treating Korean prediction-market winners as illegal gamblers. Jupiter's prediction markets reportedly also block South Korea (third-party report, not verified). | "Betting on the Future: Prediction Markets, Cryptocurrency, and South Korean Law", KEIA, 2026-07-27 (https://keia.org/?p=29784); research brief §11 |
| 7 | **Comprehensively sanctioned jurisdictions**: Cuba, Iran, North Korea, Syria, Russia, Belarus, Crimea, and the non-government-controlled areas of the Donetsk, Luhansk, Kherson and Zaporizhzhia regions of Ukraine. Also **citizens** of these jurisdictions wherever they are. | Sanctions law. These are also Phoenix Restricted Territories. This list is a floor: we always use the screening provider's current list. | Phoenix Terms §2.2(b)–(c) |
| 8 | **Sanctioned or denied persons and wallets**: OFAC SDN (including listed digital-currency addresses), the US Commerce Denied Persons and Entity Lists, the EU Consolidated List, the UK Consolidated List, and UN lists | Sanctions law; Phoenix Restricted Person. | Phoenix Terms §2.2(d) |
| 9 | **Anywhere perps, derivatives, leveraged trading or this product type is prohibited or needs a licence we lack** | Phoenix Restricted Person (e) and our own exposure. Counsel produces the concrete list (see §3). | Phoenix Terms §2.2(e) |
| 10 | **Anyone under 18** | Phoenix requires 18 or older. The product resembles gambling. | Phoenix Terms §2.1 |

## 3. Review list: blocked by default until counsel clears each one

These places are **not** in PLAN.md's list, but public information suggests risk. We recommend blocking them at launch until the legal memo clears each country (see PLAN.md recommendations).

| Jurisdiction | Signal | Source |
|---|---|---|
| India | The Promotion and Regulation of Online Gaming Act, 2025 bans online money games, their advertising and payment facilitation, and reaches offshore operators that target Indian users. Whether it covers touch claims is untested. | Commentary such as https://www.mondaq.com/india/gaming/1681082/indian-parliament-passes-law-banning-all-online-money-games (secondary) |
| Singapore | Ordered ISPs to block Polymarket in January 2025. | KEIA article above (secondary) |
| Taiwan | 17 people were reportedly arrested over Polymarket bets on Taiwan's presidential election. | KEIA article above (secondary) |
| Nigeria, Vietnam, Brazil | PLAN.md names Superteam chapters in these countries as traction channels "subject to the legal memo". We have not researched their status. | PLAN.md, champion spec §4.8 |

## 4. Enforcement layers (defense in depth)

No single layer is reliable on its own. A user must pass **all** of them before the app lets them buy, sell back, auto-roll or deposit through Catch.

| Layer | What it does | Where | Fails closed when… |
|---|---|---|---|
| **L1: Network/IP** | Geolocates every request at the edge, both the app and the transaction-building API, on every session and every transaction request. Blocks the listed countries and anonymizers: VPNs, proxies, Tor exits, hosting/datacenter ASNs. Phoenix Terms §2.3 also prohibits masking location. | Edge middleware plus API | geolocation fails or is ambiguous |
| **L2: Wallet screening** | Screens the connecting wallet against sanctions lists at connect and before each signature request. Re-screens wallets with open claims daily. Provider TBD; we will evaluate commercial screening APIs on coverage, cost and latency. | API | the provider is unreachable (we stop serving new transactions; we never block exits on-chain, see §5) |
| **L3: Attestation** | Before the first transaction, and again whenever the terms change, the user signs an off-chain message (Sign-In-With-Solana style) that includes the hashes of the terms and the risk disclosure. The message attests: (i) I am 18 or older; (ii) I am not located in, resident in or a citizen of a blocked jurisdiction; (iii) I am not a sanctioned person and am not acting for one; (iv) I am not using a VPN or proxy to hide my location; (v) I understand a touch claim is not insurance and that I can lose the full premium. We store the wallet, signature, message hash, the country code at signing and a timestamp. | App plus API | the signature is missing, expired or for an old terms version |
| **L4: Age (18+)** | Covered by the attestation. Marketing targets adults only. We have no age verification, which is a question for counsel. | App, marketing | — |
| **L5: On-chain sales gate** (optional, decided by counsel) | `buy_claim` and auto-roll require a short-lived signed "sales pass" bound to wallet, rung, amount and expiry slot. Our program checks it through Solana's Ed25519 signature-verification precompile and the instructions sysvar. **The pass key can only allow or refuse new sales.** It cannot touch payouts, expiries, settlement, sell-back or the reserve. The Squads multisig rotates it. | `airbag_claims` | the pass is missing, expired or mismatched (new sales only) |
| **L6: Marketing controls** | See §6. | All channels | — |

**What blocked visitors see:** a "not available in your region" page with links to the docs, the threat model, the public dashboard, the Verify pages and the fork-replay instructions. They get no wallet connection, quotes, odds tickers, Hit Board, Liquidation Radar for their wallet, or transaction building.

## 5. What the geofence cannot do (stated openly)

1. **The on-chain programs are permissionless.** Without L5, anyone can build a `buy_claim` transaction without using our interface. Phoenix's Terms take the same position for their own protocol: their geographic restrictions "apply solely to the Company's Interface and App" (§1.4).
2. **Payouts, expiries and settlement are permissionless by design.** No key can stop them for a particular wallet. This is a core safety property: there is no admin path to payouts. If a wallet is flagged *after* it bought a claim, we can block it in our interface, but we cannot stop an on-chain payout to it. This is a question for counsel.
3. **Anyone can submit a proof and earn the prover bounty,** possibly including restricted persons. This is a question for counsel.
4. **IP checks miss residential VPNs and cannot detect citizenship.** Phoenix's list blocks citizens of the US/CA/UK and of the Restricted Territories wherever they are. Only the L3 attestation covers citizenship.
5. **Embedded wallets (Privy) and gasless fees (Kora) lower friction for everyone, including people who misrepresent themselves.** Kora must sponsor only transactions our API built for users who passed L1–L3.

## 6. Marketing rules

Phoenix's Terms Annex A (Referral Terms) applies to anyone who promotes Phoenix "in exchange for any actual or expected compensation… under any referral Program, however titled or described". We earn Flight builder fees on routed orders, so we will **assume Annex A applies** until Phoenix says otherwise (private correspondence, not published). For us, our fee-sharing captains (KOLs) and the X bot, this means:

- No marketing, advertising or solicitation to Restricted Persons, or into the US, Canada, the UK, any Restricted Territory or any blocked jurisdiction above. No paid targeting that would reach them.
- Every post on a channel visible in blocked jurisdictions carries a clear disclaimer, for example: *"Not available to persons in the US, Canada, the UK, the EEA, Australia, South Korea or sanctioned regions. 18+. Touch claims are not insurance; you can lose the full premium."*
- Never suggest or help anyone use a VPN or proxy, including in DMs and community channels.
- No guarantees or implied profits, and no statements that contradict the Terms. Never use "insurance", "protect", "protection", "guarantee", "risk-free" or "same slot".
- Disclose compensation in every piece of content that carries a referral or builder link: builder fees, captains' fee share and promo credits.
- Captains sign these rules before they receive a fee share. Breaking them ends the share.

## 7. Judges and reviewers

Judges in blocked jurisdictions **never buy claims.** They review through:
- the mainnet-fork replay (`npx airbag prove --replay`, see [../../JUDGES.md](../../JUDGES.md));
- the public dashboard and the Verify pages;
- recorded footage made with team wallets operated from permitted jurisdictions.

## 8. Operations

- **Change control.** Changes to this list go through a pull request reviewed by the compliance owner. Adding a jurisdiction takes effect immediately. Removing one needs counsel's written sign-off.
- **Review triggers:**
  - any update to Phoenix's Terms (current version: July 27, 2026);
  - a new legal memo;
  - relevant regulator news;
  - before moving to a higher capital tier;
  - monthly at minimum.
- **Logging and privacy.** We log the country code, the decision, the reason code and a timestamp. We do not store raw IP addresses: we use a salted hash or nothing at all, and counsel sets the retention period. A privacy notice is required. Blocking EEA visitors still involves processing their IPs.
- **Incident response.** If we suspect a restricted user:
  1. block the wallet in our interface and preserve the logs;
  2. review within 24 hours, escalating to counsel if needed;
  3. never attempt on-chain intervention, which we cannot do and must not try.
- **Reporting.** The dashboard shows counts of blocked requests by reason code, with no personal data.

## 9. Test matrix (to run in CI or staging before launch)

| Case | Expected |
|---|---|
| Request geolocated to each blocked country (using test fixtures, not real VPN use) | Blocked page, no transaction endpoints |
| Tor exit, datacenter ASN, unknown geolocation | Blocked |
| Wallet on the provider's sanctions test vectors | Blocked at connect and at signing |
| Attestation missing, expired, or signed for an older terms version | Buying disabled; re-attestation prompt |
| Attestation answers "under 18" or "restricted" | Blocked |
| L5 enabled: `buy_claim` with no pass, an expired pass, or a pass for another wallet, rung or amount | Rejected on-chain |
| L5 enabled: pass server down | New sales stop; payouts, expiries, settlement and sell-back still work |

## Sources (retrieved 2026-11-19 UTC unless noted)

- Phoenix Terms of Use, last updated July 27, 2026: https://www.phoenix.trade/terms-of-service (§1.4, §2.1–§2.3, §17.7, Annex A)
- CSA MI 91-102: https://www.securities-administrators.ca/?p=816; https://www.osc.ca/sites/default/files/pdfs/irps/csa_20171207_91-102_cp_pro-binary-options.pdf
- FCA: https://www.fca.org.uk/news/statements/fca-confirms-permanent-ban-sale-binary-options-retail-consumers; https://www.fca.org.uk/publications/policy-statements/ps19-11-product-intervention-measures-retail-binary-options; https://www.fca.org.uk/publications/corporate-documents/fca-perimeter-report
- ESMA: https://www.esma.europa.eu/press-news/esma-news/esma-agrees-prohibit-binary-options-and-restrict-cfds-protect-retail-investors
- ASIC: https://www.asic.gov.au/about-asic/news-centre/find-a-media-release/2021-releases/21-064mr-asic-bans-the-sale-of-binary-options-to-retail-clients; https://www.asic.gov.au/about-asic/news-centre/find-a-media-release/2022-releases/22-243mr-asic-s-binary-options-ban-extended-until-2031
- KEIA (South Korea, Singapore, Taiwan): https://keia.org/?p=29784
- India (secondary): https://www.mondaq.com/india/gaming/1681082/indian-parliament-passes-law-banning-all-online-money-games
