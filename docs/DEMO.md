# Running the Airbag demo locally

Status 2026-11-25, **[pre-launch]**. Everything below runs on your machine. Nothing is sent to devnet or mainnet, and no real funds are involved. All keys are throwaway files under git-ignored paths. The only network access is optional: one read of the public mainnet RPC when the localnet oracle starts, to take today's BTC/SOL prices as its starting point. `--offline` skips it.

There are two ways to see it:

| | what you run | needs | time |
|---|---|---|---|
| **A. Replay of a real wick** | `scripts/demo/replay.sh` | Rust (first run builds the VM bridge) | ~3 min once, then < 1 s |
| **B. Full local demo** | `scripts/demo/run.sh --fresh` | Agave (`solana-test-validator`), Node, pnpm | ~14 min |

---

## 0. One-time setup

Tested on macOS arm64 with:
- Agave CLI 4.1.2 (`solana-test-validator`, `cargo-build-sbf` 4.1.0 with platform-tools v1.54);
- Node 26 (≥ 22.13 works) and pnpm 11;
- host Rust 1.96.

```bash
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
cd <repo>
pnpm install
# the deploy build of the three programs, if target/deploy/*.so is missing (docs/SBF_BUILD.md §2):
PT=$HOME/.cache/solana/v1.54/platform-tools
for p in airbag_rungs airbag_vault airbag_claims; do
  PATH="$PT/rust/bin:$PATH" RUSTC=$PT/rust/bin/rustc cargo-build-sbf --no-rustup-override --manifest-path programs/$p/Cargo.toml
done
scripts/localnet/build.sh       # SDK (+WASM), keepers, indexer, CLI; airbag_rungs with the devnet feature (~45 s)
```

---

## A. `scripts/demo/replay.sh`: prove a real archived wick yourself

This is for judges who cannot reach a Phoenix-eligible mainnet. It needs no validator, and no network after a one-time setup: from a clean clone, the Pyth, Wormhole and Chainlink ELFs the VM loads are re-dumped once from mainnet (`python3 -I spikes/oracles/tools/dump_for_replay.py`, read-only; JUDGES.md "Run it yourself").

```bash
scripts/demo/replay.sh                    # first run builds clients/ts/vm-bridge (cargo, ~3 min, ~1.3 GB)
scripts/demo/replay.sh --keypair ~/my.json  # prove as your own key (only its public key is used: nothing leaves the VM)
```

What it does:
1. It boots the VM suite's deployment. That is our SBF programs next to the **mainnet bytecode** of the pm-AMM, SPL Token, Metaplex, the Pyth receivers and the Wormhole receivers, at their mainnet addresses, with their mainnet config and guardian-set accounts. The clock is set to the time of the archived print.
2. Acting as the keepers, it creates and seeds a "BTC ≤ 62,000" rung that ends 30 minutes after the wick. A trader buys $25 of cover at the exact program price. The sampler and seed prints are injected account images, as in the VM suite.
3. Then **you** post the real signed Pyth print: BTC 61,916.38, published 2026-11-20T00:00:00Z and recovered from mainnet transaction `t1LDvJFt…`. It goes through the real `rec2HHDD` bytecode, which checks the 3-of-5 Pyth Pro router signatures, and `prove_touch` follows.
4. The trader's USDC rises by exactly $25. The payload is then re-checked offline: secp256k1 recovery against the dumped guardian set 1, the WASM verifier that the app's Verify page runs, and the Merkle path.

What you will see (abridged, from a run on 2026-11-25):

```
[replay] VM booted (our SBF programs + mainnet pm-AMM/Pyth/Wormhole ELFs); clock 2026-11-15T23:00:00.000Z
[replay] rung "BTC ≤ 62000" ending 2026-11-20T00:30:00.000Z, seeded $1,000 at 4.37% odds
[replay] trader … bought $25 of cover for $4.04 (odds 4.37%)
[replay] you (…) posted the archived print Full through rec2HHDD (Full) and proved: trader +$25.00
{ … "txs": [ …
   { "label": "post_update_atomic (rec2HHDD, the archived signed print)", "size": 1081, "cu": 99424 },
   { "label": "prove_touch", "size": 406, "cu": 81325 } ],
  "checks": { "postedFull": true,
    "routerSignatures": "3/3 of guardian set 1 (the 5 Pyth Pro routers, mainnet account 59LY6jV5…), quorum 3",
    "merkle": true,
    "wasmVerifier": { "ok": true, "detail": "3 of 5 router signatures recovered to guardian set 1; Merkle path to the AUWV root checks out" },
    "touch": "61916.38091926 ≤ 62000", "claimStatus": "Paid", "paid": true },
  "ok": true }
```

