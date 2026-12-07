# Airbag on devnet: the runbook

Status 2026-12-07. Written 2026-11-25 **[pre-launch]** and updated in the build window: the devnet price source is now the Hermes-free mirror (§8.1) with D1 (§8.2), and the geofence is advisory on devnet (§11). The deploy and bootstrap are run by hand by the lead; the live deployment and its transactions are listed in JUDGES.md. The only network access so far is read-only RPC against `https://api.devnet.solana.com` (`airbag devnet pins`). The whole flow has run end to end against a local devnet-shaped validator (`airbag devnet rehearse`, §13).

Every command runs from the repository root. `airbag` is `node cli/dist/main.js`.

```bash
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
scripts/devnet/build.sh                                  # §3: deploy builds + devnet-feature rungs + JS
scripts/devnet/build-v3.sh                               # §3: the SBPF v3 ELFs devnet takes (SIMD-0500)
node cli/dist/main.js devnet keys                        # §2: role keys (done 2026-11-25; never overwrites)
#   fund keys/devnet/deployer.json with ~8 SOL            # §1 (devnet rent of 2026-12-07)
node cli/dist/main.js devnet pins --write                # §4: refuses on any bytecode mismatch
#   scripts/devnet/deploy.md: three `solana --url devnet program deploy …`, by hand
node cli/dist/main.js devnet mint --dry-run && node cli/dist/main.js devnet mint            # §6
node cli/dist/main.js devnet bootstrap --dry-run && node cli/dist/main.js devnet bootstrap  # §7
export AIRBAG_PRINT_SOURCE=mirror                         # §8.1: no Hermes key needed (or export HERMES_API_KEY=…, §8)
scripts/devnet/run.sh pusher   &   scripts/devnet/run.sh factory   &   scripts/devnet/run.sh archivist   &   scripts/devnet/run.sh indexer
NEXT_PUBLIC_DATA=live NEXT_PUBLIC_CLUSTER=devnet NEXT_PUBLIC_INDEXER_URL=… pnpm --filter ./app build   # §11 (geofence advisory on devnet)
```

| command | what it does | sends |
|---|---|---|
| `devnet keys` | creates the missing role keys in `keys/devnet/` (mode 0600; public keys only are printed and written to the manifest) | nothing |
| `devnet pins [--write]` | reads every pinned dependency's ProgramData on devnet and checks the bytecode behind each pin; `--write` records the pins in the manifest | nothing |
| `devnet budget` | the SOL to fund, from the local `.so` sizes and the fund targets | nothing |
| `devnet status` | manifest, programs deployed and equal to the local builds, pins, balances, mint, Config | nothing |
| `devnet fund [--dry-run]` | tops up the roles and the two rent-paying PDAs from the deployer | 1 tx |
| `devnet mint [--team USD] [--no-metadata] [--dry-run]` | dUSDC mint + metadata, the pm-AMM DAO fee account for it, role token accounts, team capital | ≤ 3 txs |
| `devnet bootstrap [--deposit USD] [--dry-run] [--simulate]` | fund + the staged bootstrap; writes the manifest (`deployed`) and `scripts/devnet/.env.devnet` | 16 txs |
| `devnet faucet <wallet> [amount ≤ 1000] [--dry-run]` | a tester's dUSDC account + amount (default 100) | 1 tx |
| `devnet pusher [--every 3] [--rounds N] [--dry-run]` | keeps the manifest's print accounts fresh from Hermes | 2 txs / round |
| `devnet pusher --source mirror [--serve 127.0.0.1:8789\|off]` | the same without a Hermes key: re-posts mainnet's ~5 s Pro push prints (§8.1) and serves them to the keepers | 2 txs / 5 s |
| `devnet mirror-measure [--minutes 10]` | the mirror's latency, posting into a throwaway local validator (§8.1) | local only |
| `devnet env` | (re)writes `scripts/devnet/.env.devnet`, keeping a `HERMES_API_KEY` already there | nothing |
| `devnet rehearse [--keep]` | all of it on a local devnet-shaped validator (§13) | local only |

Shared flags: `--rpc URL` (default the public devnet RPC, or `AIRBAG_DEVNET_RPC_URL`), `--keys-dir`, `--manifest`, `--json`. Every command checks the RPC's genesis first: mainnet and testnet are refused (exit 3), any other non-devnet genesis is refused unless `--allow-local` (the rehearsal). Keys are never printed. A provider RPC URL (which often carries an API key) is never written to the manifest: only the public devnet URL or a loopback URL is, anything else is recorded as `custom`.

## 1. Costs

> **Update 2026-12-07: devnet rent is lower, and devnet takes SBPF v3 only.** Devnet now charges 2,575 lamports per byte (`solana --url devnet rent`; mainnet 5,080), not the 6,960 below, and it refuses to deploy v0 ELFs (SIMD-0500, §3, docs/SBF_BUILD.md §8). The v3 programs are 728,832 + 820,728 + 622,352 B, so the three lock **≈ 5.6 SOL** on devnet, and the deployer needs **≈ 8 SOL** in all (5.6 + 1.94 + 0.07 + fees + margin). The table below and `airbag devnet budget` still use the old rate and the v0 sizes: they overstate devnet rent about 2.7 times. The operations targets are SOL amounts and are unchanged.

**Program rent** is computed from the `.so` sizes: ProgramData holds a 45-byte header plus the ELF (`max-len` defaults to the file size), the Program account is 36 bytes, and rent is `(len + 128) × 6,960` lamports.

| program | file | bytes | rent (SOL) |
|---|---|---:|---:|
| airbag_rungs (`devnet` feature) | `scripts/localnet/.build/sbf/airbag_rungs.so` | 773,416 | 5.3853 |
| airbag_vault | `target/deploy/airbag_vault.so` | 868,904 | 6.0499 |
| airbag_claims | `target/deploy/airbag_claims.so` | 658,672 | 4.5867 |
| **total** | | | **16.0219** |

These are the builds of 2026-12-07 (docs/SBF_BUILD.md §3; docs/TABLES.md V2.20, with D1 in the devnet-feature rungs): claims +1,128 B (+0.0079 SOL) over the phase-3b builds of 2026-12-06 (16.0141), 0.050 SOL more than the tables-hardening builds (15.9718).

Each deploy also pays ~1 write transaction per KB (≈ 2,250 × 5,000 lamports ≈ 0.011 SOL). The buffer's rent is returned to the deployer when the deploy completes, so the peak is one program's rent, not two. `solana program close` returns all 16.02 SOL (§14).

**Operations: 1.94 SOL**, the targets `devnet fund` and `devnet bootstrap` top up to (`cli/src/devnet/setup.ts` `SOL_TARGETS`). The per-item costs were measured in the rehearsal (§13), on the real programs with the devnet pins:

