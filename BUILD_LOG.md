# Build log

A dated record of what was built, and when, for the hackathon's original-work disclosure.
Pre-launch work (before the official build window opens) is marked **[pre-launch]**.

## 2026-11-19 [pre-launch]
- Research, ideation, judging and red-team process selected **Airbag**: pay-on-touch claims for Phoenix perps traders, collateralized by PREDICT pm-AMM digitals.
- Repository initialized. P0 (gates and spikes) started.

## 2026-11-20 [pre-launch]
P0 gates and spikes. Full status: [docs/P0_STATUS.md](docs/P0_STATUS.md). No commits, no transactions, no outreach sent.
- **pm-AMM spike** (`spikes/pm-amm/`):
  - Dumped the deployed mainnet ELF (deploy slot 457,158,853, sha256 `cd12a8a7…a457`) and ran it in LiteSVM 0.16.0.
  - The host math replica is bit-exact on 109 golden vectors.
  - Documented every instruction, account layout, fee and CU cost in `INTERFACE.md`; saved the IDL to `idls/pm_amm.json`.
  - Found:
    - initialize and first deposit must share a transaction;
    - pools are shallow at low odds;
    - a fee-free synthetic `mint_pair` exists;
    - accrual dominates compute.
- **Oracle spike** (`spikes/oracles/`):
  - A Full-verified Pyth post fits in one transaction (`rec2HHDD` atomic, 99K CU); `rec5EKMG` atomic records only Partial{3}.
  - Chainlink verify costs 166K CU.
  - Built a PriceUpdateV2 decoder, an offline verifier and reference `prove_touch` checks; replayed on mainnet bytecode.
- **Phoenix spike** (`spikes/phoenix/`):
  - Ran Hawkeye views on mainnet bytecode against a real trader snapshot.
  - Composed a Flight order with another instruction in one transaction.
  - Verified escrow and a user-granted `DEPOSIT_PERMISSION` (native Catch without an Ellipsis grant).
- **Calibration** (`research/calibration/`): two years of Binance 1-minute data for BTC, SOL and ETH. Produces touch vs close-beyond tables, smile (s) and loading (m) by k, an out-of-sample backtest, and event and weekend effects.
- **Monte Carlo launch gate** (`research/montecarlo/`):
  - Plan as written fails for Starter and Target at 15% leakage; passes with half seeds at λ ≥ 0.15–0.30.
  - The seed result is pending a re-run: the model treats pool value as equal to the seed.
- **Code, host-only:**
  - `crates/airbag_math` (76 tests), `crates/airbag_guard`, `crates/pm_amm_cpi`, and `programs/airbag_{rungs,vault,claims}`.
  - `cargo test --workspace`: 161 passed (217 with `--all-features`). IDLs build with `anchor idl build`.
  - Two adversarial reviews: `crates/airbag_math/REVIEW.md` and `docs/REVIEW-programs.md`, with R1–R7 fixed.
  - Not yet built for SBF: the Agave CLI is not installed.
- **Docs:**
  - outreach drafts (private correspondence, not published) and compliance drafts (`docs/compliance/`);
  - `docs/ARCHITECTURE.md`;
  - skeletons of `JUDGES.md`, `THREAT_MODEL.md` and `README.md`.
