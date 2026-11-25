import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KeyPairSigner } from '@solana/kit';

import type { Chain } from '../../src/kit/chain.js';
import { type KitConfig, loadConfig } from '../../src/kit/config.js';
import { MemorySink } from '../../src/kit/log.js';
import { type Runtime, makeRuntime } from '../../src/kit/runtime.js';
import type { Migration } from '../../src/kit/store.js';

/** A config with no network sources (tests feed prints directly). */
export function testConfig(o: Partial<KitConfig> = {}): KitConfig {
  const { cfg } = loadConfig({ section: 'x', argv: [], env: {}, defaultStateDir: join(tmpdir(), `airbag-keeper-test-${process.pid}`) });
  return {
    ...cfg,
    prices: { ...cfg.prices, scrape: { ...cfg.prices.scrape, enabled: false }, push: { ...cfg.prices.push, enabled: false } },
    ...o,
  };
}

export function testRuntime(chain: Chain, payer: KeyPairSigner, migrations: Migration[], o: Partial<KitConfig> = {}, svc = 'test'): Runtime & { sink: MemorySink } {
  const sink = new MemorySink();
  const rt = makeRuntime(testConfig(o), { svc, migrations, payer, chain, pushChain: null, storePath: ':memory:', sink });
  return Object.assign(rt, { sink });
}