| target | SOL | what it pays (measured) |
|---|---:|---|
| marketAuthority PDA | 0.50 | 0.0392 per pm-AMM market (YES/NO mints, metadata, market): never returned. ≈ 12 rungs |
| factory | 0.40 | ≈ 0.024 per rung: Rung, Fixing, escrow accounts and the rung's lookup table. ≈ 16 rungs |
| pusher | 0.60 | 2 posts per round: ≈ 0.29 SOL/day at 3 s, ≈ 0.17 at 5 s; ~0.0018 rent per print account, once |
| admin | 0.20 | bootstrap ≈ 0.05 (the tables stage 0.0239, Tables 0.0238 per version, 2 VolState 0.0014 each); 0.00204 per faucet grant to a new wallet (its token account) |
| keeper | 0.10 | ≈ 0.0023 per seed, plus re-anchors |
| prover | 0.10 | its price accounts (0.0018 each), posts, proofs, checkpoints, settlement |
| vaultAuthority PDA | 0.03 | 0.0019 per open LpPosition (returned at withdrawal) |
| guardian | 0.01 | pause-only |

The deployer's own set-up costs about **0.07 SOL** on top (Config, Vault and pool accounts, the dUSDC mint, its metadata and the Metaplex fee, six token accounts, fees: measured 0.067 SOL).

**To fund: ~18.5 SOL** in the deployer (16.02 + 1.94 + 0.07 + deploy fees + margin; `airbag devnet budget` says 17.96 before fees and margin). After that the steady cost is the pusher (≈ 0.29 SOL/day) and ≈ 0.07 SOL per new rung (0.0392 + 0.024 + 0.0023 + 0.0019); the Recoverable-first grid creates 8 year-end rungs once and 2 cover rungs per weekend. Re-run `devnet fund` to top up (it raises any role below its target).

## 2. Keys and funding

| role | file in `keys/devnet/` | public key (2026-11-25) | signs |
|---|---|---|---|
| deployer | `deployer.json` (made by hand) | `7Q7SS3iK4kHntKraXRQWX9zuHDspbzHwEDeRTL4vo29h` | the deploys (upgrade authority), `initialize_config`, `initialize_vault`, set-up and funding |
| admin | `admin.json` | `7EmxcMsuCSg5NHBVu2Cwz2Zo8uJeyYbGuLyv62SHiXY7` | Config/Vault admin; dUSDC mint authority; faucet |
| guardian | `guardian.json` | `CRji66F12vF36bbDzNZuhqEfrur6oP8yTJU1u6WEKpo` | pause-only |
| factory | `factory.json` | `Gtg1n4r7tZEtQSetph4oSWpimRM326PDK2at7hrtatAE` | `Config.rung_factory` |
| keeper | `keeper.json` | `GF3SYkiBZMeJf7zN4y3TdUuy2Bp7bTsn8P2PkyPaRcpA` | `VaultParams.keeper` |
| treasury | `treasury.json` | `BxjwF8L4wfJ4dHgRGGSJU7aCVcFaYhx8rstfBUgdXBv7` | owns `VaultParams.treasury` (fee sweeps) |
| prover | `prover.json` | `54o6PpQYYWNWNyWuXFMKqGzchdfmQJDSo1BouR3b8LdP` | the archivist-prover |
| pusher | `pusher.json` | `EWGK67rxrWyXXXSUC52Ks21DnFGTVsDeuCNH4RDdA9VH` | the print pusher |
| dUSDC mint | `usdc-mint.json` | `462PL8K77RC7wYp3ehkNeDF7qxkGVp59uVfxJXCipqkj` | the mint account (signs its creation only) |
| print accounts | `print-BTC.json`, `print-SOL.json` | `CEMxmjwwYGyXifFxL5m1UNhdxGfnvKpHkJrNSzHokyqk`, `2NikF4DipQfVsttuCjL7nEd3DMYchBtNXUhUEEnnQ5jq` | PriceUpdateV2 accounts the pusher writes |

`keys/` is git-ignored. `airbag devnet keys` made every key but the deployer on 2026-11-25 (`keys/devnet/deployer.json` already existed) and wrote the public keys to the manifest. It never overwrites a key. The program keypairs stay in `keys/programs/`.

Funding is the lead's step: send ~18 SOL to `7Q7SS3iK4kHntKraXRQWX9zuHDspbzHwEDeRTL4vo29h` (devnet faucets give a few SOL per request; `solana --url devnet balance keys/devnet/deployer.json` to check). Only the deployer needs funding: `devnet bootstrap` funds every other role from it.

## 3. Build

```bash
scripts/devnet/build.sh            # --skip-sbf (JS only), --skip-js (SBF only)
scripts/devnet/build-v3.sh         # the SBPF v3 ELFs devnet takes (2026-12-07)
```

> **Devnet takes SBPF v3 only (2026-12-07).** Devnet activated SIMD-0500, "Disable deployment of SBPF v0, v1 and v2 programs" (epoch 1224). The v0 ELFs below are written into a buffer and then refused ("invalid account data for instruction"). `scripts/devnet/build-v3.sh` builds the same sources with `--arch v3` into `scripts/devnet/.build/` (git-ignored); `airbag devnet status` / `bootstrap` compare the chain with these files (`cli/src/devnet/programs.ts`), and the VM suite passes 39/39 on them (docs/SBF_BUILD.md §8). Mainnet has not activated SIMD-0500, so the v0 builds stay the mainnet record.
>
> | deploy this (devnet) | sha256 | note |
> |---|---|---|
> | `scripts/devnet/.build/sbf-v3/airbag_rungs.so` | `c21e05c1…e57f` (728,888 B) | SBPF v3, `devnet` feature (as below, plus D2, §8.2) |
> | `scripts/devnet/.build/sbf-v3/airbag_vault.so` | `192a592a…1e95` (820,728 B) | SBPF v3, deploy features |
> | `scripts/devnet/.build/sbf-v3/airbag_claims.so` | `4c4f52f6…5b2b` (622,352 B) | SBPF v3, deploy features |

`build.sh` builds the three deploy builds (docs/SBF_BUILD.md §2, rustup-free, platform-tools v1.54, SBPF v0), then `airbag_rungs` with the `devnet` feature (`scripts/localnet/build-sbf.sh`, for the localnet), then the JS packages. The v0 builds it lists (before SIMD-0500 reached devnet, these were the devnet set):

| v0 build | sha256 | note |
|---|---|---|
| `scripts/localnet/.build/sbf/airbag_rungs.so` | `96f627ad…f076` (773,416 B) | `devnet` feature: the 72 h config timelock and 24 h re-pin floors are 0, and the volatility sampler takes a print up to 10 s after its grid point (D1, §8.2). Its only differences from the deploy build |
| `target/deploy/airbag_vault.so` | `c4c5ad41…bd64` (868,904 B) | deploy build |
| `target/deploy/airbag_claims.so` | `0a3a4ea8…6895` (658,672 B) | deploy build |

