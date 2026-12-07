# syntax=docker/dockerfile:1
#
# One image for every Airbag devnet service on Railway (docs/DEPLOY_RAILWAY.md):
#   app | indexer | archivist | factory | pusher, picked at run time by AIRBAG_SERVICE
#   (scripts/railway/start.sh). No Rust toolchain: the WASM modules are committed
#   (clients/ts/wasm/airbag_wasm.wasm, app/public/wasm/airbag_verify.wasm) and the
#   SDK's build skips cargo when its module is present (`build-wasm.mjs --if-missing`).
#
# Build args (Railway passes a service variable to the build only when it is declared
# here with ARG):
#   AIRBAG_SERVICE      "app" also builds the Next.js static export (app/out); any other
#                       value skips it, so the four Node services build ~1 min faster.
#   NEXT_PUBLIC_*       inlined into the static export at build time (app service only).
#                       Never put a secret in one: it ships in the browser bundle.
#
# No cache mounts on purpose: Railway requires `id=s/<service-id>-…`, which would tie
# this shared Dockerfile to one service.

ARG NODE_IMAGE=node:26.0.0-bookworm-slim

# ---------------------------------------------------------------------------- build
FROM ${NODE_IMAGE} AS build
ENV CI=true NEXT_TELEMETRY_DISABLED=1
# Node ≥ 25 no longer ships corepack: install the pinned pnpm (package.json "packageManager").
RUN npm install -g pnpm@11.1.2 --no-fund --no-audit && npm cache clean --force
WORKDIR /app

# manifests first, so a source change does not re-download the dependencies
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY clients/ts/package.json clients/ts/
COPY keepers/archivist-prover/package.json keepers/archivist-prover/
COPY keepers/rung-factory/package.json keepers/rung-factory/
COPY indexer/package.json indexer/
COPY cli/package.json cli/
COPY app/package.json app/
RUN pnpm install --frozen-lockfile --store-dir=/pnpm-store

COPY . .

# The WASM engine must come from the repository, never from a compiler in the image.
RUN test -s clients/ts/wasm/airbag_wasm.wasm && test -s clients/ts/wasm/manifest.json \
 && test -s app/public/wasm/airbag_verify.wasm \
 && ! command -v cargo && ! command -v rustc \
 && echo "wasm: committed modules present, no Rust toolchain in the image"

# SDK (+ committed WASM) -> archivist-prover (+ kit) -> rung-factory, indexer, CLI
RUN pnpm --filter "!@airbag/app" -r run build

ARG AIRBAG_SERVICE=""
ARG NEXT_PUBLIC_DATA
ARG NEXT_PUBLIC_AIRBAG_DATA
ARG NEXT_PUBLIC_CLUSTER
ARG NEXT_PUBLIC_RPC_URL
ARG NEXT_PUBLIC_AIRBAG_MANIFEST_URL
ARG NEXT_PUBLIC_INDEXER_URL
ARG NEXT_PUBLIC_PERP_API_URL
ARG NEXT_PUBLIC_GEO_URL
ARG NEXT_PUBLIC_PRIVY_APP_ID
ARG NEXT_PUBLIC_KORA_URL
ARG NEXT_PUBLIC_PRICE_POLL_MS
ARG NEXT_PUBLIC_MOCK_COUNTRY
RUN if [ "$AIRBAG_SERVICE" = "app" ]; then \
      echo "app build: data=${NEXT_PUBLIC_DATA:-mock} cluster=${NEXT_PUBLIC_CLUSTER:-localnet} indexer=${NEXT_PUBLIC_INDEXER_URL:-none} geo=${NEXT_PUBLIC_GEO_URL:+set}" \
      && pnpm --filter @airbag/app run build \
      && test -s app/out/index.html; \
    else \
      mkdir -p app/out && echo "AIRBAG_SERVICE=${AIRBAG_SERVICE:-unset}: app static export skipped"; \
    fi

# ---------------------------------------------------------------------------- prod deps
# Production dependencies only, for the four Node services (the app is served as static
# files and needs no node_modules at run time). Offline from the build stage's store.
FROM ${NODE_IMAGE} AS deps
ENV CI=true
RUN npm install -g pnpm@11.1.2 --no-fund --no-audit && npm cache clean --force
WORKDIR /app
COPY --from=build /pnpm-store /pnpm-store
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY clients/ts/package.json clients/ts/
COPY keepers/archivist-prover/package.json keepers/archivist-prover/
COPY keepers/rung-factory/package.json keepers/rung-factory/
COPY indexer/package.json indexer/
COPY cli/package.json cli/
COPY app/package.json app/
RUN pnpm install --prod --frozen-lockfile --offline --store-dir=/pnpm-store --filter "!@airbag/app" \
 && rm -rf app

# ---------------------------------------------------------------------------- runtime
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app ./
COPY --from=build /app/clients/ts/dist clients/ts/dist
COPY --from=build /app/clients/ts/wasm clients/ts/wasm
COPY --from=build /app/keepers/archivist-prover/dist keepers/archivist-prover/dist
COPY --from=build /app/keepers/archivist-prover/config keepers/archivist-prover/config
COPY --from=build /app/keepers/rung-factory/dist keepers/rung-factory/dist
COPY --from=build /app/keepers/rung-factory/config keepers/rung-factory/config
COPY --from=build /app/indexer/dist indexer/dist
COPY --from=build /app/cli/dist cli/dist
# the deployment manifest the keepers, the indexer and the pusher read (AIRBAG_DEPLOYMENT)
COPY --from=build /app/app/public/deployments app/public/deployments
# the static export (empty unless AIRBAG_SERVICE=app)
COPY --from=build /app/app/out app/out
COPY scripts/railway scripts/railway
# cli/src/util/paths.ts finds the repository root by `programs/` + `Cargo.toml` at import
# time; the CLI fails to load without them (reported: a container-only workaround).
COPY Cargo.toml ./
RUN mkdir -p programs /data && chmod 0755 scripts/railway/start.sh

# Railway runs this with no arguments (AIRBAG_SERVICE picks the service); locally
# `docker run <image> factory once --dry-run` passes arguments through. Railway sends
# SIGTERM on redeploy; start.sh execs node, which handles it.
ENTRYPOINT ["/app/scripts/railway/start.sh"]
