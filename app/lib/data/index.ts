/**
 * The one place that decides which implementation backs each data source:
 * NEXT_PUBLIC_DATA=mock (default; demo data, nothing signed) or live (lib/data/live over
 * @airbag/sdk, on the cluster NEXT_PUBLIC_CLUSTER names). Pages do not change between the two.
 */
import type { DataSources } from "./sources";
import { type ChainEnv, readChainEnv } from "../chain/env";
import { MockClaimsSource } from "./mock/claims";
import { MockGeoLocator } from "./mock/geo";
import { MockMetricsSource } from "./mock/metrics";
import { MockPhoenixReader } from "./mock/phoenix";
import { MockPriceFeed } from "./mock/priceFeed";
import { MockProofSource } from "./mock/proofs";
import { MockMarketData } from "./mock/rungs";
import { createLiveSources } from "./live";

export type DataMode = ChainEnv["data"];

export function dataMode(): DataMode {
  return readChainEnv().data;
}

export function createMockSources(env: ChainEnv = readChainEnv()): DataSources {
  return {
    kind: "mock",
    env: { ...env, data: "mock" },
    priceFeed: new MockPriceFeed(),
    market: new MockMarketData(),
    phoenix: new MockPhoenixReader(),
    proofs: new MockProofSource(),
    metrics: new MockMetricsSource(),
    claims: new MockClaimsSource(),
    geo: new MockGeoLocator(),
  };
}

let singleton: DataSources | null = null;

export function getDataSources(): DataSources {
  if (!singleton) {
    const env = readChainEnv();
    singleton = env.data === "live" ? createLiveSources(env) : createMockSources(env);
  }
  return singleton;
}

export type { DataSources } from "./sources";
export * from "./types";
