# Airbag web app

Status 2026-11-25, **[pre-launch]**. A static-export Next.js app (Hit Board, Cover, Radar, Verify, Dashboard) with two
data modes behind one typed data layer:

- **mock** (default): deterministic demo data. Nothing is signed or sent. Every mock surface carries a badge.
- **live**: real chain state and real transactions through `@airbag/sdk` (Kit 8.6 clients, the bit-exact WASM quote
  engine, transaction builders), on the cluster `NEXT_PUBLIC_CLUSTER` names. No Airbag program is deployed on devnet or
  mainnet yet, so live mode trades only on a local deployment today; on mainnet it already reads prices (Pyth push
  accounts) and Phoenix positions.

## Run

The app is a member of the root pnpm workspace and depends on `@airbag/sdk` (`workspace:*`).

```bash
pnpm install                      # repo root
pnpm -r build                     # builds clients/ts (SDK + WASM engine) first, then this app
cd app
pnpm dev                          # mock data, http://localhost:3000
pnpm build                        # static site in out/ (copies and sha256-checks the WASM modules first)
pnpm lint && pnpm typecheck
pnpm test                         # vitest: 95 tests (10 files) + 1 opt-in localnet test (skipped without AIRBAG_LOCALNET_RPC); the VM test needs the SDK's vm-bridge binary
pnpm build:verifier               # rebuild public/wasm/airbag_verify.wasm (Rust, wasm32-unknown-unknown)
```

### Live, without a validator: the VM localnet

`scripts/vm-localnet.mts` serves the VM suite's deployment (tests/litesvm `World`: our SBF programs at the real program
ids plus the mainnet-dumped pm-AMM, SPL, Metaplex, Pyth and Wormhole ELFs) as a JSON-RPC endpoint. Acting as the
keepers, it starts the volatility samplers, creates and seeds four rungs (BTC weekend cover, BTC and SOL year-end
ladder levels), publishes their lookup tables and a manifest, keeps two Pyth print accounts fresh, and answers
`requestAirdrop` with 2 SOL plus 1,000 test USDC. Nothing leaves the machine.

```bash
pnpm --filter @airbag/sdk test:vm          # once: builds clients/ts/vm-bridge (~3 min, ~1.3 GB target dir)
node app/scripts/vm-localnet.mts            # http://127.0.0.1:8899, manifest at /manifest.json
cd app && NEXT_PUBLIC_DATA=live NEXT_PUBLIC_CLUSTER=localnet \
  NEXT_PUBLIC_RPC_URL=http://127.0.0.1:8899 \
  NEXT_PUBLIC_AIRBAG_MANIFEST_URL=http://127.0.0.1:8899/manifest.json pnpm dev
```

Connect the **Localnet burner** (offered only on localnet in live mode), airdrop from the wallet menu, sign the
attestation, and buy from the Hit Board; the claim shows under “Your claims” (read from its Claim account) and can be
sold back. A real local validator works the same way once a keeper writes `public/deployments/localnet.json`.

## Configuration

All optional; see `.env.example`.

| variable | default | |
|---|---|---|
| `NEXT_PUBLIC_DATA` | `mock` | `mock` or `live` (`NEXT_PUBLIC_AIRBAG_DATA` is an alias) |
| `NEXT_PUBLIC_CLUSTER` | `localnet` | `localnet`, `devnet`, `mainnet`: default RPC, manifest, wallet chain id |
| `NEXT_PUBLIC_RPC_URL` | per cluster | JSON-RPC endpoint |
| `NEXT_PUBLIC_AIRBAG_MANIFEST_URL` | `/deployments/<cluster>.json` | the deployment manifest (below) |
| `NEXT_PUBLIC_INDEXER_URL` | none | indexer API; without it the app scans the chain (local RPCs allow it, public ones often refuse) |
| `NEXT_PUBLIC_PERP_API_URL` | `https://perp-api.phoenix.trade` | Phoenix public API |
| `NEXT_PUBLIC_GEO_URL` | none | edge geolocation `{ country, region, anonymizer }`; live builds without it fail closed except on localnet |
| `NEXT_PUBLIC_PRIVY_APP_ID` | none | Privy embedded wallet (signs through Wallet Standard, see below) |
| `NEXT_PUBLIC_KORA_URL` | none | Kora fee payer |
| `NEXT_PUBLIC_PRICE_POLL_MS` | 1000 / 2000 | print-account polling |

