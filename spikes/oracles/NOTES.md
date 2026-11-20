# Oracle spike: Pyth Core and Chainlink Data Streams on Solana (Airbag P0)

Spike run 2026-11-19 to 2026-11-20 UTC. Mainnet reads only. No transactions were sent and no accounts were created.

**Pinned sources**
- `pyth-network/pyth-crosschain` @ `de5612d4a7a9f86de1a84308578c204184e8b767` (main, 2026-11-19). File paths below are relative to that commit.
- Mainnet state read through `https://api.mainnet-beta.solana.com` around slot 471.5M. The raw responses are in `fixtures/`.
- Program bytecode was dumped from mainnet and executed in LiteSVM. The sha256 of each binary is in `replay/state/manifest.json`.

## 0. Summary for the team

1. **What "Full" means changed on 2026-08-26.**
   - Pyth's Wormhole-receiver program `HDwcJ…` was redeployed at slot 441,901,675 (2026-08-26 16:00:49 UTC). Its active "guardian set" (index 1) is now **5 Pyth Pro router keys**.
   - Its quorum function is now `n/2+1`, which is **3 of 5** (commit `2b8acc8feb`, 2026-08-24).
   - Every router VAA observed carries exactly **3 signatures**.
2. **`post_update_atomic` on the Core receiver records `Partial{3}`, not Full.**
   - The Core receiver `rec5EKMG…` was last deployed at slot 327,047,637 (2025-03-16). It still compiles the old quorum `2n/3+1` = 4 into `post_update_atomic`.
   - Evidence, three ways:
     - A census found 186 `Partial{3}` accounts posted after the migration and none of any other kind (`fixtures/verification_level_census.json`).
     - Account `AE9vdFDu…` is `Partial{3}`.
     - The LiteSVM replay through the mainnet bytecode records `Partial{3}` (`fixtures/replay_results.txt`).
3. **A Full post fits in one transaction today, in two ways.** Both were measured by executing mainnet bytecode on real archived payloads:
   - **(i) `post_update_atomic` on the Pro-compatible receiver `rec2HHDD…`** records **Full**. One instruction, **~99K CU**, legacy transaction of **1,079 bytes**.
   - **(ii) The encoded-VAA path on `rec5EKMG…`** records **Full**. Its six instructions are create, init, write, `verify_encoded_vaa_v1`, `post_update` and close.
     - It costs **~118K CU**, of which 81,725 is verify.
     - The transaction is **1,322 bytes**, which is over the 1,232-byte legacy limit. It needs a v1 (4 KB) transaction or an address lookup table (ALT).
     - Pyth's own pusher runs exactly this path in one v1 transaction on mainnet.
4. **The free sponsored push feeds do not cover BTC or ETH on Solana.**
   - The Solana sponsored list (37 feeds) has SOL/USD but **not BTC/USD or ETH/USD**. Those two are sponsored for Fogo, which shares the same addresses.
   - Measured on 2026-11-19 (Core push accounts):
     - BTC/USD: 2.6 h stale;
     - ETH/USD: 58 h stale;
     - SOL/USD: about every 50 s.
   - The Pro-compatible push accounts get BTC and SOL every **5 s** and ETH every 70–277 s. The pusher (fee payer `9F6ApEtz…`) is unidentified, and there is no commitment behind it.
5. **Hermes, Benchmarks and redistribution.**
   - Hermes returns **401 without a key**, verified by one GET.
   - Benchmarks' signed-updates endpoint also returns **401**, and its TradingView 1-minute shim returns **404**. Pyth has **no free historical 1-minute data**.
   - The Starter plan ($500/mo) has **"No redistribution rights"**.
6. **The ledger is a free archive of re-postable signed prints.**
   - Every Pyth post on Solana carries the full VAA and Merkle proof in its instruction data.
   - In a ~17-minute scan we recovered BTC and SOL prints at a **median 5 s** spacing (`fixtures/chain_archive_scan.json`).
   - We verified those prints offline (signatures, quorum and Merkle path) and re-posted them as Full in LiteSVM.
7. **Pyth Core under the routers ticks exactly once per second.**
   - VAA `sequence = 20 × unix_seconds` (a 50 ms tick index) in all 23 sampled VAAs.
   - `timestamp = publish_time` and `prev_publish_time = publish_time − 1` in every message seen.
   - So the crossing rule at an integer second t selects the print with `publish_time == t`.
   - No conflicting messages were seen in 173 sampled messages.
8. **Chainlink Data Streams verification on Solana is open to any signer today.**
   - The mainnet access list in `7mSn5Mo…` is empty. In LiteSVM, a random keypair verified a real report.
   - Verification costs **165,818 CU** and checks 6 signatures from a 16-operator DON.
   - It returns a 288-byte ABI `ReportDataV3`.
   - **The verifier ignores `expiresAt`** relative to the clock. A report verified fine one day after expiry in LiteSVM.
   - Billing is by subscription with no public mainnet price. Self-service accounts are limited to 10 REST requests/s and 20 WebSocket connections. **Redistribution via proxy is prohibited.**

## 1. Pyth on Solana after the router migration

### 1.1 Programs (mainnet, probed by `tools/probe_programs.py` → `fixtures/program_probe.json`)