These are the builds of 2026-12-07 (docs/SBF_BUILD.md §3, docs/TABLES.md V2.20: claims and vault rebuilt, the rungs byte-identical to V2.19's; a clean rebuild into an empty target directory reproduces all four); `scripts/devnet/build.sh` prints a note if a file differs. Never deploy `target/deploy/airbag_rungs.so` (`7cf52849…`) to devnet: its floors refuse the bootstrap's timelock 0. `devnet bootstrap` checks the on-chain bytes and refuses if it finds that build.

## 4. Pins

```bash
node cli/dist/main.js devnet pins            # read-only; exit 1 and nothing written on any mismatch
node cli/dist/main.js devnet pins --write    # also records them in the manifest (done 2026-11-25)
```

The dependencies run on devnet at their mainnet addresses, with the same Program and ProgramData accounts, but were deployed at other slots. Our guards pin the ProgramData **slot** (`airbag_guard::program_data::check_pinned`), and the pins live in `Config` (`pm_amm_slot`, `pins[6]`), so a devnet Config carries devnet slots. No program change is needed. The command checks, read-only:

| dependency | devnet slot | check (2026-11-25) |
|---|---:|---|
| pm-AMM `GV1FMG…` | 511,269,300 | ELF = the mainnet ELF (sha256 `cd12a8a7…a457`, 1,513,032 B) + 19,552 B of zero padding; upgrade authority `ETGKSFc7…` (mainnet `2TBg1fas…`; only the slot is pinned) |
| Pyth receiver `rec5EKMG…` | 491,006,444 | ELF = mainnet (`543b7a43…`) + zero padding |
| Pyth receiver `rec2HHDD…` | 460,336,311 | ELF = mainnet (`c5079559…`) |
| Wormhole receiver `HDwcJ…` | 487,852,630 | ELF = mainnet (`51c30071…`) + zero padding |
| Wormhole receiver `HDw2E…` | 460,336,290 | ELF = mainnet (`f9061f03…`) |
| Chainlink verifier `Gt9S41…` | 521,546,378 | ELF **differs** from the mainnet dump: reported and accepted, because rule (c) is compiled out of the deploy build |
| Hawkeye `RiSeVw3…` | absent | pinned at its mainnet slot 466,314,629 so `validate_config` accepts the Config; only attached buys read it, and they are compiled out |

rec2HHDD's fee treasury PDA (`CcyDgcMd…`) does not exist on devnet, while on mainnet it holds 0.002 SOL. With the fee at 0, posts do not need it: the rehearsal's genesis lacks it too, and its posts land.

It also checks the oracle accounts that full verification of a mainnet print depends on. Guardian set 1 (the 5 Pyth Pro routers) and the bridge config under both Wormhole receivers are byte-identical to the mainnet dumps. The two receiver configs differ only in the governance key (`7g4Los4W…` on devnet); the Wormhole program, data sources, fee (0) and quorum (3) are identical. So **mainnet Hermes prints verify Full on devnet**.

It refuses (exit 1) when the pm-AMM ELF is not `cd12a8a7…a457`, when a Pyth or Wormhole receiver's ELF differs from mainnet's, when a receiver or guardian set is missing, or when a receiver config differs in anything but governance. `devnet bootstrap` re-reads the pins and refuses if a slot moved since `--write`.

## 5. Deploy (by hand)

**scripts/devnet/deploy.md** has the exact commands, the checks before and after, how to recover a half-finished deploy, and the teardown. In short:

```bash
B=scripts/devnet/.build/sbf-v3        # SBPF v3 (§3): devnet refuses v0 deploys
solana --url devnet program deploy $B/airbag_rungs.so --program-id keys/programs/AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2.json --keypair keys/devnet/deployer.json --upgrade-authority keys/devnet/deployer.json --with-compute-unit-price 10000
solana --url devnet program deploy $B/airbag_vault.so --program-id keys/programs/AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6.json --keypair keys/devnet/deployer.json --upgrade-authority keys/devnet/deployer.json --with-compute-unit-price 10000 --use-rpc
solana --url devnet program deploy $B/airbag_claims.so --program-id keys/programs/AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe.json --keypair keys/devnet/deployer.json --upgrade-authority keys/devnet/deployer.json --with-compute-unit-price 10000 --use-rpc
node cli/dist/main.js devnet status     # deployed, authority = deployer, on-chain bytes = the local builds
```

## 6. The test collateral (dUSDC)

On devnet the mainnet USDC address `EPjF…` is a plain system account, so devnet runs on the team's own token. The programs take the mint from `Config.usdc_mint` / `Vault.usdc_mint`, set at `initialize_config` / `initialize_vault`, and the pm-AMM accepts any SPL mint as collateral (spikes/pm-amm/INTERFACE.md §2.2). The SDK carries the mint in the deployment context (`AirbagContext.usdcMint`, from the manifest's `usdcMint`); the keepers, the indexer, the CLI and the app all take it from there.

```bash
node cli/dist/main.js devnet mint --dry-run    # prints the transactions, sends nothing
node cli/dist/main.js devnet mint              # --team 10000 (default), --no-metadata
```

It creates and checks, skipping whatever already exists:

1. the mint `462PL8K7…` (keys/devnet/usdc-mint.json): 6 decimals, mint authority = admin, no freeze authority, with Metaplex metadata "Airbag devnet USDC" / `dUSDC` so wallets name it;
2. the **pm-AMM DAO fee account** for this mint: the ATA of `4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph`. Every pm-AMM swap requires `dao_usdc` with the market's collateral mint and that owner (INTERFACE.md §2.2); ATA creation is permissionless;
3. dUSDC accounts for the treasury (fee sweeps), admin (team wallet), prover (bounties), keeper and factory;
4. the **team capital**: the admin account is topped up to $10,000, skipped once the team deposit is in the vault.

It refuses if the mint exists with another authority or other decimals.

## 7. Bootstrap

```bash
node cli/dist/main.js devnet bootstrap --dry-run              # every transaction built, signed, sized; nothing sent
node cli/dist/main.js devnet bootstrap --dry-run --simulate   # also simulated (read-only RPC)
node cli/dist/main.js devnet bootstrap                        # --deposit 8000 (default)
```

**Preconditions, checked first:** pins recorded and unchanged on chain; all three programs deployed with the deployer as upgrade authority; rungs = the devnet-feature build; the mint and its DAO fee account exist; the admin holds the deposit.

**Then:**

0. `devnet fund`: tops up the roles and the MarketAuthority / VaultAuthority PDAs (§1). On a re-run only a balance below half its target is topped up.
1. deployer: staged `ConfigParams` (2 × `stage_write`) → `initialize_config`. The params are `default_config_params(admin, guardian, factory)` with:
   - **the devnet pins** (§4);
   - **timelock and re-pin delay 0**, which only the devnet-feature rungs build accepts;
   - **`PolicyParams::DEFAULT` unchanged**: minimum rung 1 h, sales close T − 10 min, final lock T − 5 min, challenge window 10 min, arm delay 30 s. This is not the shortened localnet policy.
