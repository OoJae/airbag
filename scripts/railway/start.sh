#!/bin/sh
# Entrypoint of the root Dockerfile: one image, five Railway services (docs/DEPLOY_RAILWAY.md).
#
#   AIRBAG_SERVICE=app|indexer|archivist|factory|pusher   (or the first argument)
#   extra arguments replace the default command, e.g. `start.sh factory once --dry-run`
#
# Keys: each keeper's throwaway devnet keys arrive as Railway variables AIRBAG_KEY_<ROLE>
# (the keypair JSON array of keys/devnet/<role>.json, or its base58 secret). keys.mjs
# checks them, writes them as 0600 files under $AIRBAG_KEYS_TMPDIR (container-local, never
# the volume) and prints public keys only. They are then unset from the environment the
# service sees, and the service gets the usual *_KEYPAIR paths.
set -eu
cd /app

case "${1:-}" in
  app|indexer|archivist|factory|pusher) svc="$1"; shift ;;
  *) svc="${AIRBAG_SERVICE:-}" ;;
esac

KEYS_DIR="${AIRBAG_KEYS_TMPDIR:-/tmp/airbag-keys}"
export AIRBAG_DEPLOYMENT="${AIRBAG_DEPLOYMENT:-/app/app/public/deployments/devnet.json}"

keys() { node scripts/railway/keys.mjs "$KEYS_DIR" "$@"; }
have() { [ -s "$KEYS_DIR/$1.json" ]; }
drop_keys() {
  unset AIRBAG_KEY_PROVER AIRBAG_KEY_FACTORY AIRBAG_KEY_KEEPER AIRBAG_KEY_ADMIN \
        AIRBAG_KEY_PUSHER AIRBAG_KEY_PRINT_BTC AIRBAG_KEY_PRINT_SOL AIRBAG_KEY_PRINT_ETH 2>/dev/null || true
}
# keeper metrics + /healthz on Railway's PORT (healthcheck), on all interfaces
keeper_http() {
  export AIRBAG_METRICS_PORT="${AIRBAG_METRICS_PORT:-${PORT:-9464}}"
  export AIRBAG_METRICS_HOST="${AIRBAG_METRICS_HOST:-0.0.0.0}"
}

case "$svc" in
  app)
    drop_keys
    exec node scripts/railway/serve-static.mjs "${AIRBAG_STATIC_DIR:-/app/app/out}"
    ;;

  indexer)
    export AIRBAG_INDEXER_DB="${AIRBAG_INDEXER_DB:-/data/indexer.sqlite}"
    export AIRBAG_INDEXER_HOST="${AIRBAG_INDEXER_HOST:-0.0.0.0}"
    export AIRBAG_INDEXER_PORT="${AIRBAG_INDEXER_PORT:-${PORT:-8787}}"
    mkdir -p "$(dirname "$AIRBAG_INDEXER_DB")"
    # the devnet faucet route (POST /v1/devnet/faucet) only when the admin key is given
    if [ -n "${AIRBAG_KEY_ADMIN:-}" ]; then
      keys admin
      export AIRBAG_FAUCET_KEYPAIR="$KEYS_DIR/admin.json"
    fi
    drop_keys
    [ $# -gt 0 ] || set -- run
    exec node indexer/dist/main.js "$@"
    ;;

  archivist)
    export AIRBAG_STATE_DIR="${AIRBAG_STATE_DIR:-/data/archivist}"
    mkdir -p "$AIRBAG_STATE_DIR"
    keys prover
    if have prover; then export AIRBAG_KEYPAIR="$KEYS_DIR/prover.json"; fi
    drop_keys
    keeper_http
    [ $# -gt 0 ] || set -- run
    exec node keepers/archivist-prover/dist/main.js "$@"
    ;;

  factory)
    export AIRBAG_STATE_DIR="${AIRBAG_STATE_DIR:-/data/factory}"
    export AIRBAG_SCHEDULE="${AIRBAG_SCHEDULE:-/app/keepers/rung-factory/config/recoverable-first.json}"
    mkdir -p "$AIRBAG_STATE_DIR"
    keys factory keeper
    if have factory; then export AIRBAG_FACTORY_KEYPAIR="$KEYS_DIR/factory.json"; fi
    if have keeper; then export AIRBAG_KEEPER_KEYPAIR="$KEYS_DIR/keeper.json"; fi
    drop_keys
    keeper_http
    [ $# -gt 0 ] || set -- run
    exec node keepers/rung-factory/dist/main.js "$@"
    ;;

  pusher)
    assets="${AIRBAG_PUSHER_ASSETS:-BTC,SOL}"
    roles="pusher"
    for a in $(echo "$assets" | tr ',' ' '); do roles="$roles print-$a"; done
    # shellcheck disable=SC2086
    keys $roles
    # `airbag devnet pusher` loads keys/devnet/<role>.json from this directory
    export AIRBAG_DEVNET_KEYS="$KEYS_DIR"
    drop_keys
    [ $# -gt 0 ] || set -- devnet pusher --every "${AIRBAG_PUSHER_EVERY_S:-3}" --assets "$assets"
    exec node cli/dist/main.js "$@"
    ;;

  *)
    echo "start.sh: set AIRBAG_SERVICE to app, indexer, archivist, factory or pusher (got '${svc}')" >&2
    exit 2
    ;;
esac