### Deployment manifest (`public/deployments/*.json`, `lib/chain/manifest.ts`)

Program ids, the collateral mint, the Pyth `PriceUpdateV2` accounts the app shows and buys cite, optionally the rungs
with their address lookup tables, the feature switches (`attachedCover`, `nativeCatch`, `openAndAirbag`) and the Flight
builder. Shipped: `localnet` (`deployed`, at the real program ids), `devnet` and `mainnet` (`not-deployed`; mainnet lists the Pro-compatible
push accounts of spikes/oracles/NOTES.md §1.2). Fetched JSON is validated, never executed.

## What live mode does

| surface | source | code |
|---|---|---|
| Price ticker | the manifest's print accounts, one `getMultipleAccounts` per poll, decoded and checked (owner, Full, feed) | `lib/chain/prints.ts` |
| Hit Board, Cover levels | Rung accounts (indexer → manifest → `getProgramAccounts`), each re-derived from its own fields (a wrong hint cannot redirect a buy), plus market, mints, inventory, escrow and the rung ALT (validated to hold every address the rung's transactions need). The deployment context follows `Config.active_tables_version` on every reload, so a tables roll (`update_tables` + `activate_tables`) is picked up without a page reload; every reload also re-discovers rungs, so one created after the page opened appears (first as "warming up") | `lib/chain/deployment.ts`, `lib/data/live/hub.ts` |
| Warming up | A level whose lookup table was created or last extended at slot S is shown as **Warming up** (not offered, the buy refuses to sign) until S is rooted: `last_extended_slot + 1 ≤ finalized slot`. Until then the leader drops a v0 buy over it without an error, although preflight passes (docs/QA-p1.md §6.1). The hub re-reads only the finalized slot about every second while a level warms up, so the state clears by itself (≈ 32 slots, ≈ 13 s) | `lib/chain/deployment.ts` `altWarmup`, `lib/chain/quote.ts`, `lib/data/live/hub.ts` |
| Quotes | `ticketQuote` in the WASM engine against the print the buy will cite, at the chain clock: D*, z-bands, floored quote, replica swap, `buy_cost`; vault caps; the 10% depth rule | `lib/chain/quote.ts` |
| Buy | `buyClaimTx` (v0 + rung ALT, `accrue` when an accrual is pending): `amount_in` and `max_premium` with a user-chosen band (exact, 0.5%, 1%), `min_output` = 2X. After the wallet signs, the app waits for a fresh print, re-prices against it and the re-read pool, and refuses to send if the signed bounds no longer cover the buy | `lib/chain/trade.ts`, `lib/chain/tx.ts` |
| Send and confirm | Sent with preflight, then the same signed bytes are rebroadcast every 2 s while the cluster has not seen them, until confirmed or the blockhash expires. Kora-sponsored transactions take exactly the same path (the rebroadcast bytes carry Kora's and the wallet's signatures). Expiry uses the blockhash's last valid block height when the app chose the blockhash, and `isBlockhashValid` when Kora put in its own | `lib/chain/tx.ts` |
| Your claims, sell-back | Claim accounts by owner (memcmp at byte 8); `sell_back` at the replica's proceeds less the band | `lib/chain/claims.ts` |
| Cover | perp-api `/v1/trader/state` + `/v1/view/trader`, each liquidation line re-checked with Hawkeye `view_liquidation_price` by `simulateTransaction` (mainnet) | `lib/chain/phoenix.ts` |
| Add Airbag | attached mode (Hawkeye accounts) when the manifest enables it; payout into Phoenix: the DEPOSIT_PERMISSION grant/revoke to the catcher PDA `["catcher"]`, claim mode 2 when native Catch is enabled, else mode 1 with a one-tap Catch v1 deposit (Ember wrap + `deposit_funds`) after the payout | `components/cover/AddAirbag.tsx` |
| Open + Airbag | Flight-proxied Phoenix market order + `buy_claim` in one transaction (enabled only on mainnet with a registered builder) | `components/cover/OpenAirbag.tsx` |
| Radar | perp-api + Hawkeye, as Cover | `lib/chain/phoenix.ts` |
| Verify | paid Claim → its prove transaction (found by its `ClaimPaid` event) → the signed VAA + Merkle proof posted in it → router signatures, quorum, emitter and Merkle path verified in WASM in the browser, plus every `prove_touch` check from the account bytes and a second decoder | `lib/chain/proofs.ts`, `lib/verifier.ts`, `/verify/live/?claim=` |
| Dashboard | the indexer's `/v1/dashboard`, else the Vault's books and every escrow's totals | `lib/data/live/index.ts` |
| Saved by Airbag (`/saved/`) | the indexer's `/v1/payouts`: every payout with its touching print, print-to-payout latency, prover, Verify and explorer links, and a PNG share card | `components/saved/`, `lib/payouts.ts` |
| Touch-odds API docs (`/api-docs/`) | curl examples against the devnet indexer's `/v1/odds` and `/v1/odds/quote`, and a try-it form (indexer builds only). Not at `/api/`: the deployment rewrites `/api/*` to the indexer | `app/api-docs/page.tsx` |
| Odds alerts | client-side only: alerts in `localStorage`, checked every 30 s while a tab is open from the indexer's `/v1/odds` (else `/v1/rungs`), `/v1/payouts` and `/v1/odds/quote`; an in-page toast, and a browser notification once the viewer allows them (asked on a click only) | `lib/alerts.ts`, `lib/alertSources.ts`, `components/alerts/` |
| Hit Board windows | one board per (asset, window end), both rung classes, with the scheduled events (FOMC, CPI…) the active tables price inside each window; an expired daily claim offers a roll into the next window (the ticket opens; the viewer signs) | `lib/windows.ts`, `lib/events.ts` |

Wallets: Wallet Standard (`solana:signTransaction`, v0) for Phantom, Solflare, Backpack and any registered wallet,
including Privy's embedded wallet, which Privy registers as a standard wallet named "Privy"
(docs.privy.io/recipes/solana/standard-wallets); the Privy SDK is not bundled, so the app labels it when it appears.
Kora (JSON-RPC per solana-foundation/kora `sdks/ts`): `getPayerSigner`, then `signTransaction` before the wallet signs,
because Kora may change the message. The app sends and confirms every transaction itself and checks that the wallet
returned the same message with its signature and that it fits a 1,232-byte packet.

## Verification (2026-11-25)

| check | result |
|---|---|
| `tests/live.vm.test.ts`: the live layer on the VM suite's deployment through a Kit RPC over clients/ts/vm-bridge | 10/10: discovery from a manifest, and from `getProgramAccounts` (rungs and their lookup tables) without one; the print account as live ticks; the exact quote equals the VM suite's own Rust gate (`world_quote`) for `amount_in`, premium, loading and m; a wallet-signed buy charged exactly the banded quote (premium, `amount_in`, tokens out, 2X escrow); the wallet's claims from Claim accounts; a buy refused before sending after another buyer moved the pool beyond the band; a Kora-sponsored buy (Kora signs first, pays the fee); a sell-back; a stranger's post + prove of the real archived BTC print rebuilt as a Verify record whose signed payload the WASM verifier accepts (3 of 5) and whose account passes every check; the on-chain dashboard |
| `tests/chain.test.ts` | 22/22: env and manifests, ALT validation, the `Claim.status` offset, print decoding on a mainnet push account, Kora JSON-RPC, perp-api mapping on a recorded response, Hawkeye replacing the API line (return bytes from mainnet bytecode), Wallet Standard signing, tamper refusal, Anchor error text, the WASM verifier on both archived payloads and a tampered one, the indexer client and its dashboard mapping (the active and staged tables versions included), the hub on a cluster where Airbag is not deployed |
| `tests/send.test.ts` (2026-11-25) | 4/4, against a scripted RPC that drops the first broadcasts: direct and Kora-sponsored sends both rebroadcast the identical signed bytes (Kora's and the wallet's signatures) every 4 polls until seen; both stop at expiry, the direct one at its last valid block height, the Kora one through `isBlockhashValid` on the blockhash Kora put in. The two expiry cases fail on the previous `tx.ts`, which lost the lifetime when it decoded the signed bytes and always waited out the 90 s timeout |
| `tests/warmup.test.ts`, `tests/tables-roll.test.ts` (2026-11-25) | 5/5 + 1/1: the readiness rule, `last_extended_slot` read from an ALT image, the warming-up sale state and copy, the buy refusing to sign while warming, the hub re-reading only the finalized slot until the state clears; the hub following `activate_tables` from v1 to v2 without a reload |
| `tests/warmup.localnet.test.ts` (opt-in) | Skipped unless `AIRBAG_LOCALNET_RPC` is set. Against a running local validator it waits for a fresh rung table and records the warming-up state clearing by itself. Run 2026-11-25 on `airbag localnet up` (docs/QA-p1.md §8.1): a new rung showed "warming up" for 17.3 s (33 slots) and cleared by itself, while the confirmed slot had passed the table's extension after 0.8 s (preflight would already pass); after a tables roll, an extended rung table warmed up again for 17.3 s (32 slots) and cleared |
| Browser (Playwright, static export, live localnet over `scripts/vm-localnet.mts`) | ticker from print accounts; Hit Board quotes from the WASM engine; burner connect, airdrop, attestation, a real buy (charged $7.20 = quoted, limit $7.24), the claim listed from chain, sold back for $4.21; live dashboard; Verify demo proof verified in WASM in the browser; Radar reading Phoenix mainnet |
| `app/verifier` | `cargo test`: the archived BTC payload verifies, tampering fails, all 12 mainnet account fixtures decode |

## Known limits

- **No public deployment.** The program ids are the real ones (since 2026-11-25) but nothing is deployed to devnet or mainnet; those manifests say `not-deployed`.
- **Attached cover, native Catch and Open + Airbag** are built and gated off: the deploy build refuses `attached`
  (`FeatureDisabled`), claim mode 2 is refused until native Catch ships, and no Flight builder is registered. The Flight
  instruction is the SDK's (byte-identical to a mainnet order); the combined transaction has not executed next to our
  programs (no Phoenix in the VM).
- **Phoenix permission state**: the permission account's bit layout is not published, so the app reports whether the
  account exists and what this browser last set.
- **Prints**: mainnet push accounts update about every 5 s against a 5 s buy staleness limit, so a buy waits for the
  next push after signing (up to 15 s). A Hermes-fed relay would make this 1 s; it needs the Hermes key.
- **Indexer** is not built; without it, claims, payouts and rungs come from `getProgramAccounts`, which public mainnet
  RPCs often refuse. `lib/chain/indexer.ts` documents the routes the app expects.
- **Privy SDK** is not bundled (heavy dependency tree, no app id to test with); Kora's paid-fee mode would need a
  token-payment instruction the app does not add.
- **Geofence** in the browser is a convenience; enforcement belongs at the edge (`NEXT_PUBLIC_GEO_URL`) and in Kora's
  sponsoring policy.
- PWA icons are SVG; iOS home-screen icons need a PNG.

## Copy rules

`tests/copy-lint.test.ts` fails on words `docs/compliance/non-claims.md` bans (insurance, protect, guarantee, same slot,
instant, the moment, trustless, hedged, audited, …), allowing only the sanctioned negations.