| Role | Program | Last deploy (slot / UTC) | Upgrade authority |
|---|---|---|---|
| Receiver, **Core** | `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` | 327,047,637 / 2025-03-16 02:45 | `6oXTdojyfDS8m5VtTaYB9xRCxpKGSvKJFndLUPV3V3wT` |
| Receiver, **Pro-compatible** | `rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp` | 417,825,260 / 2026-05-05 20:55 | same |
| Push oracle, Core | `pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT` | 261,073,328 / 2024-04-19 16:11 | same |
| Push oracle, Pro-compatible | `pyt2F414BA6dPttK6RddPZUdHfapoBN24GL5wbrPCou` | 417,825,281 / 2026-05-05 20:55 | same |
| Wormhole receiver, Core | `HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ` | **441,901,675 / 2026-08-26 16:00** (migration) | same |
| Wormhole receiver, Pro-compatible | `HDw2E7P8X1SkCyjvoGsfBGAVUutKcj874bXjHrpVYrVL` | 417,825,233 / 2026-05-05 20:55 | same |
| Pyth Pro (Lazer) verifier | `pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt` | 330,575,503 / 2025-04-01 10:30 | same |

- The IDs come from `target_chains/solana/pyth_solana_receiver_sdk/src/lib.rs` (the `pro-compatible` feature switches the ID) and `sdk/js/pyth_solana_receiver/src/address.ts`.
- **All seven Pyth programs share one upgrade authority.**

**Receiver Config PDAs** (`["config"]`): `DaWUKXCy…` for Core and `H3R4M45f…` for Pro-compatible. Both hold:
- `wormhole` = their respective Wormhole receiver;
- one data source: chain **26**, emitter `0x507974686e6574…` (ASCII "PythnetPythnet…");
- `single_update_fee_in_lamports = 0`;
- `minimum_signatures = 3`.

**Guardian set** (`["GuardianSet", 1u32 BE]` under each Wormhole receiver; `8d9szTd1…` for Core, `59LY6jV5…` for Pro-compatible):
- Both have index **1** with the same **5 keys**: `41534bb1…`, `6502987b…`, `44a3e8f6…`, `13edc776…`, `3af08885…`.
- `expiration_time = 0`, and the bridge configs have a TTL of 86,400 s.
- The last two keys differ from the `_PYTH_INITIAL_MULTISIG_SET_PROD` constant in the migration commit (`8b187ddf65`, `core-bridge/src/legacy/processor/initialize.rs`). So **one router-set rotation (0 → 1) has already happened**.
- Migration mechanics (commits `bc8ce8c4bc`, `349462f172`, reverted cleanup `9e1e87302f`): upgrade the bridge, close the legacy Wormhole guardian sets, re-run `initialize` with the Pyth multisig.
- Quorum change: commit `2b8acc8feb`, `programs/core-bridge/src/utils/mod.rs`, `quorum(n) = n/2 + 1`.

### 1.2 `PriceUpdateV2` layout (proven on 12 mainnet accounts)

Sources:
- `target_chains/solana/pyth_solana_receiver_sdk/src/price_update.rs` (struct, `LEN = 134`, `VerificationLevel`);
- `pythnet/pythnet_sdk/src/messages.rs` (`PriceFeedMessage` field order).

| Offset | Bytes | Field |
|---|---|---|
| 0 | 8 | Anchor discriminator `sha256("account:PriceUpdateV2")[..8]` = `22 f1 23 63 9d 7e f4 cd` |
| 8 | 32 | `write_authority`: the push-feed PDA itself for push accounts, or the poster's key |
| 40 | 1 | `verification_level` Borsh tag: **0 = `Partial`, 1 = `Full`** |
| 41 | 1 | `num_signatures`: **present only when the tag is 0** |
| 41 (Full) / 42 (Partial) | 84 | `PriceFeedMessage` (LE): `feed_id[32]`, `price i64`, `conf u64`, `exponent i32`, `publish_time i64`, **`prev_publish_time i64`**, `ema_price i64`, `ema_conf u64` |
| +84 | 8 | **`posted_slot u64`** (the `Clock::slot` at posting) |

- The account is allocated with 134 bytes.
- **A Full account uses 133 of them and has one trailing zero byte. Every field after the tag shifts by one byte between variants**, so never read at fixed offsets.
- The push-feed account is **owned by the receiver**, not the push-oracle program.

**Proof of the layout:**
- `fixtures/*.snap{1,2}.b64` are raw account bytes. The `.json` files are the independent Python decode (`tools/pyth_layout.py`).
- `decoder/` (Rust) parses them, and `cargo test` asserts:
  - field-for-field equality with the Python decode;
  - byte-exact round-trip;
  - owner, write-authority and feed checks.
- `cargo test --features official-sdk` also deserializes every fixture with Pyth's own `pyth-solana-receiver-sdk = 2.0.0` (resolved with `anchor-lang 1.2.2`). The results are identical, including a synthetic `Partial{3}` account.

**Feed IDs and push-feed PDAs**
- PDA seeds are `[shard_id u16 LE, feed_id]` under the push program, shard 0 (`programs/pyth-push-oracle/src/lib.rs`, struct `UpdatePriceFeed`).
- Feed IDs are the `hermes_id` values from `https://pyth.dourolabs.app/v1/symbols`.

| Feed | Feed ID | Core push account | Pro-compatible push account |
|---|---|---|---|
| BTC/USD | `e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43` | `4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo` | `APgzQGGdv2qCgBkX6aHVkrGePtBVDDg68GiqaM7rmtf5` |
| ETH/USD | `ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace` | `42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC` | `7odryi4WfoMFHtv2eubdMgP1pqQMmdiXSK1N2tqZ2nRH` |
| SOL/USD | `ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d` | `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE` | `7AviUf9nL62mcxNbQGKm4nKDQnPjswo6c5MX4D57HmyE` |

