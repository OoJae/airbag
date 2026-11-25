# @airbag/sdk

TypeScript SDK for Airbag: Codama/Kit clients for the three programs and the PREDICT pm-AMM, a bit-exact WebAssembly
quote engine, transaction builders for every flow, account/event/inner-instruction decoders, and the Pyth and Phoenix
data clients. Status 2026-11-24, **[pre-launch]**: everything runs against the Airbag program ids (the real ids since 2026-11-25,
not deployed to a public cluster), in LiteSVM and on a local validator only. Nothing here has sent a transaction to any cluster.

```bash
pnpm install                       # repo root (pnpm workspace: clients/ts, keepers/*, indexer, cli)
pnpm -r build                      # tsc → clients/ts/dist (uses the committed wasm/airbag_wasm.wasm)
pnpm -r test                       # vitest: 6 files, 33 tests (the VM test runs when the bridge is built)

pnpm --filter @airbag/sdk generate     # re-run Codama on idls/*.json → src/generated (committed)
pnpm --filter @airbag/sdk build:wasm   # cargo build -p airbag_wasm --target wasm32-unknown-unknown → wasm/
pnpm --filter @airbag/sdk test:vm      # build vm-bridge (cargo, ~3 min first time) and run test/vm
```

Requirements: Node ≥ 22.6 (developed on 26), pnpm 11. Rust is needed only to rebuild the WASM module or the VM bridge
(host toolchain 1.96 with the `wasm32-unknown-unknown` target; no wasm-bindgen, no wasm-opt).

## What is in it

| module | what | source of truth |
|---|---|---|
| `src/generated/{rungs,vault,claims,pmAmm}` | Codama-generated Kit 8.6 clients: instructions, accounts, PDAs, types, errors, events | `idls/airbag_*.json` (`anchor idl build`), `idls/pm_amm.json`; sha256 pinned in `src/generated/idl-hashes.json` |
| `src/wasm/engine.ts` + `wasm/airbag_wasm.wasm` | the quote engine: pm-AMM replica (swap, deposit, withdraw, accrue, residuals, resolve, winnings), `quote_exact_out`, `claim_quote_floored`, `reanchor_exact`, pool helpers, D*/touch prices, EWMA, the on-chain `buy_cost`, and `buyQuote` (the whole `buy_claim` pricing path) | `crates/airbag_wasm` = `airbag_math` + `airbag_guard` (no Anchor) |
| `src/gate.ts` | `ticketQuote`: table entry (dearer bucket, P1-L4), event add-on, sale window, D*, z-band, floored quote, `maxPremium`; `spotForAnchorZ` for keepers | ported from `programs/airbag_rungs/src/logic.rs`, `programs/airbag_claims/src/logic.rs` |
| `src/pda.ts`, `src/constants.ts` | every PDA and external id | `crates/airbag_guard/src/ids.rs` (re-checked by a test) |
| `src/tx/instructions.ts` | one builder per instruction, all accounts explicit, program ids from the context | the generated clients |
| `src/tx/flows.ts`, `alt.ts`, `transaction.ts` | whole transactions: create+seed, buy (wallet / attached / accrue-bundled / Open + Airbag), prove (with a Full Pyth post in the same tx when it fits, else two), sell-back, expiry and settle batching; v0 + ALT, compute budget, packet check | `docs/CU_TABLE.md`, the VM suite's ALT sets |
| `src/decode.ts` | Anchor events from logs (attributed by invoke stack), pm-AMM swaps among inner instructions | generated event codecs |
| `src/accounts/` | pm-AMM Market/LpPosition images, `loadRungState` (one `getMultipleAccounts`) | `spikes/pm-amm/INTERFACE.md` §2.3 |
| `src/pyth/` | `PriceUpdateV2`, Hermes accumulator updates (`PNAU`), `post_update_atomic` (rec2HHDD, Full), Hermes REST + SSE with an optional key, the ledger-scrape fallback | `spikes/oracles/NOTES.md` §1–5, pythnet-sdk 3.0.0 `wire.rs` |
| `src/phoenix/` | Flight `proxy_instruction(place_market_order)`, the DEPOSIT_PERMISSION grant (`create_permission` + `set_permission(1 << 12)`), Ember wrap + `deposit_funds` (Catch v1), Hawkeye views (ix, return decoders, `simulateTransaction`), trader header, perp-api client | `spikes/phoenix/NOTES.md`, rise-public @ f67e8b45 (phoenix-rise-ix 0.10.2) |

Pinned versions: `@solana/kit` 8.6.0, `@solana-program/{compute-budget 0.20.0, token 0.18.0, address-lookup-table
0.16.0}`, `codama` 1.11.0, `@codama/nodes-from-anchor` 1.5.6, `@codama/renderers-js` 2.9.0, TypeScript 6.0.3, vitest 5.1.0.

## Quote and buy