2. deployer: `initialize_vault` with `VaultParams::recoverable_first`: tier caps $100/$250/$500, rung cap 25 % of reserve, class split 30/70, max seed $5,000, 10 %/24 h drawdown breaker. The vault keeps its **72 h** timelock, because the vault is the deploy build.
3. admin: staged `TablesParams` → `update_tables(1)`. These are the **calibrated launch tables, `tables/launch-v2.json`** (format v2, docs/TABLES.md): per asset, class (to-Monday or other, from the rung's `end_ts` and `created_at`), direction, horizon and k bucket (σ̂-sigmas to the barrier) m and s refitted from the calibration at the on-chain keys, EWMA half-life 168 h, λ = 30 %, gas $0.10, max Δz 0.10, FOMC/CPI add-ons. The 3,264-byte table (with the anchor grid of docs/TABLES.md V2.12) is staged in 6 `stage_write` chunks. `--tables suite` keeps the VM suite's flat tables (m = 1.25, s = 1, same shape); a path picks another generated format-v2 file (a v1 file is refused). The bootstrap refuses a table `validate_tables` would refuse. To roll a new table onto a deployment that already exists: `airbag devnet tables [--tables …] [--activate]` (stage, `update_tables(active + 1)`, `activate_tables`; docs/TABLES.md "Roll-out").
4. admin: `init_vol` BTC (σ 50 %) and SOL (σ 80 %).
5. admin: `team_deposit` $8,000 (Recoverable-first: $3,000 reserve + $4,000 peak seeds + margin).
6. `activate_tables` (at once: the first version's ETA is its staging second, docs/TABLES.md V2.18; later versions take the devnet-feature build's 0 timelock), then `set_pause(false, false)`: sales open.

Every step is skipped when the chain shows it done, so a re-run is safe (the rehearsal runs it twice). The command then checks that `Config.usdc_mint` and `Vault.usdc_mint` equal dUSDC, sets the manifest to `deployed` (programs, dUSDC, print accounts, roles), and writes `scripts/devnet/.env.devnet`. That file is git-ignored and holds key **paths** only. **Commit the updated `app/public/deployments/devnet.json`** so the app build picks it up.

## 8. Hermes and the pusher

The keepers **need a Pyth Hermes key on devnet, exactly as on mainnet**:

- The volatility sampler accepts only the print published at exactly each 60 s grid point.
- Seeds and re-anchors need a print at most 5 s old; buys at most 8 s old and 2 s ahead (docs/TABLES.md V2.13/V2.19).
- Devnet's sponsored push feeds are hours to days stale.

So `rung-factory` and `archivist-prover` **refuse to start** (`run`, `once`) on devnet or mainnet without `HERMES_API_KEY` (exit 4, with a message that says why). `status`, `plan` and `archive` still work. On devnet only, `AIRBAG_PRINT_SOURCE=mirror` starts them without a key on the mirror of mainnet's push prints (§8.1), with one gap: the volatility sampler.

The app shows the price of, and buys cite, the manifest's `printAccounts`. On mainnet those are Pyth's push accounts. On devnet **`airbag devnet pusher`** keeps two accounts fresh: every 3 s it posts the latest Hermes print of BTC and SOL Full through rec2HHDD into `print-BTC` / `print-SOL`, signed by the pusher key. It costs ≈ 0.29 SOL/day; with `--every 5` it costs ≈ 0.17, but buys then often find the print older than 5 s. It also refuses to start without a key, unless `--source mirror` (§8.1).

```bash
export HERMES_API_KEY=…                    # or a HERMES_API_KEY= line in scripts/devnet/.env.devnet
scripts/devnet/run.sh pusher               # = airbag devnet pusher with the env file
```

### 8.1 Without a Hermes key: the mirror (2026-12-06)

`AIRBAG_PRINT_SOURCE=mirror` runs the pusher and both keepers on devnet **without** `HERMES_API_KEY`. It re-posts mainnet's own prints:

- **Source.** On mainnet, Pyth's sponsored **Pro push feeds** for BTC and SOL (`pyt2F414…`, accounts `[shard 0, feed_id]`) are Full-verified and updated every 5 s, at publish times ≡ 4 (mod 5). The public transactions that update them carry the signed payload. The round's VAA (the Pro routers' signed Merkle root, 292 B, 3 signatures) is written into a fresh `EncodedVaa` account: byte 0 when the account is created, the rest in the transaction that verifies it and posts SOL. Each feed is then posted by `update_price_feed(MerklePriceUpdate)` citing that account. (The Core push feeds `pythWSns…` are hours stale; they are not used.)
- **How** (`keepers/archivist-prover/src/kit/mirror.ts`). It reads the two push accounts every second (`getMultipleAccounts`), or gets their changes by `accountSubscribe` when `MAINNET_WS_URL` is set (the poll then drops to every 5 s). On each new publish time it reads `getSignaturesForAddress(push account)` at the account's `posted_slot`, then `getTransaction`. It takes the message and its Merkle proof and re-assembles the VAA from the round's writes. It checks that the message hashes to the VAA's root (keccak160) and emits the print once per (feed, publish time).
- **Who uses it.**
  - The pusher posts each print Full through rec2HHDD `post_update_atomic` into `print-BTC` / `print-SOL` as soon as it is postable: one post per asset per update, ≈ 0.17 SOL/day.
  - The pusher also serves the prints on `127.0.0.1:8789` (`--serve`, `AIRBAG_MIRROR_SERVE`; `[::]:8789` for a private network between containers).
  - The keepers subscribe with `AIRBAG_MIRROR_URL` and book every print as source `mirror`: proofs, the five-checkpoint fixings, seeds and re-anchors, and the archive. Without `AIRBAG_MIRROR_URL` each keeper reads mainnet itself.
  - The factory sends seeds and re-anchors on prints ≤ 5 s old instead of 3 s.
- **Verified.** Devnet holds the same router guardian set as mainnet (§4), so a mirrored print verifies Full there. It was measured into a local validator that runs the mainnet rec2HHDD / HDw2E bytecode with the dumped guardian set 1 (below).
- **Mainnet is unchanged.** `AIRBAG_PRINT_SOURCE=mirror` is refused there. Mainnet keepers cite the push accounts directly and still need the key.

```bash
# scripts/devnet/.env.devnet (delete any empty HERMES_API_KEY= line)
AIRBAG_PRINT_SOURCE=mirror
AIRBAG_MIRROR_URL=http://127.0.0.1:8789              # the keepers subscribe to the pusher's relay
MAINNET_WS_URL=wss://api.mainnet-beta.solana.com      # optional: halves the mainnet requests
# MAINNET_RPC_URL=…                                   # default the public mainnet RPC

scripts/devnet/run.sh pusher                          # mirror → print accounts + relay
scripts/devnet/run.sh factory   &   scripts/devnet/run.sh archivist
node cli/dist/main.js devnet mirror-measure --minutes 10    # latency into a throwaway local validator (nothing public)
```

**What it cannot do: the volatility sampler.** `vol_sample` accepts only the print that crosses each 60 s grid point (`prev_publish_time < g ≤ publish_time`, and prev = publish − 1 under the routers). The push feeds publish at ≡ 4 (mod 5), so no mirrored print ever crosses a grid point. Without a sample, the factory cannot Start σ̂; once σ̂ is 30 min old, it cannot seed or re-anchor and buys are refused (`VolStale`). So a mirror-only devnet sells nothing until the sampler has exact-second prints. The fixing has no such problem: its window is 10 s and the mirror ticks every 5 s. Two ways out:

- **Use a Hermes key as well, for exact seconds only.** With both `AIRBAG_PRINT_SOURCE=mirror` and `HERMES_API_KEY` set, the keepers ask Hermes only for `at(t)`: the grid points and the fixing checkpoints. That is about 2 requests a minute, with no stream and no `latest` polling. The mirror carries every other print.
- **A devnet-only program change**: made on 2026-12-06 as D1 (§8.2). The `devnet` feature of airbag_rungs accepts a Full print in `[g, g + 10 s]`.

**Measured** (`airbag devnet mirror-measure`, 2026-12-06, 12 min per run). The mirror read the public mainnet RPC from the lead's own network, and each print was posted into the local validator described above. Every one of 190 read-backs was Full, and no post failed. Reports: `scripts/devnet/.mirror/report-*.json`.

| run (UTC) | mirror | prints posted | mainnet push visible (detect) p50 / p90 | **postable** p50 / p90 / max | age when posted p50 / p90 | age when landed p50 / p90 | mainnet req/min | HTTP 429 | timeouts / errors |
|---|---|---|---|---|---|---|---|---|---|
| 19:32 | poll 1 s (first version) | 205 | 2.6 / 5.4 s | 3.7 / 8.5 / 17.0 s | 3.7 / 8.5 s | 4.2 / 9.3 s | 66 | 0 | 25 |
| 19:46 | websocket (10 reconnects) | 264 | 2.7 / 5.7 s | 3.9 / 9.6 / 26.7 s | 3.9 / 9.6 s | 4.6 / 10.1 s | 82 | 5 | 11 |
| 20:01 | poll 1 s (final resolution path) | 219 | 2.6 / 4.0 s | **3.5 / 7.4 / 22.7 s** | 3.5 / 7.4 s | 4.1 / 8.2 s | 95 | 1 | 45 |
| 20:15 | poll 1 s (final code) | 124 | 3.0 / 6.0 s | 4.6 / 17.2 / 27.1 s | 4.6 / 17.3 s | 5.0 / 17.7 s | 73 | 0 | 178 |
| the 15 minutes (19:46 and 20:01 runs) in which ≥ 22 of 24 prints arrived | | 358 | 2.6 / 5.1 s | **3.4 / 6.5 / 15.6 s** | | 4.1 / 7.3 s | | | |

- **The p90 target (≤ 7 s) was not met over whole runs from this network:** 7.4 s at best, and 17.2 s during the 20:15 run, when the link itself was failing (3 of 10 plain `getSlot` calls timed out at 10 s and the rest took up to 6.5 s). In the minutes when the link delivered at least 22 of the 24 prints, the target was met: p90 6.5 s.
- **The floor is mainnet's own pusher.** The push account becomes visible (confirmed) 2.6 s after publish time at p50 and 4–6 s at p90. On a good link, finding and checking the payload adds a median 0.7–0.9 s; on this link its p90 was 3.8–5.2 s because of timeouts.
- **Gaps.** A round missed while the link hangs (3–28 per asset per run) leaves the account 10 s or more old until the next post.
- **Requests.** The public RPC held: 6 HTTP 429s in 49 min. The request rate was 66–95/min while polling (60 polls, plus ~2 signature lists and ~2 transactions per 5 s round, plus hedges), and 82/min on the websocket here. That figure should be ~50/min on a websocket that stays up; this one reconnected 10 times in 12 min on this link.
- **What a buy meets.** A print lands every 5 s at ~4 s old, so the account ages to ~9 s before the next one: it is past 8 s for 45–54 % of the time in the first three runs (80 % at 20:15), and ~25 % without the gaps. The app therefore usually waits for the next print before sending (`preflightBuy`: when the latest would be > 8 s old at landing), and retries once on StalePrint / FuturePrint.
- **Seeds and re-anchors.** The factory sends them on prints ≤ 5 s old. They wait for a window of ~1–2 s after each landing.

### 8.2 D1: the volatility sampler on mirrored prints (devnet build only, 2026-12-06)
Mirrored Pro push prints are published every 5 s at times ≡ 4 (mod 5) with `prev_publish_time = publish_time − 1`, so none crosses a 60 s grid point, and `vol_sample`'s exact-crossing rule (the print whose `(prev_publish_time, publish_time]` contains t_k, P6/O1) would never take a sample: σ̂ would never start, and nothing could be seeded or sold.

- **The deviation.** The `devnet`-feature rungs build (the one devnet runs, §3) also accepts, as grid point t_k's sample, a Full print with `t_k ≤ publish_time ≤ t_k + 10` (`logic::DEVNET_VOL_GRID_TOLERANCE_S`, the checkpoint fixing's tolerance; a first sample or a re-base also needs it within `checkpoint_max_lag_s`, 10 s). In-order sampling, the feed check, the conf cap and the wide-conf skip are unchanged. docs/TABLES.md V2.19 "D1".
- **The keeper side.** The rung-factory's sampler picks the exact crossing print when there is one, else (on devnet only: `AIRBAG_CLUSTER=devnet` sets `vol.gridToleranceS` 10) the earliest print published in `[t_k, t_k + 10]` (`PrintBook.crossing(asset, g, toleranceS)`).
- **What it costs (corrected 2026-12-07, docs/TABLES.md V2.20 F2).** Every Full print of the asset's feed published in `[t_k, t_k + 10]` qualifies for grid point t_k, not only the mirror's two (t_k + 4 and t_k + 9). Devnet's receivers verify mainnet's signed prints (§4), so anyone holding 1 s signed Hermes prints, or prints scraped from mainnet transactions, can choose among about 11 prints per grid point (the first `vol_sample` for a grid point wins, and a missed grid point can be backfilled). This is the cherry-pick that P6 closed, bounded to a 10 s window. The phase-3b review simulated it on 8 d of 1 s Brownian prices with a cranker that greedily picks the smallest (or largest) |return| at every grid point: σ̂ moves by about **×0.83 down to ×1.22 up** with 1 s prints, and **×0.91 to ×1.09** with the mirror's prints only. σ̂ prices every D\* and k key on devnet, so devnet premiums can be skewed by that much. Acceptable for a test network with no real money; the tolerance stays 10 s, so the t_k + 9 print stands in when the mirror misses the t_k + 4 round (§8.1: rounds are missed while the link hangs).
- **The deploy build is unchanged:** the tolerance is 0 there (the exact-crossing rule, no choice of print), and `target/deploy/airbag_rungs.so` is byte-identical with and without D1 (`7cf52849…` both ways, checked 2026-12-06).
- **D2: the re-base stall (devnet build only, 2026-12-07).** A missed grid point can be sampled only by a print of that very minute, and the mirror cannot fetch old prints. After a keeper restart, or a mirror gap of a minute with both of its prints missed, the sampler waited for the EWMA half-life (168 h in the launch tables) before a fresh grid crossing could re-base it, while sales stop once σ̂ is 30 min old. This happened on the first morning of the live deployment. The `devnet`-feature rungs re-base after at most 10 min (`logic::vol_rebase_stall_s`, `DEVNET_VOL_REBASE_STALL_S`), and the factory tries at the same point (`vol.rebaseStallS`). A re-base updates nothing, so a cranker who wants to drop a window's variance must stall the sampler for 10 min to do it; acceptable on a test network. The deploy build is byte-identical (`7cf52849…`: the D2 code sits at the end of `logic.rs`, so no panic location moves). Tests: `logic::d1_tests::d2_devnet_rebase_stall_is_ten_minutes`, in both builds.
- **Not covered:** the vault's σ breaker (`trip_breaker`, kind 1) pairs two exact grid crossings; the vault has no devnet feature, so on devnet that breaker cannot be tripped from mirrored prints. The conf breaker (kind 2), `sales_paused` and the guardian pause work as on mainnet.
- **Tests:** `logic::d1_tests::devnet_sampler_accepts_a_print_up_to_10_s_after_the_grid_point` runs in both builds (`cargo test -p airbag_rungs` refuses the t_k + 4 print; `--features devnet` accepts it, and refuses t_k + 11); `logic::tests::sampler_grid_and_breaker_lag` keeps the exact rule in the deploy build.

## 9. Keepers

```bash
scripts/devnet/run.sh factory once --dry-run      # review the plan: sampler, 8 Hit Board rungs, cover when its window opens
scripts/devnet/run.sh archivist once --dry-run
scripts/devnet/run.sh factory                     # rung-factory run, keepers/rung-factory/config/recoverable-first.json
scripts/devnet/run.sh archivist                   # archivist-prover run
```

`scripts/devnet/.env.devnet` sets the following (see `scripts/devnet/.env.devnet.example`):

- `AIRBAG_CLUSTER=devnet`;
- `AIRBAG_DEPLOYMENT=app/public/deployments/devnet.json`: program ids and dUSDC;
- the prover, factory and keeper key paths;
- `AIRBAG_SCHEDULE`: the **Recoverable-first launch grid**:
  - weekend cover: BTC and SOL down, k 1.6, $1,000 seeds, Fri 20:00 → Mon 00:00 UTC;
  - 8 year-end Hit Board rungs: BTC/SOL × down/up × k 0.45/0.9, $250 seeds;
- `AIRBAG_PUSH_READS=false`: mainnet push accounts cannot be cited on devnet. The mainnet ledger scrape stays on as a fallback source of signed payloads (off by default with `AIRBAG_PRINT_SOURCE=mirror`, which reads the same public RPC; §8.1).

Before the first send, each keeper checks that the RPC's genesis is devnet.

### 9.1 Several services on one public RPC (2026-12-07)

The public devnet RPC limits **each IP** per 10 s window and per method. Its `x-ratelimit-*` headers on 2026-12-07:

| calls per 10 s | methods |
|---:|---|
| 10 | `getProgramAccounts`, `getSignaturesForAddress`, `getSignatureStatuses`, `getTransaction` |
| 20 | `sendTransaction`, `getRecentPrioritizationFees` |
| 50 | `getMultipleAccounts`, `getAccountInfo`, `getBlockHeight` |
| 100 | `getLatestBlockhash` |
| 150 | most others (`getSlot`, `getBalance`, `simulateTransaction`, …); 250 in all |

Going over **any** of them refuses the whole IP (HTTP 429, `retry-after: 10`). The hosted deployment runs the pusher, both keepers and the indexer behind one IP. At their default pace (a keeper snapshot is 4–5 `getProgramAccounts` every 2 s; confirmations are polled every 400 ms) they asked for ~45 `getProgramAccounts` per 10 s, and the IP stayed refused. Each service therefore takes a slice of every budget. All of these are opt-in, and unset nothing changes:

| setting | what it does |
|---|---|
| `AIRBAG_RPC_LIMITS` (`AIRBAG_RPC_WINDOW_MS`) | per-method calls per window for this process, e.g. `getProgramAccounts=4,sendTransaction=5,*=20`; a call that would exceed it waits; a 429 pauses every call to that URL (2 s, doubling, ≤ 12 s) and retries up to 4 times, with one `[rpc-budget]` stderr line at most every 30 s (`keepers/archivist-prover/src/kit/rpcbudget.ts`) |
| `AIRBAG_GPA_REFRESH_MS` | a `getProgramAccounts` result is re-scanned at most this often; in between the same accounts are re-read with `getMultipleAccounts` and filtered locally (a new account appears at the next scan) |
| `AIRBAG_CONFIRM_POLL_MS` | the confirmation poll (default 400 ms) |
| `AIRBAG_TX_META=0` | no `getTransaction` after a successful send (fee and CU fall back to the sender's estimates; a failure is still read for its logs) |
| `AIRBAG_INTAKE_CLOCK_MS` | the intake's Clock read (it only ages prints) at most this often, extrapolated in between |
| `AIRBAG_TICK_MS` | the keeper's tick (archivist default 2 s; the factory's from its schedule) |
| `AIRBAG_PUSHER_NO_CONFIRM=1` | the pusher sends each mirrored post once, without the confirmation poll (`RpcChain.sendNoConfirm`); the next print replaces it ~5 s later |
| `AIRBAG_CITE_PRINT_ACCOUNTS=1` (`AIRBAG_PUSH_EVERY_S`) | devnet only: a keeper reads the manifest's `printAccounts` (the pusher's Full accounts) as citable prints, as a mainnet keeper reads Pyth's push accounts; the factory's seeds and re-anchors cite them (up to the program's 8 s limit less 2 s) instead of posting a copy and waiting for it; the sampler and the breaker still post their own copy |
| `AIRBAG_INDEXER_RPS`, `AIRBAG_INDEXER_POLL_MS`, `AIRBAG_INDEXER_FOLLOW_PM_AMM=0` | the indexer's own limiter, its signature poll, and dropping the pm-AMM program from the polled addresses (on devnet it carries other teams' traffic; our buys, re-anchors and settlements are indexed through our programs) |