### 1.3 How a Full update is posted today (instructions, transactions, CU)

| Path | Instructions | Transactions | CU (measured) | Wire size | Level recorded |
|---|---|---|---|---|---|
| **A. `rec2HHDD.post_update_atomic(vaa, merkle_update)`** | 1 (+ compute budget) | **1** | **99,274** (first post); 96,661 when the account is re-used | **1,079 B** (legacy OK) | **Full** (LiteSVM, mainnet bytecode) |
| B. Encoded VAA → `rec5EKMG.post_update` | system create + init 1,251 + write 1,316 + **verify 81,725** + post 32,444 (28,755 when re-used) + close 1,193 | **1** | **~118K** | **1,322 B** (needs v1 or an ALT) | **Full** (LiteSVM; mainnet pusher tx `33xsi5BB…`: identical per-instruction CU) |
| C. `rec5EKMG.post_update_atomic` | 1 | 1 | 112,867–115,876 on mainnet, 114,851 in LiteSVM | 1,079 B | **Partial{3}**, rejected by our guard |
| D. Push oracle `update_price_feed` (B plus a CPI) | as B | 1 for up to 7 feeds (v1, 3,822 B) | 45.9K per feed that updates; 10–15K per no-op | v1 only | Full (in the push account) |

Sources:
- `fixtures/post_path_transactions.json`;
- `tools/inspect_tx.py` on mainnet transactions:
  - `33xsi5BB…` (one push feed);
  - `H8DEw6YW…` (7 push feeds);
  - `4Bty1EgM…` (an atomic Partial post by program `HnJBHN…`);
- `fixtures/replay_results.txt` (`replay/`).

Gotchas found by executing the bytecode:
- **The price-update account must sign every post.** The receiver uses Anchor `init_if_needed` on a keypair account. Re-posting without the account's signature fails with `ConstraintSigner` (2002). A different `write_authority` fails with `WrongWriteAuthority` (6012). A prover keeps one keypair account and re-uses it, so it pays rent once (~0.0018 SOL) and there are no per-proof account creations.
- **Two-signature VAAs are rejected**: `InsufficientGuardianSignatures` (6015) on the atomic path, and `NoQuorum` (6515) on the encoded-VAA path.
- **The encoded-VAA account must be created at `46 + vaa_len` bytes** (`EncodedVaa::VAA_START = 8 + 34 + 4`), owned by the Wormhole receiver. Closing it in the same transaction refunds its rent.
- **A router VAA is ~292 bytes**: 3 × 66-byte signatures plus a 51-byte body plus the 37-byte `AUWV` Merkle-root payload. The Merkle proof has 12 levels (240 B). The message is 85 B.
- **Latency from publish to on-chain** is ~2 s for the 5 s pusher (fixture ages) and 3–4 s for `HnJBHN…`'s atomic posts (23 samples). "Seconds", not "same slot", is the right claim.

### 1.4 Which crate to use

- **Reading on-chain:** use your own zero-dependency parser, `decoder/src/price_update.rs` (~130 lines), in `crates/airbag_guard`. Reasons:
  - It does not tie the Airbag programs to Pyth's Anchor version.
  - It accepts **both** receivers. `Account<'info, PriceUpdateV2>` from the SDK hard-codes one owner at compile time, via the `pro-compatible` feature.
- **Cross-check in CI** with `pyth-solana-receiver-sdk = "=2.0.0"`:
  - published on crates.io 2026-06-15;
  - depends on `anchor-lang ^1.0.2` and `pythnet-sdk ^3.0.0`;
  - compiles with anchor-lang 1.2.2 and Rust 1.96 (verified here).
  - 1.2.0, 1.1.0 and earlier pin anchor-lang 0.31/0.32. Avoid them with Anchor 1.x.
- **Off-chain verification of archived payloads:** `decoder/src/wire.rs` (`k256` + `sha3`). It recovers the router signers, checks quorum, emitter and Merkle path, then parses the message. It can compile to WebAssembly for the Verify page.

## 2. Mainnet fixtures and update cadence

Fixtures were written by `tools/fetch_push_feeds.py`:
- two snapshots **72.0 s apart** (23:27:49 and 23:29:01 UTC), with polling every 3 s in between;
- raw base64 in `*.b64`, decoded data in `*.json`;
- the cadence log in `fixtures/push_cadence.json`;
- 1,000-signature histories in `fixtures/push_history.json`. These count every transaction that touches the account, including read-only users, so they are only reliable for the Pro-compatible accounts, which have few readers.

Values are price ± conf, with conf in basis points (bps) of price.

| Feed | Program | Snap 1 | Snap 2 | Cadence observed |
|---|---|---|---|---|
| BTC/USD | Core | 62,146.83 ± 6.45 bps, published 20:51:41, **age 9,368 s** | unchanged | **stale (not sponsored on Solana)** |
| ETH/USD | Core | 1,821.37 ± 8.25 bps, published 11-17 13:00:48, **age 210,421 s** | unchanged | **stale (not sponsored)** |
| SOL/USD | Core | 72.9735 ± 4.27 bps, age 43 s | 73.0819 ± 3.90 bps, age 11 s | 51–53 s (sponsored: 60 s / 0.5%) |
| BTC/USD | Pro-compatible | 61,877.85 ± 7.03 bps, age 2 s | 61,953.78 ± 5.35 bps, age 4 s | **every 5 s** (15 updates in 72 s; publish_time ≡ 2 mod 5) |
| ETH/USD | Pro-compatible | 1,752.69 ± 8.44 bps, age 232 s | 1,752.12 ± 8.63 bps, age 49 s | 70–277 s (median 70 s over 34 h) |
| SOL/USD | Pro-compatible | 72.9942 ± 4.09 bps, age 2 s | 73.2044 ± 8.22 bps, age 4 s | **every 5 s** |