**Why a VM and not the validator.** A real validator's clock is wall time. A claim bought today has the window [t0 + 30 s, T], so no archived print can ever prove it. Proving the archived print needs a clock set to its time.

---

## B. `scripts/demo/run.sh --fresh`: the whole product on a local validator

```bash
scripts/demo/run.sh --fresh          # clean localnet + the demo (~13 min). Without --fresh it reuses a running localnet.
scripts/localnet/down.sh             # stop everything afterwards
```

### What starts (scripts/localnet/up.sh, ~80 s)

1. **`solana-test-validator`** on 127.0.0.1:8899.
   - It runs our three programs at their real program ids:
     - vault and claims from the deploy build;
     - `airbag_rungs` built with its `devnet` feature, whose **only** difference is that the 72 h config timelock and 24 h re-pin floors are 0.
   - It runs the **mainnet ELFs** at their mainnet addresses: pm-AMM `GV1FMG…`, SPL Token, ATA and Metaplex, Pyth receivers `rec5EKMG…`/`rec2HHDD…`, Wormhole receivers `HDwcJ…`/`HDw2E…`, and the Chainlink verifier. Each has the ProgramData deploy slot our guards pin.
   - It loads their dumped mainnet config and guardian-set accounts.
   - USDC sits at the mainnet mint address, mintable by a local key.
   - The ledger starts at slot 471,744,000 so the pinned programs are executable, and its clock follows wall time.
2. **The localnet oracle** on 127.0.0.1:8788.
   - It is a Hermes-compatible service that signs one Pyth-format price update per second for BTC, SOL and ETH. A pusher keeps one Full price account per asset fresh on the validator.
   - Its signatures come from a **localnet guardian set**: an extra account under the real Wormhole receiver, holding three throwaway keys. The real `rec2HHDD` bytecode verifies these VAAs exactly as it verifies the Pyth routers' VAAs.
   - These are **not Pyth prints**. Prices start at today's mainnet BTC/SOL and follow a deterministic random walk (BTC σ 45 %, SOL 70 %).
3. **Bootstrap.** These run as real transactions, each under the 1,232 B packet limit:
   - staged config write → `initialize_config`;
   - `initialize_vault` with the Recoverable-first parameters;
   - staged tables → `update_tables` → `activate_tables`;
   - `init_vol` for BTC and SOL;
   - a $8,000 team deposit;
   - sales opened.
4. **The rung-factory keeper** creates and seeds the **Recoverable-first grid**:
   - eight year-end Hit Board rungs (BTC/SOL, down/up, k 0.45/0.9, $250 seeds);
   - BTC and SOL down cover at k 1.6 with $1,000 seeds, on rolling 2-hour windows instead of Fri 20:00 → Mon 00:00;
   - for each: sampler first, then create + seed, escrow and the rung's lookup table.

### The demo (scripts/demo/demo.mjs, ~12 min; most of it is waiting for T and the fixing)

From clean run 4 on 2026-11-25 (`scripts/demo/run.sh --fresh`; `scripts/demo/.runs/<ts>/report.json` keeps every signature, size, CU and timing):

```
  0.0s  starting a fresh localnet (scripts/localnet/up.sh): validator + oracle + bootstrap + grid
 81.5s  localnet  {"rpc":"http://127.0.0.1:8899","oracle":"http://127.0.0.1:8788","guardianSet":19535}
 89.7s  demo rung live  {"barrier":58700,"seedOdds":"4.2%","endsIn":"580 s"}
 90.2s  alice bought a $10 Hit Board claim for $5.88  {"odds":"16.21%","size":503,"cu":911142}
106.1s  bob bought $25 of cover on the demo rung for $3.92  {"odds":"3.54%","size":503,"cu":863527,"tableRootWaitMs":15038}
137.1s  bob's claim is armed (t0 + 30 s)
        carol> [prove] watching BTC, SOL prints from http://127.0.0.1:8788 as 3PRJ… (timeout 120 s)
141.1s  oracle wick scheduled: BTC 58952.21 → 58553.25 for 3 s (barrier 58700)
        carol> [prove] PAID 1 claim(s), $25.00 on rung E4AL… (rule a, print @1795585754, 1.7 s after publish)
145.3s  PAID: bob +$25.00 in his wallet, proven by carol (rule a) 1.7 s after the print was published
        {"blockLatencyS":0,"txs":["post + prove_touch (1 claims) 1079 B 187039 CU"]}
145.5s  airbag verify 5q6v…: all checks pass
145.5s  archivist-prover keeper started (checkpoints, settlement, expiry)
794.3s  rung settled by the 5-checkpoint fixing 122 s after T: NO (closed above the barrier)
803.3s  rung-factory collected after resolution  {"cu":68663,"size":321}
813.3s  indexer dashboard  {"claims":{"open":1,"paid":1},"payoutLatencyS":{"p50":0},"unexplainedReserve":0,…}
814.3s  done in 814 s
```