Two fixes came out of running on the public RPC: a lookup table is derived from a rooted block 16–48 slots behind the tip (`RpcChain.altSlot`), because a load-balanced RPC may simulate on a node that has not seen the tip yet ("N is not a recent slot"); and the factory creates a live rung's missing table on a later tick, where it used to try once, right after the rung.

The hosted values (per 10 s, 7 Dec 10:35 UTC): pusher `getSignatureStatuses=1, sendTransaction=6, getMultipleAccounts=8` with no-confirm posts; archivist `getProgramAccounts=4, getSignatureStatuses=3, sendTransaction=5, getMultipleAccounts=14`, 10 s tick; factory `getProgramAccounts=4, getSignatureStatuses=4, sendTransaction=6, getMultipleAccounts=24`, 5 s tick, citing the print accounts read every 2 s; both keepers with a 30 s scan refresh, 1 s confirmation poll and a 10 s intake clock; indexer 0.7 requests/s, 10 s poll, no pm-AMM. Under that load a single 429 still shows up now and then, and is paused and retried.

The app runs in each visitor's browser against the public RPC from the visitor's own IP: it reads rungs in batches and makes **one** lookup-table scan per reload (tables whose first address is Config, matched to rungs locally), and keeps the tables it found (`app/lib/chain/deployment.ts` `scanConfigAlts`).

