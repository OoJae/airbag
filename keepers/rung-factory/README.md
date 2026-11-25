# @airbag/rung-factory

The rung-factory keeper. It runs the grid schedule (Recoverable-first by default; Balanced and Traction presets), creates and seeds rungs after checking the seed against the oracle anchor, and runs the in-order volatility sampler. It re-anchors from residual inventory, crashed rungs first, with dry powder held back for them, within a per-rung budget of transactions, CU and fees per hour (`reanchorBudget`), and can bundle `accrue`. Once a rung has finished it deactivates and then closes the rung's lookup table, returning the rent to the factory wallet. It applies event and final locks, then `final_lock` + `collect` + fee sweeps, and trips breakers.

See [`../README.md`](../README.md) for the environment, presets, the localnet contract and what was verified.

```bash
node dist/main.js plan --schedule config/recoverable-first.json
node dist/main.js once --dry-run --schedule config/recoverable-first.json
node dist/main.js run --schedule config/recoverable-first.json
```