- Every snapshot is `Full`. Each has `prev_publish_time = publish_time − 1` and exponent −8.
- **The sponsored list comes from the docs page data** (`docs.pyth.network/price-feeds/core/push-feeds/solana`, embedded JSON):
  - "Solana mainnet" has 37 feeds, including SOL/USD and USDC/USD but **no BTC/USD or ETH/USD**;
  - "Fogo mainnet" lists BTC/ETH/SOL/USDC at the same addresses.
- Pyth's sponsored-feeds disclaimer says: "reserve the right to modify or discontinue Sponsored Feeds at any time without prior notice", with no frequency guarantee.

## 3. Hermes, Benchmarks and Pyth Pro (access in Nov 2026)

**Hermes**
- **Key required.** One unauthenticated `GET https://hermes.pyth.network/v2/updates/price/latest?ids[]=BTC,ETH,SOL` returned `401 unauthorized` (`fixtures/hermes_unauthenticated_probe.txt`). No account was created.
- **How the key is passed:** Pyth's upgrade page says "Hermes now requires a Pyth API Key", sent as `Authorization: Bearer <key>`. It names endpoints `https://pyth.dourolabs.app/hermes` and `hermes.pyth.network`.
  - The open-source Hermes also parses an `ACCESS_TOKEN` query parameter (`apps/hermes/server/src/api/token.rs`).
  - The timestamp-endpoint docs say "access tokens are not accepted". Treat the query parameter as unsupported on production until confirmed.
- **Endpoints** (the routes in `apps/hermes/server/src/api.rs`):
  - `/v2/updates/price/latest`;
  - `/v2/updates/price/{publish_time}`: the first update at or after t; old timestamps search at most 5 minutes; 404 if the time is too recent;
  - `/v2/updates/price/stream` (**server-sent events, SSE**);
  - `/ws` (WebSocket);
  - `/v2/updates/twap/{window}/latest`;
  - `/v2/price_feeds`.
- **Not published:** rate limits, and which plan includes SSE.
- **Self-hosting will not work.** The open-source Hermes still consumes Pythnet and a Wormhole spy (`config/pythnet.rs`, `config/wormhole.rs`). After the migration, data comes from the Pyth Pro routers. (Inference.)

**Plans** (`app.pyth.com/plans`)

| Plan | Price | Includes | Redistribution |
|---|---|---|---|
| Free | $0 | **No Pyth API access**; Terminal view only; 10 s updates | "No redistribution rights" |
| Starter | $500/mo | API key, all crypto symbols, up to 1 s, "Full historical data" | **"No redistribution rights"**, display rights only |
| Pro | from $2,500/mo | Up to 50 ms, all asset classes | "Display and non-display rights", "**Limited** redistribution rights" |

- The upgrade page says "a free trial is included". The plans page does not mention a trial.

**Benchmarks** (`fixtures/benchmarks_unauthenticated_probe.txt`)
- `GET benchmarks.pyth.network/v1/updates/price/{t}` (signed historical updates) returns **401**.
- `GET /v1/shims/tradingview/history` (1-minute bars) returns **404**, and `/docs` returns 404.
- **There are no free historical 1-minute or signed updates.** The calibration notebook needs another source:
  - exchange 1-minute klines, which the red team already used;
  - the Chainlink candlestick API (`priceapi.dataengine.chain.link/api/v1/history`), which needs credentials;
  - Hermes Starter, under its "Full historical data".

**Pyth Pro (formerly Lazer)**
- WebSockets at `wss://pyth-lazer-{0,1,2}.dourolabs.app/v1/stream`, with channels `real_time` and `fixed_rate@{50,200,1000}ms`.
- The `solana` output format is Ed25519-signed and verified by `pytd2yyk…`. Jupiter Forecast does this at about 32K CU plus a fee (research brief).
- This is a different trust root from Core, and the plan it needs is unclear. It was not pursued.

## 4. Chainlink Data Streams on Solana