## 10. Indexer and the faucet route

```bash
scripts/devnet/run.sh indexer                     # API on 127.0.0.1:8787 (AIRBAG_INDEXER_HOST/PORT to expose it)
```

The indexer reads the manifest too (`AIRBAG_DEPLOYMENT`) and refuses an `AIRBAG_USDC_MINT`, `AIRBAG_PROGRAM_IDS` or `AIRBAG_CLUSTER` that contradicts it.

**`POST /v1/devnet/faucet {"wallet": "<pubkey>"}`** is served only when `AIRBAG_CLUSTER=devnet` and `AIRBAG_FAUCET_KEYPAIR` is set; on every other cluster the route is 404. It creates the wallet's dUSDC account and mints 250 dUSDC (`AIRBAG_FAUCET_AMOUNT`, at most 1,000).

Limits, kept in the indexer's SQLite so a restart keeps them:

- one grant per wallet per 24 h;
- 5 per IP per 24 h;
- 60 per hour in all.

The IP is the socket's address. Set `AIRBAG_FAUCET_TRUST_PROXY=1` only behind your own reverse proxy, to use `X-Forwarded-For`. The route answers 503 unless the key is the mint's authority and the RPC is not mainnet or testnet. The key is the **admin** key, because the admin is the dUSDC mint authority: whoever runs a public indexer holds a key that is also Config admin. That is acceptable for throwaway devnet keys (§15).

