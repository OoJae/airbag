/**
 * Program ids, external accounts and protocol constants.
 *
 * Every external id is copied from crates/airbag_guard/src/ids.rs, which cites its
 * source per constant (spikes/pm-amm/INTERFACE.md, spikes/oracles/NOTES.md,
 * spikes/phoenix/NOTES.md); test/constants.test.ts re-reads ids.rs and fails if
 * they drift. Airbag's own ids are the real program ids (docs/ARCHITECTURE.md §1;
 * not yet deployed to a public cluster). Pass other ids through `AirbagIds` if needed.
 */
import { type Address, address } from '@solana/kit';

/** Airbag program ids. */
export interface AirbagIds {
  rungs: Address;
  vault: Address;
  claims: Address;
}

/**
 * The real Airbag program ids (equal to crates/airbag_guard/src/ids.rs). The name
 * predates the real ids and is kept so callers do not change.
 */
export const PLACEHOLDER_IDS: AirbagIds = {
  rungs: address('AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2'),
  vault: address('AirVE1A5tkzCBy4RqznqPXvVQW47um1w79mMRFXhqsB6'),
  claims: address('AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe'),
};

export const SYSTEM_PROGRAM = address('11111111111111111111111111111111');
export const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ASSOCIATED_TOKEN_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const BPF_LOADER_UPGRADEABLE = address('BPFLoaderUpgradeab1e11111111111111111111111');
export const SYSVAR_INSTRUCTIONS = address('Sysvar1nstructions1111111111111111111111111');
export const SYSVAR_RENT = address('SysvarRent111111111111111111111111111111111');
export const COMPUTE_BUDGET_PROGRAM = address('ComputeBudget111111111111111111111111111111');
export const TOKEN_METADATA_PROGRAM = address('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
export const USDC_MINT = address('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');

// pm-AMM by PREDICT (INTERFACE.md §1)
export const PM_AMM_PROGRAM = address('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y');
export const PM_AMM_PROGRAM_DATA = address('4wBVEijk6s6F9NuYmTRxbMWPfAaFXRsNq54haAf88piF');
export const PM_AMM_DEPLOY_SLOT = 457_158_853n;
export const PM_AMM_PROTOCOL_DAO = address('4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph');
export const PM_AMM_DAO_USDC_ATA = address('HdLPMNJ9M65hzrDbzAyeBZAuLz95fq61C9xUCRv65QN6');

// Pyth (oracles NOTES.md §1.1)
export const PYTH_RECEIVER_CORE = address('rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ');
export const PYTH_RECEIVER_CORE_PROGRAM_DATA = address('96QrNCjmh32H9quY9DX4NEH81nECVsbkATBDZeoVbvLV');
export const PYTH_RECEIVER_PRO = address('rec2HHDDnjLfj4kE7VyEtFA1HPGQLK33259532cRyHp');
export const PYTH_RECEIVER_PRO_PROGRAM_DATA = address('3UV7w2yTaqVcUAbWm1KUXdcE1Ziw8CfyyCpZvhKFkPfX');
export const PYTH_WORMHOLE_CORE = address('HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ');
export const PYTH_WORMHOLE_CORE_PROGRAM_DATA = address('CmumsQAU6TvqW2VLFVySBjQYKqKDeUPMBVdrxJ2YoK1');
export const PYTH_WORMHOLE_PRO = address('HDw2E7P8X1SkCyjvoGsfBGAVUutKcj874bXjHrpVYrVL');
export const PYTH_WORMHOLE_PRO_PROGRAM_DATA = address('9hLWdeVhSG9ufuQFA5d6zUoZ6qXoMRWrS8i4HGFHnR1x');
export const PYTH_PUSH_ORACLE_CORE = address('pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT');
export const PYTH_PUSH_ORACLE_PRO = address('pyt2F414BA6dPttK6RddPZUdHfapoBN24GL5wbrPCou');

/** Pyth feed ids (hex, no 0x). */
export const FEED_IDS = {
  BTC: 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43',
  ETH: 'ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace',
  SOL: 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d',
} as const;

// Chainlink Data Streams (oracles NOTES.md §4)
export const CHAINLINK_VERIFIER = address('Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c');
export const CHAINLINK_VERIFIER_PROGRAM_DATA = address('ARpB7g1R3hsySq5rYg4ApH5r9UMCpgAUdeWGcv9XSNwd');
export const CHAINLINK_VERIFIER_ACCOUNT = address('HJR45sRiFdGncL69HVzRK4HLS2SXcVW3KeTPkp2aFmWC');
export const CHAINLINK_ACCESS_CONTROLLER = address('7mSn5MoBjyRLKoJShgkep8J17ueGG8rYioVAiSg5YWMF');

// Phoenix (phoenix NOTES.md §1, §2.1, §4.4)
export const PHOENIX_PROGRAM = address('EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih');
export const HAWKEYE_PROGRAM = address('RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj');
export const HAWKEYE_PROGRAM_DATA = address('Gv1WgG864CQqF5vedJVbpnhpRpRbTW1A7SyARzSw9B4Y');
export const FLIGHT_PROGRAM = address('F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W');
export const EMBER_PROGRAM = address('EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy');
export const PHOENIX_USDC_MINT = address('PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A');

/**
 * Asset index = position in `Config.params.assets` (airbag_rungs
 * logic::default_config_params: "index = asset id: 0 SOL, 1 BTC, 2 ETH (Phoenix ids)").
 */
export const ASSET = { SOL: 0, BTC: 1, ETH: 2 } as const;
export type AssetSymbol = keyof typeof ASSET;

export const DIRECTION = { DOWN: 0, UP: 1 } as const;
export const PRODUCT_CLASS = { COVER: 0, LADDER: 1 } as const;

/** `stage_write` limits (airbag_rungs state.rs: STAGE_KIND_*, STAGE_CHUNK_MAX). */
export const STAGE_KIND_CONFIG = 0;
export const STAGE_KIND_TABLES = 1;
export const STAGE_CHUNK_MAX = 620;

/** Solana's packet limit for a serialized transaction (CU_TABLE §0). */
export const PACKET_DATA_SIZE = 1232;

/** prove_touch: claims per transaction admitted by the 64-account lock limit (CU_TABLE §1). */
export const MAX_PROVE_CLAIMS_PER_TX = 20;
/** expire_batch: claims per transaction (CU_TABLE §1). */
export const MAX_EXPIRE_CLAIMS_PER_TX = 43;
/** settle_rungs: rungs per transaction (heap bound, CU_TABLE §1). */
export const MAX_SETTLE_RUNGS_PER_TX = 25;
