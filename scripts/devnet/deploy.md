# Deploying the three programs to devnet (by hand)

Run these yourself, from the repository root, **after** `scripts/devnet/build-v3.sh` and **after** the deployer holds enough SOL (docs/DEVNET.md §1: ~5.6 SOL of program rent at devnet's 2026-12-07 rent, ~2.0 SOL for operations, plus margin). Nothing in the repository runs them.

**Devnet takes SBPF v3 only** (SIMD-0500, active on devnet since epoch 1224; docs/SBF_BUILD.md §8). A v0 ELF (`target/deploy/*.so`, `scripts/localnet/.build/sbf/airbag_rungs.so`) is written into its buffer and then refused with "invalid account data for instruction". Deploy the v3 builds in `scripts/devnet/.build/sbf-v3/`.

```bash
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
```

## 1. Checks before spending anything

```bash
solana address -k keys/devnet/deployer.json                                   # 7Q7SS3iK4kHntKraXRQWX9zuHDspbzHwEDeRTL4vo29h
solana address -k keys/programs/AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2.json   # must print AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2
solana address -k keys/programs/AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6.json   # must print AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6
solana address -k keys/programs/AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe.json   # must print AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe
solana --url devnet balance keys/devnet/deployer.json                          # ≥ 18 SOL recommended
shasum -a 256 scripts/devnet/.build/sbf-v3/airbag_{rungs,vault,claims}.so
#   c21e05c1…  airbag_rungs.so   (SBPF v3, the `devnet`-feature build: timelock / re-pin floors 0, D2, the D1 sampler grid tolerance)
#   192a592a…  airbag_vault.so   (SBPF v3, deploy features)
#   4c4f52f6…  airbag_claims.so  (SBPF v3, deploy features)
node cli/dist/main.js devnet pins          # must print "ok": true (exit 0) before you deploy
```

## 2. Deploy (the exact commands)

`airbag_rungs` is deployed from the **devnet-feature** build (`scripts/devnet/.build/sbf-v3/airbag_rungs.so`), never a deploy-feature rungs build: the devnet bootstrap sets the config timelock and re-pin delay to 0, which the deploy build refuses (72 h / 24 h floors). Vault and claims are built with the deploy features. The deployer must be the upgrade authority: `initialize_config` and `initialize_vault` check the signer against each program's ProgramData.

```bash
B=scripts/devnet/.build/sbf-v3
solana --url devnet program deploy $B/airbag_rungs.so --program-id keys/programs/AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2.json --keypair keys/devnet/deployer.json --upgrade-authority keys/devnet/deployer.json --with-compute-unit-price 10000
solana --url devnet program deploy $B/airbag_vault.so --program-id keys/programs/AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6.json --keypair keys/devnet/deployer.json --upgrade-authority keys/devnet/deployer.json --with-compute-unit-price 10000
solana --url devnet program deploy $B/airbag_claims.so --program-id keys/programs/AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe.json --keypair keys/devnet/deployer.json --upgrade-authority keys/devnet/deployer.json --with-compute-unit-price 10000
```

(In zsh, pass these as written; a loop over `"path id"` strings does not word-split, which sends an empty `--program-id`.)

Each deploy writes the ELF into a buffer account (~750–860 transactions), then moves it into the program's ProgramData (`max-len` = the file size) and returns the buffer's rent to the deployer. Rent locked per program at devnet's 2026-12-07 rent (2,575 lamports/byte): rungs ≈ 1.88 SOL, vault ≈ 2.11 SOL, claims ≈ 1.60 SOL (≈ 5.6 SOL in all, returned by `solana program close`, §5).

If the public RPC drops write transactions, append `--use-rpc` and/or `--with-compute-unit-price 10000` (priority fee) to the same command; `--max-sign-attempts 20` retries expired blockhashes.

## 3. Checks after

```bash
solana --url devnet program show AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2   # Authority: 7Q7SS3iK4kHntKraXRQWX9zuHDspbzHwEDeRTL4vo29h
solana --url devnet program show AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6
solana --url devnet program show AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe
node cli/dist/main.js devnet status       # programs[].deployed true, matchesLocal true, rungs isMainnetDeployBuild false
```

Then continue with docs/DEVNET.md §5 (`devnet mint`, `devnet bootstrap`).

## 4. A deploy that stopped half-way

The SOL sits in a buffer account owned by the deployer. Either resume with the printed buffer (`--buffer <BUFFER_KEYPAIR_OR_ADDRESS>` on the same deploy command), or reclaim it:

```bash
solana --url devnet program show --buffers --buffer-authority 7Q7SS3iK4kHntKraXRQWX9zuHDspbzHwEDeRTL4vo29h
solana --url devnet program close --buffers --keypair keys/devnet/deployer.json --authority keys/devnet/deployer.json --recipient 7Q7SS3iK4kHntKraXRQWX9zuHDspbzHwEDeRTL4vo29h
```

## 5. Tear down and recover the rent (permanent)

`solana program close` returns each program's rent to the recipient, **and the program id can never be deployed again on devnet** (the Program account stays closed). The ids are Airbag's real ids, so do this only when devnet is finished for good; mainnet is a separate cluster and is not affected.

```bash
solana --url devnet program close AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe --keypair keys/devnet/deployer.json --authority keys/devnet/deployer.json --recipient 7Q7SS3iK4kHntKraXRQWX9zuHDspbzHwEDeRTL4vo29h --bypass-warning
solana --url devnet program close AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6 --keypair keys/devnet/deployer.json --authority keys/devnet/deployer.json --recipient 7Q7SS3iK4kHntKraXRQWX9zuHDspbzHwEDeRTL4vo29h --bypass-warning
solana --url devnet program close AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2 --keypair keys/devnet/deployer.json --authority keys/devnet/deployer.json --recipient 7Q7SS3iK4kHntKraXRQWX9zuHDspbzHwEDeRTL4vo29h --bypass-warning
```

What is **not** returned: pm-AMM market rent (0.0392 SOL per market, paid by the MarketAuthority PDA, docs/DEVNET.md §1) and the accounts our programs created (Config, Vault, Tables, rungs, claims), which stay on devnet owned by closed programs.