| Item | Value | Source |
|---|---|---|
| Verifier program | `Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c`. Last deploy 2024-12-10 (slot 306,675,177); upgrade authority `AAL4q1SZddd2SzdSa5ZBGDPHxRcoZE5RB7kNytK2edAD` | `program_probe.json` |
| Instruction | Anchor `verify` (`85a18d3078c65896` = `sha256("global:verify")[..8]`) + `Vec<u8>` holding the **Snappy-compressed** signed report | mainnet tx `F7t8WvTL…` (Forecast resolve), `fixtures/chainlink_verify_example.json` |
| Accounts | `verifier_account` = PDA `["verifier"]` = `HJR45sRiFdGncL69HVzRK4HLS2SXcVW3KeTPkp2aFmWC` (167,032 B); `access_controller` = `7mSn5MoBjyRLKoJShgkep8J17ueGG8rYioVAiSg5YWMF`; `user` (signer); `config_account` = PDA `[report_context[0]]` = `DvhXV68Y…`. All read-only except the signer, and the config PDA does not need to exist | derived + matched on mainnet |
| Signed report | ABI `(bytes32[3] reportContext, bytes reportBlob, bytes32[] rawRs, bytes32[] rawSs, bytes32 rawVs)`. Example: 992 B uncompressed, 610 B compressed, **6 signatures** | decoded |
| Return data | `get_return_data()` from Gt9S41 is the 288-byte ABI **ReportDataV3**: `feedId`, `validFromTimestamp`, `observationsTimestamp`, `nativeFee`, `linkFee`, `expiresAt`, `price` (int192, **18 decimals**), `bid`, `ask` | `docs.chain.link/data-streams/reference/report-schema-v3` + LiteSVM |
| CU | **165,818–165,820** for verify; Forecast's whole resolve was 187,441 | mainnet logs + LiteSVM |
| Who may verify | **Anyone today.** The access controller's list is empty (an Anchor `AccessController`, owner `AAL4q1SZ…`). A random keypair verified in LiteSVM | decoded + `replay/tests/chainlink.rs` |
| Expiry | `expiresAt = observations + 30 days`, but the verifier **does not check it against the clock**. Verify still succeeded at expiresAt + 1 day | `chainlink_verify_clock_sensitivity` |
| Stream IDs (v3, "RefPrice-DS-Premium-Global-003", 16 operators, 18 decimals, live) | BTC/USD `0x00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8`; ETH/USD `0x000362205e10b3a147d02792eccee483dca6c7b44ecce7012cb8c6e0b68b3ae9`; SOL/USD `0x0003b778d3f6b2ac4991302b89cb313f99a42467d6c9c5f96f57c29c0d2bc24f` | data embedded in `docs.chain.link/data-streams/crypto-streams`; BTC also in tx `F7t8WvTL…` |
| Rust crates | `chainlink_solana_data_streams` (git `smartcontractkit/chainlink-data-streams-solana`) and `chainlink-data-streams-report = "1.0.3"`. The docs example pins **anchor-lang 0.31.0**. Decoding the 288 bytes by hand is trivial and avoids that coupling | Solana on-chain tutorial |
| Access | Self-serve sign-up at app.chain.link with HMAC credentials (`Authorization` = user UUID, `X-Authorization-Timestamp`, `X-Authorization-Signature-SHA256`). REST at `api.dataengine.chain.link` (`/api/v1/reports?feedID&timestamp`, `/latest`, `/bulk`, `/page`); WebSocket at `ws.dataengine.chain.link/api/v1/ws` | `data-streams/llms-full.txt` |
| Limits | Self-service: **20 concurrent WebSocket connections and 10 requests/s per REST endpoint** | rate-limits page |
| Pricing | "subscription-based ... Contact us to learn more about Mainnet pricing"; pay-per-verification is deprecated. **No public price** | `data-streams/billing` |
| Terms | "**Proxying ... to share or redistribute data to a wider audience ... is strictly prohibited**" | rate-limits page |

**Doc discrepancy.** The tutorial says the config PDA is seeded with "the feed ID (first 32 bytes of the uncompressed signed report)". The first 32 bytes are actually `reportContext[0]` (the config digest). Deriving from the digest reproduces the mainnet account; deriving from the feed ID gives `GoPajp…`, which is wrong.

## 5. Recommendations

### 5a. `prove_touch`: accounts and every check

**Instruction:** `prove_touch(rule: u8, chainlink_report: Option<Vec<u8>>)`. It never takes a price, time or outcome argument.

