# phoenix-hawkeye-harness

A host-side LiteSVM harness that runs the **mainnet** Phoenix bytecode (Hawkeye, Phoenix Eternal, Ember, Flight) with no Agave toolchain or Surfpool.

- `tests/hawkeye_views.rs` runs all five Hawkeye views against a one-slot mainnet snapshot of a real trader with an open position. It checks:
  - the return-data layout and accounting identities;
  - that our fixed-offset parsers agree with the Rise SDK decoders;
  - that values agree with the trader account and the public API;
  - compute units.
- `tests/fixture_flows.rs` runs Phoenix's own localnet fixture (`phoenix-rise-litesvm-test`) on the dumped mainnet bytecode. It covers:
  - the user-granted `DEPOSIT_PERMISSION` Catch primitive;
  - escrow create and accept;
  - a Flight proxy order composed with another instruction.
- `tests/export_localnet.rs` builds the same localnet exchange at the LiteSVM suite's clock, opens isolated BTC accounts for `taker0` and `taker1`, records their Flight orders, checks them at a mainnet-like slot, and writes every account to `fixtures/localnet/state.json` (git-ignored). `tests/litesvm` loads it for Open + Airbag and native Catch (it cannot link the fixture crate: `fixed` 1.28 vs 1.29).
- `tests/eject_permission.rs` records what a delegate holding a user's 1 << 13 or 1 << 12 permission can do with a position, and who moves the mark Hawkeye reports: the evidence for `docs/PHOENIX_P4.md`.
- `src/onchain.rs` holds the code Airbag's on-chain program would use:
  - trader-account binding;
  - Hawkeye CPI;
  - return-data parsing.

```bash
python3 scripts/dump_programs.py   # ELFs -> fixtures/programs (read-only RPC; reused while the deploy slot is unchanged)
python3 scripts/dump_fixtures.py   # one-slot account snapshot -> fixtures/accounts + fixtures/manifest.json
cargo test -- --nocapture          # results -> results/*.json
```

The scripts use only the Python stdlib. They make read-only JSON-RPC calls and perp-api GETs, and they never sign or send a transaction. Set `RPC_URL` to use a faster RPC. Use `--trader-account <PUBKEY>` to pin the trader; otherwise the script picks one from recent public fills.

The dumped binaries and account snapshots are git-ignored: they are third-party bytecode and public account data. `fixtures/manifest.json` records the slot, the pubkeys and a sha256 for every file, and the tests check those hashes. See `../NOTES.md` §8 for the results.