(The "no Full BTC print for more than 15 s" lines carol's CLI prints at start are its intake alarm before the first streamed print arrives; they clear within a second.)

What each step is:
1. **The demo rung.** The rung-factory adds a BTC "close at or below B" rung. It has the weekend-cover shape (k 1.6, $1,000 seed, claims ≤ $25) on a 9-minute window, with $50 barrier rounding. It is created and seeded in one v0 transaction, checked against the oracle anchor, then gets its escrow and lookup table.
2. **alice** buys a $10 Hit Board claim on the cheapest year-end BTC level. **bob** buys $25 of cover on the demo rung.
   - Both are wallet-mode `buy_claim` at the exact program price (`airbag buy`: SDK `ticketQuote` on the bit-exact WASM replica, 0.5 % slippage band).
   - bob may need a retry, and his first buy on the brand-new rung waits ~13–15 s until the rung's lookup table is rooted (docs/QA-p1.md §6.1). On a 9-minute window, one second of BTC moves the anchor's z by about 0.04 against a band of 0.10. When the pool has drifted out of the band, `buy_claim` refuses until the factory re-anchors. The demo's schedule therefore lifts the rung-factory's re-anchor budget for its run (an opportunistic step every 2 s, 300 per rung per hour; the shipped schedules allow one every 20 s and 30 per hour, keepers/README.md "Re-anchor budget"): with the launch budget the pool sat outside the band for about 45 s and bob's 30 attempts failed (2026-11-25).
3. **carol**, a stranger with no role (a third key, in her own process), starts `airbag prove --watch` once bob's claim is armed.
4. **The wick.** The oracle prints BTC about 0.25 % through bob's barrier for 3 seconds (`airbag oracle wick`).
5. **The proof.** carol's CLI sees the signed print on the stream. It posts it Full through `rec2HHDD` and calls `prove_touch` in **one transaction**. bob's wallet gains exactly $25, 1.7–2.7 s after the print's publish time (0–1 s by block time) across the runs.
6. **The check.** `airbag verify <tx>` re-checks the payout from chain data alone:
   - signatures against the guardian set the VAA names, which it reports as *not* the Pyth routers;
   - the WASM verifier, which correctly rejects a non-router set;
   - the Merkle path, feed, barrier, confidence, arming, window and the owner's USDC delta.
7. **Settlement.** The **archivist-prover** keeper starts. It records the five checkpoints at T, T + 15 s … T + 60 s and settles the rung after the localnet challenge window of 60 s, about 2 minutes after T. No instruction takes an outcome argument. The rung-factory final-locks at T − 2 min and collects (`claim_winnings`) after resolution.
8. **The indexer** ingests the whole session from the validator. Its dashboard API serves claims, payouts with latency, rungs, vault books and pm-AMM volume.

Files of each run, in `scripts/demo/.runs/<timestamp>/`:
- `report.json`;
- `prove.json` (carol's output);
- `verify.json`;
- `dashboard.json` (`/v1/dashboard` + `/v1/payouts`);
- the keepers' and the indexer's logs;
- `indexer.sqlite`.

### Doing it by hand

```bash
scripts/localnet/up.sh --skip-build              # validator + oracle + bootstrap + grid
node cli/dist/main.js localnet env               # keys, program ids, print accounts (JSON)
S=scripts/localnet/.state/keys
node cli/dist/main.js buy --rung <rung address> --cover 10 --keypair $S/alice.json
node cli/dist/main.js oracle wick --asset BTC --pct -0.6 --in 3 --duration 3
node cli/dist/main.js prove --keypair $S/carol.json            # looks back 120 s (--since N)
node cli/dist/main.js verify <payout signature>
node cli/dist/main.js localnet keepers start      # archivist-prover + rung-factory in the background
set -a; . scripts/localnet/.env.localnet; set +a
node indexer/dist/main.js run --db /tmp/airbag-idx.sqlite --port 8790   # then GET http://127.0.0.1:8790/v1/dashboard
pnpm --filter @airbag/rung-factory smoke:localnet  # the keepers' smoke scripts (they read .env.localnet)
pnpm --filter @airbag/archivist-prover smoke:localnet
```

List rungs with `node cli/dist/main.js localnet env` (the `rungs.json` next to it is written by `localnet grid`) or with the indexer's `/v1/rungs`.

The **web app** can run against this localnet in live mode. Build it with these settings (app/README.md):
- `NEXT_PUBLIC_DATA=live`
- `NEXT_PUBLIC_CLUSTER=localnet`
- `NEXT_PUBLIC_RPC_URL=http://127.0.0.1:8899`
- `NEXT_PUBLIC_AIRBAG_MANIFEST_URL=http://127.0.0.1:8788/manifest.json`, which the localnet oracle serves with the print accounts and rung tables.

It was **not** exercised in a browser against this validator in this pass; the app's own live-mode test uses the VM.

---

## What is real here, and what is local

| | on this localnet | on mainnet |
|---|---|---|
| pm-AMM, Pyth receivers, Wormhole receivers, SPL Token/ATA, Metaplex | **mainnet bytecode** at mainnet addresses, pinned slots | same |
| airbag_vault, airbag_claims | deploy build (docs/SBF_BUILD.md §3), real program ids | same build, same ids |
| airbag_rungs | `devnet`-feature build: timelock floors 0, plus D1 (the sampler accepts a print up to 10 s after each grid point) | deploy build, 72 h / 24 h floors, exact grid crossing |
| signed prints | **localnet oracle**: Pyth wire format, local guardian set, verified Full by the real `rec2HHDD` | Pyth Pro routers (guardian set 1), via Hermes (key) or the ledger scrape |
| USDC | local mint at the mainnet USDC address | Circle USDC |
| policy | min rung 8 min, sales close T − 4 min, final lock T − 2 min, challenge window 60 s (`cli/src/localnet/params.ts`) | 1 h, 10 min, 5 min, 10 min |
| tables | the VM suite's, format v2 (m = 1.25, s = 1 in every cell, λ = 30 %); `airbag localnet up --tables calibrated` stages `tables/launch-v2.json` instead | the calibrated `tables/launch-v2.json` via `update_tables` (format v2, docs/TABLES.md) |
| attached cover / Catch | **not available**, see below | after Ellipsis onboarding |

**Attached cover was not run.**
- The deploy build of `airbag_claims` refuses `attached` (`FeatureDisabled`).
- A localnet cannot hold an *activated* Phoenix trader for a local key. Phoenix is gated: `RegisterTrader` leaves the account frozen until Phoenix's onboarder co-signs (spikes/phoenix/NOTES.md §3.3 "Onboarding new traders").
- The attached path is covered in the VM instead (`tests/litesvm/tests/features.rs`, feature build, the real Hawkeye bytecode on a mainnet trader snapshot with signature verification off).
- The app builds the Open + Airbag and Catch transactions, but keeps them switched off (app/README.md).

## Troubleshooting

- **`something already serves http://127.0.0.1:8899`**: another validator is running. Use `scripts/localnet/down.sh`, or `pkill solana-test-validator`.
- **`grid not ready after 420 s`**: see `scripts/localnet/.state/logs/rung-factory.log`. The factory waits for two volatility samples on the 60 s grid before it seeds anything.
- **`not sellable now: … inPoolBand: false`**: the pool is between re-anchors. Retry in a second; the demo does this itself.
- **`not sellable now: … inSalesBand: false`** on bob's buy: BTC moved away from the demo rung's barrier and D\* fell under 1 % (the localnet oracle is a random walk; a k 1.6 barrier on a 9-minute window needs only about +0.13 % to get there). Run the demo again, or give it a longer window (`node scripts/demo/demo.mjs --fresh --window-min 12`).
- **A v0 transaction "hangs" ~13 s after a rung was created**: its lookup table is not rooted yet (docs/QA-p1.md §6.1). `airbag buy` waits for it.
- **Start over**: `scripts/localnet/up.sh` always resets the ledger, the keepers' databases and the oracle state. Keys are kept, so wallet addresses stay stable.
