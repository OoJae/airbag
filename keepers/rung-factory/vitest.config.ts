import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // tests run against the kit's sources, so `pnpm -r test` never needs a prior archivist build
    alias: { '@airbag/archivist-prover/kit': fileURLToPath(new URL('../archivist-prover/src/kit/index.ts', import.meta.url)) },
  },
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