## 11. App

```bash
NEXT_PUBLIC_DATA=live NEXT_PUBLIC_CLUSTER=devnet \
NEXT_PUBLIC_INDEXER_URL=https://<your indexer> NEXT_PUBLIC_GEO_URL=https://<geo endpoint> \
pnpm --filter ./app build      # static export reads public/deployments/devnet.json
```

- **Manifest.** The app parses the manifest with the same SDK parser. Until `status` is `deployed`, it shows the manifest's note and offers nothing to buy.
- **Collateral.** Buys, sells and payouts use `ctx.usdcMint`, which is dUSDC. The Phoenix deposit (Catch v1) refuses any collateral other than mainnet USDC: Phoenix is mainnet-only.
- **Faucet button.** With `NEXT_PUBLIC_INDEXER_URL` set, the wallet menu offers **"Get test dUSDC (devnet)"**, which calls the faucet route. It appears on devnet only.
- **Geofence.** On devnet the geofence is advisory since 2026-12-06: a banner, never blocking, and the signed eligibility attestation is skipped (`app/lib/geofence.ts` `geoModeFor`). Mainnet builds still fail closed without `NEXT_PUBLIC_GEO_URL`.

## 12. Faucet for testers (CLI)

```bash
node cli/dist/main.js devnet faucet <wallet> 250 --dry-run
node cli/dist/main.js devnet faucet <wallet> 250          # amount ≤ 1,000 dUSDC (default 100); signed and paid by the admin
```

Testers also need a little devnet SOL for fees and their claim accounts (about 0.01 SOL per buy).

## 13. Rehearsal: the whole flow, locally

```bash
node cli/dist/main.js devnet rehearse          # ~85–105 s; --keep leaves the validator running; `airbag devnet rehearse-stop`
```

This proves the commands above against the real programs **before** spending devnet SOL. It starts a `solana-test-validator` on 127.0.0.1:8899 (the localnet must be down) with:

- the dependencies' **mainnet ELFs** (byte-identical to devnet's for the pm-AMM, Pyth and Wormhole receivers, §4), behind ProgramData headers carrying the **devnet slots** from the manifest;
- **no USDC**;
- only a rehearsal deployer funded;
- our three programs installed at genesis with that deployer as upgrade authority, standing in for `solana program deploy`; rungs is the devnet-feature build;
- a local guardian set, so the localnet oracle can stand in for Hermes. That is the one thing that differs from devnet: devnet verifies the real router set.

Then it runs, exactly as on devnet:

- `devnet keys`, `pins --write`;
- `mint` (dry run, run, re-run);
- `bootstrap` (dry run, run, re-run);
- `faucet`;
- the pusher;
- `devnet tables` (the roll-out path: the same format-v2 table as version 2, `update_tables` + `activate_tables`);
- the rung-factory on `recoverable-first.json`;
- a tester's buy;
- `archivist-prover once`;
- the indexer with the faucet route;
- the keepers' Hermes refusal;
- `status`.

Keys, manifest, ledger and logs stay in `scripts/devnet/.rehearsal/` (git-ignored); `keys/devnet` and the real manifest are not touched.

Result on 2026-11-25 (`scripts/devnet/.rehearsal/report.json`): all steps passing in each of four runs, 84–107 s. The details below are from one run:

- **pins:** all checks pass against the devnet-shaped accounts.
- **mint:** 3 transactions. The re-run sends nothing.
- **bootstrap:** 1 funding transfer + 15 bootstrap transactions:
  - `stage_write` × 4 (1,010–1,013 B), `initialize_config` 582 B / 64.6K CU, `initialize_vault` 842 B / 71.9K CU, `update_tables` 36.7K CU, `init_vol` × 2, `team_deposit`, `activate_tables`, `set_pause`;
  - the re-run skips every on-chain step;
  - `Config.usdc_mint` = `Vault.usdc_mint` = dUSDC, `pm_amm_slot` 511,269,300, pins = the devnet slots, timelock 0.
- **rung-factory:** created, seeded, escrowed and table-indexed the **8 year-end Hit Board rungs** under `PolicyParams::DEFAULT`. The pm-AMM used the dUSDC collateral and the DAO fee account from `devnet mint`.
- **tester buy:** $10 of cover on a BTC Hit Board rung, paid in dUSDC (premium 7.39 dUSDC, D* 20.96 %), 503 B / 926K CU.