```ts
import { airbagContext, rungKeys, rungAltAddresses, loadAirbagEngine, loadRungState, ticketQuote, claimPda, buyClaimTx, signAndEncode } from '@airbag/sdk';

const engine = await loadAirbagEngine();               // Node: reads wasm/; browser: fetch (pass { url } or { bytes })
const ctx = await airbagContext();                     // the Airbag program ids (PLACEHOLDER_IDS); pass { ids } to override
const rk = await rungKeys(ctx.ids, { asset: 1, direction: 0, barrierE8, endTs, marketId });
const s = await loadRungState(rpc, ctx, rk);
const t = ticketQuote({ engine, market: s.marketData, guards: s.guards, rung: rk, tables: s.tables.params,
  policy: s.config.params.policy, vol: s.vol, print, cover: 100_000_000n, now });
if (!t.sellable) throw new Error('outside the sales gates');
const msg = await buyClaimTx({ ctx, buyer, rk, claim: await claimPda(ctx.ids, rk.rung, buyer.address, nonce),
  args: { cover: 100_000_000n, nonce, amountIn: t.quote.amountIn, maxPremium: t.maxPremium },
  print: { priceUpdate }, rungAlt: { [altAddress]: rungAltAddresses(ctx, rk) }, lifetime });
const wire = await signAndEncode(msg);                 // refuses anything above 1,232 B
```

`t.maxPremium` is what the program will charge, base unit for base unit, if the pool and the clock are as quoted
(verified in the VM, below). The engine also gives `t.dstar`, the anchor and pool z, the replica fill and the loading.

Environment (all optional): `HERMES_API_KEY` (Hermes; without it `latestSignedPrints` falls back to the ledger
scrape). Privy and Kora are not wired here: any Kit `TransactionSigner` (Wallet Standard via
`@solana/wallet-standard`, an embedded wallet, a keeper key, or a fee-payer signer) plugs into every builder.

## Verification (what was run, 2026-11-24)

| check | result |
|---|---|
| WASM golden parity: all 109 vectors of `spikes/pm-amm/golden.json` (recorded from the deployed pm-AMM ELF `cd12a8a7…a457`) through the compiled module: every market and LP field, predicted output and token delta | 109/109 bit-exact (`test/wasm.golden.test.ts`); the same replay through the byte ABI natively: `crates/airbag_wasm/tests/golden_abi.rs` |
| WASM = Rust crate: 476 native reference vectors over all 35 ops (real golden pool states, the full buy path, pricing/vol/pool grids) | 476/476 identical status and output bytes (`test/wasm.vectors.test.ts`; generated by `crates/airbag_wasm/tests/vectors.rs`, which fails if the committed file drifts) |
| SDK transactions in the VM suite's deployment (`vm-bridge`: tests/litesvm `World`, our SBF programs + mainnet-dumped pm-AMM/SPL/Metaplex/Pyth/Wormhole ELFs) | `test/vm/lifecycle.test.ts`: vol samples, create + seed (856 B v0), escrow, 4 buys (fresh 503 B, accrue-bundled 546 B, pending accrual, post-touch), sell-back, the real archived BTC print posted Full through rec2HHDD **and** proven in one v0 tx (with a proof ALT; two txs without), conf breaker, final lock, 5 checkpoints, settle, collect, creator fees, expiry. Every buy: the program's premium, `amount_in`, fill, loading and D* equal the SDK ticket, the VM suite's own Rust gate (`world_quote`) agrees, and the market state equals the WASM replica |
| Addresses | every deployment PDA, the deployment ALT and the rung ALT equal the VM suite's |
| Decoders against real data | 12 mainnet `PriceUpdateV2` accounts; the archived payload's source tx `t1LDvJFt…` (post_update_atomic data byte for byte, guardian-set/config/treasury PDAs, and the ledger scrape recovers the payload); Flight market order `5ggEfTnj…` rebuilt byte for byte; Flame `deposit_funds` with a permission and the Ember wrap (`593gbMQA…`); Hawkeye return data from mainnet bytecode; events and the inner pm-AMM swap of a VM-executed buy |
| Live, read-only (public endpoints) | ledger scrape recovered a 22 s old SOL print from `update_price_feed`; Hermes without a key → 401; perp-api BTC market (spline PDA re-derived); Hawkeye `view_liquidation_price` by `simulateTransaction` (5.1K CU) |

## Known limits

- **Program ids.** `PLACEHOLDER_IDS` (name kept) holds the real program ids since 2026-11-25; pass `{ ids }` to `airbagContext` to target others; regenerate the clients if the IDLs change (`pnpm generate`; `test/sdk.test.ts` fails when `idls/` drifts from the generated code).
- **No real Hermes payload fixture**: there is no key. The accumulator parser follows pythnet-sdk 3.0.0 and round-trips the archived (mainnet) VAA + Merkle update; check it against a live Hermes response once a key exists.
- **Flight + `buy_claim` in one transaction** is built (`buyClaimTx({ open })`) and its Flight instruction matches mainnet byte for byte, but it has not executed next to our programs: the VM deployment has no Phoenix exchange (CU_TABLE §5). The attached-mode remaining accounts follow `buy.rs` and the feature build; the deploy build refuses `attached` (`FeatureDisabled`).
- **Native Catch** (deposit inside `prove_touch`) is not in the programs yet; the SDK builds the user's grant and Catch v1 (`emberDepositIx` + `depositFundsIx`, user-signed).
- **Chainlink rule (c)** accounts are built (`proveTouchIx` with `chainlink`), exercised only by the programs' feature build.
- perp-api responses are typed only for the fields the Phoenix spike read; the rest is passed through.
