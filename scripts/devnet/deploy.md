# Deploying the three programs to devnet (by hand)

Run these yourself, from the repository root, **after** `scripts/devnet/build.sh` and **after** the deployer holds enough SOL (docs/DEVNET.md §1: ~15.97 SOL of program rent, ~2.0 SOL for operations, plus margin). Nothing in the repository runs them.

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
shasum -a 256 scripts/localnet/.build/sbf/airbag_rungs.so target/deploy/airbag_vault.so target/deploy/airbag_claims.so
#   96f627ad…  airbag_rungs.so   (the `devnet`-feature build: timelock / re-pin floors 0, the D1 sampler grid tolerance)
#   c4c5ad41…  airbag_vault.so   (deploy build)
#   0a3a4ea8…  airbag_claims.so  (deploy build)
node cli/dist/main.js devnet pins          # must print "ok": true (exit 0) before you deploy
```

## 2. Deploy (the exact commands)

`airbag_rungs` is deployed from the **devnet-feature** build (`scripts/localnet/.build/sbf/airbag_rungs.so`), not from `target/deploy/airbag_rungs.so`: the devnet bootstrap sets the config timelock and re-pin delay to 0, which the deploy build refuses (72 h / 24 h floors). Vault and claims are the deploy builds. The deployer must be the upgrade authority: `initialize_config` and `initialize_vault` check the signer against each program's ProgramData.

```bash
solana --url devnet program deploy scripts/localnet/.build/sbf/airbag_rungs.so --program-id keys/programs/AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2.json --keypair keys/devnet/deployer.json --upgrade-authority keys/devnet/deployer.json
solana --url devnet program deploy target/deploy/airbag_vault.so --program-id keys/programs/AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6.json --keypair keys/devnet/deployer.json --upgrade-authority keys/devnet/deployer.json
solana --url devnet program deploy target/deploy/airbag_claims.so --program-id keys/programs/AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe.json --keypair keys/devnet/deployer.json --upgrade-authority keys/devnet/deployer.json
```

Each deploy writes the ELF into a buffer account (~750–860 transactions), then moves it into the program's ProgramData (`max-len` = the file size) and returns the buffer's rent to the deployer. Rent locked per program: rungs 5.382 SOL, vault 6.044 SOL, claims 4.546 SOL (15.972 SOL in all, returned by `solana program close`, §5).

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