**V2.20 rehearsal** (2026-12-07 02:00 UTC, the builds of docs/SBF_BUILD.md §3 `96f627ad…` / `c4c5ad41…` / `0a3a4ea8…`, after `scripts/.qa/20261207T015657Z`; tables v1 = `launch-v2`, `8495e231…`): all **16 steps passing in 98 s**; the on-chain bytes match the local builds; the tester's buy on a BTC Hit Board rung charged 5.79 dUSDC; the pusher posted 58/58.

**Phase-3b rehearsal** (2026-12-07 00:52 UTC, the builds of docs/SBF_BUILD.md §3 `96f627ad…` / `b01cbbbb…` / `cf04d58a…`, after `scripts/.qa/20261207T003351Z`; tables v1 = `launch-v2` at 27 bps, `8495e231…`): all **16 steps passing in 117 s**; the on-chain bytes match the local builds.

**Tables-hardening rehearsal** (2026-11-25, the current builds of docs/SBF_BUILD.md §3, `0827e446…` / `e1191826…` / `14367fbc…`): all **16 steps passing in 104 s** (and 103 s on the end-of-phase re-run after `scripts/.qa/20261125T161838Z`).
- **bootstrap:** tables v1 = `tables/launch-v2.json` with the hardening revision (params hash `18498b7a…`, 6 tables chunks), active at once; `devnet tables` rolled it as version 2 (active version 2).
- **rung-factory:** the 8 year-end Hit Board rungs created, seeded at the anchor D\* (the anchor smile, V2.12), escrowed and table-indexed.
- **tester buy:** $10 of cover on a BTC Hit Board rung: premium 9.21 dUSDC (8.97 on the re-run; the oracle stand-in's prices differ per run).
- **pusher** 58 of 58 posts (54 of 54 on the re-run); the indexer faucet (200 then 429), the dashboard and the keepers' Hermes refusal (exit 4) as below. Every process was stopped afterwards.

**Format-v2 rehearsal** (2026-11-25, the first format-v2 builds; `scripts/devnet/.rehearsal/report.json` then): all 16 steps passing in **83 s**.
- **bootstrap:** the tables are the format-v2 `tables/launch-v2.json` (params hash `9c4c529e…`): `stage_write` × 6 (2 config + **4 tables** chunks, 741–1,013 B), `update_tables(1)` 101.9K CU / 419 B, `activate_tables` 71.3K CU; the re-run skips every on-chain step.
- **`devnet tables`:** the same table rolled as version 2 (4 chunks, `update_tables(2)` 101.9K CU, `activate_tables` 71.3K CU); active version 2.
- **rung-factory:** created, seeded, escrowed and table-indexed the 8 year-end Hit Board rungs against the calibrated v2 table (the class, k keys and smile from `gateEntry`).
- **tester buy:** $10 of cover on a BTC Hit Board rung at the program's format-v2 price: premium 5.65 dUSDC, D* 16.56 %, 503 B / 929K CU (with the pm-AMM accrual).
- Everything was stopped afterwards.
- **indexer:** the faucet route paid 250 dUSDC, then refused the same wallet (429). The dashboard served the claim.
- **Hermes refusal:** `rung-factory once` with `AIRBAG_CLUSTER=devnet` and no key exited 4.
- **pusher:** 70 of 76 posts landed while the rung-factory was creating rungs. The other 6 were refused at preflight with `ProgramCacheHitMaxLimit`, a solana-test-validator program-cache limit under that load; the next round posted again. Run alone, the pusher posted 60 of 60.

## 14. Tear down and recover the rent

`solana --url devnet program close <id> --keypair keys/devnet/deployer.json --authority keys/devnet/deployer.json --recipient <deployer> --bypass-warning` returns each program's rent (≈ 5.6 SOL in all at devnet's 2026-12-07 rent for the v3 builds, §1). The exact commands are in scripts/devnet/deploy.md §5.

**Closing is permanent:** a closed program id can never be deployed again on devnet. These are Airbag's real ids; mainnet is a separate cluster and is not affected.

Not returned:

- the pm-AMM market rent (0.0392 SOL per market, paid by MarketAuthority);
- our programs' accounts (Config, Vault, Tables, rungs, claims), which stay on devnet;
- the price accounts' and lookup tables' rent, unless closed by their owners.

The role keys' remaining SOL can be sent back with `solana transfer`.

## 15. What differs from mainnet, and what the lead should decide

The mainnet launch runbook and its tooling (`airbag mainnet …`) are in docs/MAINNET.md.


| | devnet | mainnet |
|---|---|---|
| collateral | **dUSDC**, the team's test token (mint authority = admin), with a faucet | USDC `EPjF…` |
| config timelock / re-pin delay | **0** (the devnet-feature airbag_rungs build) | 72 h / 24 h (deploy build); the vault keeps 72 h on both |
| dependency pins | devnet slots (§4); Chainlink ELF differs; **Hawkeye absent** (mainnet pin kept) | mainnet slots |
| attached cover, Open + Airbag, Catch | **off** (compiled out of the deploy builds; Phoenix is mainnet-only) | off until Ellipsis onboarding |
| prints | the mirror: mainnet Pyth Pro push prints re-posted Full on devnet (§8.1), or Hermes prints with a key; the app's print accounts from `devnet pusher` | Pyth's push accounts every ~5 s, Hermes for the keepers |
| tables | the calibrated `tables/launch-v2.json` (format v2, docs/TABLES.md), active at once (timelock 0) | the same file through the Squads vault and the 72 h timelock (docs/TABLES.md "Roll-out") |
| upgrade authority | the throwaway deployer key | Squads multisig (REVIEW-p1 §9) |

Decisions:

1. **Funding:** ~18 SOL for the deployer (§1). Devnet faucets are rate-limited, so this may take several requests.
2. **The app's geolocation endpoint** (`NEXT_PUBLIC_GEO_URL`). Decided 2026-12-06: on devnet the geofence is advisory (banner only) and the eligibility attestation is skipped, since no real money moves; mainnet builds are unchanged and fail closed without an endpoint.
3. **Calibrated tables:** devnet starts on `tables/launch-v2.json` (format v2). The ladder-endgame pause or roll of the v1 table is gone (ladders price from weekday windows to the end). Open: the half-life (168 h vs 336 h), re-checking the event dates before staging, and whether to emit `k_e4` in `ClaimBought` (docs/TABLES.md V2.11).
4. **Where the indexer runs** (it holds the admin key for the faucet), and its public URL for `NEXT_PUBLIC_INDEXER_URL`.
5. **Pusher cadence:** 3 s (≈ 0.29 SOL/day, buys land) or 5 s (≈ 0.17 SOL/day, buys often find the print older than 5 s).