| # | Account | Constraint |
|---|---|---|
| 1 | `prover` (signer, mut) | Pays fees. Bounty recipient, unless account 5 has a non-PDA `write_authority` (then the bounty goes there, so copying someone else's posted proof earns nothing) |
| 2 | `config` | PDA `["config"]`. Holds `receivers = [rec5EKMG…, rec2HHDD…]` (timelocked), the policy constants, and the pause flags. Pause never blocks payouts |
| 3 | `asset` / tables | Per asset: Pyth feed ID, Chainlink stream ID, size threshold. **The feed comes from here, never from the instruction** |
| 4 | `rung` | asset, direction, `barrier_e8`, T, status |
| 5 | `price_update_a` (UncheckedAccount) | Rules a and b. Can be any poster's account **or a push-feed account** (it is also a valid Full PriceUpdateV2) |
| 6 | `price_update_b` (UncheckedAccount, optional) | Rule b |
| 7–11 | Rule c only: `chainlink_verifier_program` (== `Gt9S41…`), `verifier_account` (== PDA `["verifier"]`), `access_controller` (== pinned `7mSn5Mo…`), `cl_config_account` (passed through, checked by the verifier), and `cl_user` = **our PDA `["cl_user"]`, signing via `invoke_signed`** | Makes Chainlink access one allowlistable address if they ever populate the list |
| … | `remaining_accounts`: claims to pay, as (Claim PDA, owner token account) pairs | Batch |

**Per print** (`decoder/src/guard.rs::accept_print`, `check_touch_single`, `check_touch_pair`, tested against real fixtures and mutations):
1. `owner ∈ config.receivers`. This rejects the push-oracle program as owner (a common mistake) and any look-alike account.
2. `data.len() >= 133` and `data[0..8] == 22f123639d7ef4cd`.
3. `data[40] == 1` (**Full**). Reject `Partial{n}` for every n. Atomic posts on rec5EKMG are `Partial{3}` today. If Pyth redeploys rec5EKMG with the majority quorum, those posts become Full automatically.
4. `feed_id == asset.pyth_feed_id`.
5. Window: `claim.t0 + 30 ≤ publish_time ≤ rung.T`, and `now ≤ T + 3600 (+ pause extension)`.
6. Future guard: `publish_time ≤ now + 30`.
7. Price check: `price > 0`, then an exact i128 comparison `price × 10^(exp+8)` against `barrier_e8` (Down: ≤, Up: ≥; equality counts). Reject overflow.
8. Confidence cap. Rule a: `conf × 10,000 ≤ 25 × price` (0.25%). Rule b: `≤ 200 × price` for each print.
9. Optional conservative mode `price ± k·conf` through the barrier. Implemented with k = 0 by default, because k > 0 moves the trigger exactly when conf widens in a wick (red-team point).
10. Rule b: two prints that each pass 1–8, with `1 ≤ |Δpublish_time| ≤ 10 s`. A single account passed twice fails because Δ = 0. Pyth Core is 1 Hz, so the two prints are always two different VAAs.
    - **Both prints are signed by the same router quorum.** Rule b protects against a one-tick outlier, not a router compromise. Only rule c is an independent signer set.
11. Rule c: CPI `verify`, then require `get_return_data()` to come from `Gt9S41…`. Decode the 288 bytes, then check:
    - `feedId == asset.chainlink_stream_id`;
    - `observationsTimestamp` in `[t0 + 30, T]`;
    - **check time yourself, because the verifier does not**;
    - `price × 10^-18` against the barrier;
    - `(ask − bid) / price ≤ cap`.
12. Size rule: claims with `X > threshold` need rule b or c.
13. **Replay and double-pay:**
    - A claim moves `Open → Paid` once, inside the same instruction, before the transfer. A duplicate claim account in the batch sees `Paid` and is skipped.
    - The same print may pay many claims, which is intended.
    - Store `(rule, feed, publish_time, price, posted_slot, source account)` in the claim and emit an event. The transaction signature is the proof link.

**Prover recipe** (keeper or stranger): fetch the update (Hermes, or the ledger archive) → `rec2HHDD.post_update_atomic` into a re-used keypair account → `prove_touch` + payouts.
- **Transaction layout:** post + prove in **one v1 transaction** (or v0 + ALT), or two transactions back to back.
- **CU:** ~99K post + ~10K validation (to be measured once the Solana build tools for programs, `cargo-build-sbf`, are available) + ~6–10K per payout.
- **Cheapest of all:** if a push account currently shows the touch, `prove_touch` reads it directly with no post. This only lasts until the next push (5 s or 60 s).

### 5b. Checkpoint settlement: crossing rule and equivocation

**Primary rule (needs per-second data, i.e. Hermes):**
- Pyth's own crossing rule (`pythnet_sdk/src/messages.rs` doc on `prev_publish_time`): a print fixes t_k iff `prev_publish_time < t_k ≤ publish_time`. Use strict `<`, which rejects `prev == publish` messages.
- Add `publish_time − t_k ≤ max_lag` (10 s) and `conf ≤ 1%`.
- Under the routers this picks the print with `publish_time == t_k`. Implemented in `guard::check_checkpoint`.

**Free fallback (no Hermes):** "**earliest valid print with `t_k ≤ publish_time ≤ t_k + max_lag`**". Implemented in `guard::check_checkpoint_at_or_after`.
- `record_checkpoint` writes the first valid one.
- During a **10-minute challenge window** anyone may replace it with a strictly earlier valid print (`guard::supersedes`).
- When the exact-second print exists it is the earliest, so this rule reduces to the primary rule.
- With the 5 s Pro-compatible pusher the lag is ≤ 5 s. With SOL's 60 s sponsor it can be up to 60 s.
- Recommendation: adopt this as **the** rule, with the strict rule as its special case.

**Equivocation:**
- Record `(publish_time, prev_publish_time, price, conf, exponent, posted_slot, source)` for each checkpoint.
- `challenge_checkpoint` accepts another valid print **with the same `publish_time`** and any other field different (`guard::equivocates`). That checkpoint is then **voided**. Its Chainlink replacement is the report with `observationsTimestamp == t_k` (or the first within max_lag).
- Pyth Core emits one root per second (VAA sequence = 20 × ts), so two different signed messages for one (feed, second) mean a router-quorum fault. None were seen: 173 messages, 162 keys, 10 seen twice, all identical.
- `PriceUpdateV2` does not store the VAA sequence. Equivocation is detectable only through message content, which is the part that matters.

**Settlement:**
- After T + 60 s + 10 min with at least 3 non-void checkpoints: take the **lower median**. Equality counts as "≤ B" (`guard::settle_below`). Every checkpoint must share one exponent (true for BTC/ETH/SOL).
- After 72 h: the median of at least 3, else the first valid print after T + 60 s.

### 5c. The public archive: what to store so anyone can prove a touch later

**Store, per print we use or observe:**
1. **VAA bytes** (with its guardian-set index).
2. **MerklePriceUpdate**: message (85 B) and proof (12 × 20 B).
3. Parsed fields.
4. The **Solana transaction signature and slot** where it was posted, plus the `PriceUpdateV2` address and bytes.
5. A snapshot of the **router set at that index** (5 keys, from account `8d9szTd1…`).
6. For Chainlink: the compressed and uncompressed report, the stream ID and the verify transaction signature.

Index everything by `(feed, publish_time)`. Optionally commit a daily Merkle root of the archive on-chain for tamper evidence.

**Verify recipe** (anyone, offline): `decoder/src/wire.rs::verify_archived_print` checks:
- `keccak256(keccak256(body))`;
- recovery of 3 secp256k1 signers in strictly increasing index order;
- membership in set 1;
- emitter chain 26 and the emitter bytes;
- the Merkle path to the `AUWV` root;
- then parses the message.

It passed on two mainnet payloads and caught four kinds of tampering.

**Re-posting on-chain later:**
- Guardian set 1 has `expiration_time = 0`, so archived VAAs stay postable **until the next router-set rotation plus the 86,400 s TTL**.
- The `T + 1 h` proof window fits easily.
- Archive the key set anyway, because rotations do happen (one already has).

**Legal:**
- Starter has **no redistribution rights**, and Chainlink prohibits proxy redistribution.
- Default archive = an **index of on-chain posts**: signatures, slots and accounts. Bytes are re-derivable from any archival RPC, because every post's payload is in its instruction data.
- Mirror raw Hermes payloads only after Pyth agrees in writing.
- This spike's own fixtures (two Pyth payloads, one Chainlink report) were extracted from public mainnet transactions. Confirm Pyth question 2 and Chainlink question 6 before the repo is made public with them.

### 5d. Fallbacks if Hermes is unavailable

| Source | Cost | BTC | SOL | ETH | Latency to on-chain | Good for |
|---|---|---|---|---|---|---|
| Hermes Starter (+ SSE) | $500/mo or trial | 1 s | 1 s | 1 s | ~2–4 s | everything; exact-second checkpoints |
| **Ledger archive** (re-post others' VAAs via path A or B) | free | ~5 s median (pusher + `HnJBHN…` atomic posts) | ~5 s | **sparse (70–277 s)** | publish + 2–4 s, then our repost | touch proofs (≥ ~5 s wicks); fallback checkpoints (≤ 5 s lag) |
| Push accounts read directly | free | 5 s (Pro-compatible, third party) | 5 s (Pro-compatible) / ~60 s (Core sponsored) | 70–277 s | none (already posted) | the cheapest touch proof, if a bot watches |
| Chainlink Data Streams | subscription (price unknown) | ~1 s reports (unverified, Chainlink Q4) | ~1 s | ~1 s | API + ~166K CU | independent confirmation (rule c), voided checkpoints |
| Pyth Pro (Lazer) | paid | ms | ms | ms | <1 s | not pursued (different verifier, fee) |

Verdict:
- **For SOL and BTC, free sources can support both touch proofs and fallback-rule settlement today, at ~5 s granularity.**
  - The weakness is dependency on unidentified third-party pushers. They could stop.
  - Wicks shorter than ~5 s are missed. Pyth Core itself is only 1 Hz.
- **ETH is not covered for free.** Either buy Hermes or ship ETH later.
- Recommendation:
  - Launch on free sources + Chainlink, but **ask Pyth for a hackathon key** and budget Starter for the event month.
  - Keep `archivist-prover` able to switch sources: Hermes SSE, then ledger scrape, then push-account watch.
  - Alarm when no Full print for the feed has landed in 15 s.

### 5e. CU and size budget, measured (replaces "Pyth Full post: 1–2 transactions (measure)" in PLAN.md)

| Step | CU | Notes |
|---|---|---|
| Pyth Full post, rec2HHDD atomic | 99,274 (96,661 when re-used) | 1,079 B legacy transaction |
| Pyth Full post, encoded VAA on rec5EKMG | ~118,200 | 1,322 B; needs v1 or an ALT |
| Chainlink verify | 165,818 | 932 B transaction for verify alone |
| Read and validate one PriceUpdateV2 | not measured (estimate < 10K) | needs `cargo-build-sbf` (not installed) |

## 6. Open questions

### Pyth
1. Can we get a **hackathon or trial API key** (the upgrade page mentions a free trial)? How long does it last, and does it include `/v2/updates/price/stream` (SSE) and `/v2/updates/price/{t}`?
2. **Redistribution.** Under Starter's "No redistribution rights", may we publish:
   - (a) the VAA + Merkle payloads behind prints we used for payouts or settlement;
   - (b) payloads extracted from public Solana transactions;
   - (c) only transaction signatures?
   We want a public verification archive.
3. Will **rec5EKMG be redeployed with the majority quorum**, so that `post_update_atomic` records Full? If so, when? Is **rec2HHDD a supported long-term target for Core data**, with the same guarantees?
4. Will **BTC/USD and ETH/USD be sponsored on Solana Core**? (Today they are listed for Fogo only, and the Solana Core accounts are hours to days stale.) Who runs the 5 s Pro-compatible BTC/SOL pusher (fee payer `9F6ApEtz…`), and is it a commitment?
5. Is it guaranteed that Core emits **exactly one update per feed per second**, with `prev_publish_time` = the previous second? (We observed `sequence = 20 × ts`.) Can two different quorum-signed messages exist for the same (feed, publish_time), for example different router subsets signing different roots? How should consumers treat that?
6. What is the **router-set rotation policy** and notification channel? Set 1 already differs from the migration constant. Old VAAs become unpostable 24 h after a rotation.
7. What are Hermes **rate limits**, and the expected delay before `/v2/updates/price/{t}` stops returning 404 "too recent"?
8. Is the `ACCESS_TOKEN` query parameter accepted in production, for a browser Verify page, or should we proxy?
9. Is there any free or academic access to **historical 1-minute data** for calibration? (Benchmarks returns 401 and the TradingView shim returns 404.)
10. Is the shared upgrade authority `6oXTdojy…` for all Pyth Solana programs a multisig with a timelock? Can integrators get advance notice of upgrades?
11. Pyth Pro on Solana (`pytd2yyk…`): what is the per-verification fee, and does Starter allow `solana`-format signed payloads at `fixed_rate@1000ms`?

### Chainlink
1. What is **mainnet subscription pricing** for 3 crypto streams (BTC/ETH/SOL v3)? Is there a hackathon or startup tier?
2. Will **on-chain verification stay open to any signer**? The access list in `7mSn5Mo…` is empty today. If it gets populated, can our PDA be allowlisted?
3. Which **mainnet verifier and access controller** should we use? The docs page lists devnet only; we used `Gt9S41…` and `7mSn5Mo…` from Forecast's transactions.
4. What is the **report cadence**? Is it one report per second with `validFrom == observations`? For `/api/v1/reports?timestamp=t`, is the report exactly at t or the first after?
5. Do old reports stay verifiable after a **DON config (digest) rotation**? The verifier ignores `expiresAt`. How long are old config digests kept in `HJR45s…`?
6. **Redistribution.** May we publish signed reports that we already verified on-chain (they are public in transaction data)?
7. Does the subscription include **candlestick history** (`priceapi.dataengine.chain.link/api/v1/history`, 1-minute) for calibration, and how far back does it go?
8. Please confirm the docs error: the config PDA seed is `reportContext[0]` (config digest), not the feed ID.

## 7. Recommended changes to PLAN.md

1. **Trigger (a)**:
   - Owners must be **{rec5EKMG, rec2HHDD}**.
   - "Full-verified" stays, with a note: provers post via **rec2HHDD `post_update_atomic`** (Full, 1 instruction, ~99K CU) or the encoded-VAA path on rec5EKMG (Full, 1 v1 transaction, ~118K CU).
   - **Never rec5EKMG atomic, which records `Partial{3}`.**
2. **CU table**: replace "Pyth Full post: 1–2 transactions (measure)" with the measured rows in 5e. Single-transaction post + prove + payouts needs **v1 transactions or v0 + ALT**.
3. **Capital plan and sunk costs**: "unless the free sponsored push feeds are enough" no longer holds for BTC/ETH; only SOL is sponsored.
   - Keep Hermes Starter ($500) budgeted, or a Pyth hackathon key.
   - Add Chainlink as "subscription, price TBD".
4. **Settlement rule**: adopt the "earliest valid print at or after t_k, challengeable for 10 min" rule. It equals the crossing rule when per-second data exists.
   - Define **equivocation** as two valid prints with the same `publish_time` and different content.
   - Use lower-median and max-lag 10 s.
5. **Archive**: change "streams Hermes … into a public payload archive" to "**an index of on-chain posts** (signatures and slots; bytes re-derivable from the ledger) + an offline verifier". Mirror raw payloads only with Pyth's written permission.
6. **Calibration data**: Pyth has no free 1-minute history (Benchmarks returns 401/404). Use exchange 1-minute klines (as the red team did) and label them clearly. Optionally check against Chainlink candlesticks.
7. **Honest claims**:
   - "Pyth Core is 1 Hz; touches are observed at 1 s granularity; publish → on-chain ≈ 2–4 s".
   - "Rule b is not independent of Pyth's routers; rule c is".
8. **Safety, dependency guards**:
   - All Pyth programs share one upgrade key, `6oXTdojy…`.
   - The Chainlink verifier and its access controller share `AAL4q1SZ…`.
   - Pin the ProgramData slots: rec5EKMG 327,047,637; rec2HHDD 417,825,260; HDwcJ 441,901,675; HDw2E7 417,825,233; Gt9S41 306,675,177.
   - Treat a change as a re-allowlist event; the proof window extends meanwhile.
9. **P0 exit for oracles: done.** Measured Full post paths, verification levels and Chainlink verify CU, all with mainnet bytecode on the host.
   - Remaining: measure `prove_touch` validation CU once `cargo-build-sbf` is available; it is not installable in this environment.

## 8. Reproduce

```bash
cd spikes/oracles/tools
python3 probe_programs.py > ../fixtures/program_probe.json      # programs, configs, router set
python3 fetch_push_feeds.py 72 3                                 # 2 snapshots 72 s apart + cadence log
python3 push_history.py 1000 6 > ../fixtures/push_history.json
python3 census_verification_levels.py > ../fixtures/verification_level_census.json
python3 scan_chain_archive.py 150                                # ledger archive density + archived payloads
python3 inspect_tx.py <signature>...                             # per-instruction CU of any tx
python3 dump_for_replay.py                                       # mainnet ELF + accounts -> ../replay/state

cd ../decoder && cargo test                                      # layout + guard + offline payload verification
cargo test --features official-sdk                               # cross-check vs pyth-solana-receiver-sdk 2.0.0
cargo run -- ../fixtures/sol_usd.core.snap1.b64                  # decode
cargo run -- verify-payload ../fixtures/archived_payload.btc_usd.json

cd ../replay && cargo test -- --nocapture --test-threads=1       # LiteSVM 0.16.0 replay (Pyth + Chainlink)
```

- **Toolchain:** Rust 1.96. The replay pins `litesvm = "=0.16.0"` because 0.17 and later pull agave crates that need Rust ≥ 1.97.1. Cargo's MSRV-aware resolver selects agave 4.2.2.
- **Data:** the dumped `.so` files are git-ignored and are regenerated by `dump_for_replay.py`. Their hashes are in `replay/state/manifest.json`.
