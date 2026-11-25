# @airbag/archivist-prover

The archivist-prover keeper: print intake (Hermes SSE / ledger scrape / push accounts / Chainlink), the 15 s alarm, touch proofs, the 5-checkpoint fixing, settlement and expiry, and the close-out of its own lookup tables once their rung has finished. The package also exports the keeper runtime shared with the rung-factory as `@airbag/archivist-prover/kit`.

See [`../README.md`](../README.md) for the environment, how it works, the localnet contract and what was verified.

```bash
node dist/main.js once --dry-run      # print the plan, send nothing
node dist/main.js run                 # long-running; /metrics on AIRBAG_METRICS_PORT
node dist/main.js archive             # the index of on-chain posts used (no payloads)
```
