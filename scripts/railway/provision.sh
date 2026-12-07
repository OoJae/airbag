#!/usr/bin/env bash
# Sets one Railway service's variables and keys from local files, without putting a value on a
# command line or in the output (docs/DEPLOY_RAILWAY.md §4). Dry run unless --apply.
#
#   scripts/railway/provision.sh vars <service> <env-file> [--apply]
#       every KEY=VALUE line of <env-file> (your filled-in copy of scripts/railway/<service>.env.example,
#       e.g. scripts/railway/.env.indexer, git-ignored by the root `.env.*` rule) → `railway variable set
#       KEY --stdin --service <service> --skip-deploys`. Refuses a value still holding a <placeholder>.
#       AIRBAG_KEY_* lines are refused: keys go through `keys`.
#   scripts/railway/provision.sh keys <service> [keys-dir=keys/devnet] [--apply]
#       the service's role keys, each piped from <keys-dir>/<role>.json to `railway variable set
#       AIRBAG_KEY_<ROLE> --stdin`. Which roles: archivist → prover; factory → factory, keeper;
#       pusher → pusher, print-BTC, print-SOL; indexer → admin (the optional faucet).
#
# Needs a linked project (`railway link`). Prints variable NAMES only, never values.
set -euo pipefail

apply=0
args=()
for a in "$@"; do
  if [ "$a" = "--apply" ]; then apply=1; else args+=("$a"); fi
done
set -- "${args[@]+"${args[@]}"}"
cmd="${1:-}"; svc="${2:-}"
[ -n "$cmd" ] && [ -n "$svc" ] || { sed -n '2,17p' "$0"; exit 2; }
case "$svc" in app|indexer|archivist|factory|pusher) ;; *) echo "unknown service $svc" >&2; exit 2 ;; esac

set_var() { # name, value on stdin
  if [ "$apply" = 1 ]; then
    railway variable set "$1" --stdin --service "$svc" --skip-deploys >/dev/null
    echo "set $1 on $svc"
  else
    cat >/dev/null
    echo "[dry run] would set $1 on $svc"
  fi
}

case "$cmd" in
  vars)
    file="${3:-}"
    [ -f "$file" ] || { echo "env file '$file' not found (copy scripts/railway/$svc.env.example and fill it in)" >&2; exit 2; }
    # pass 1: check every line before anything is sent
    keys_=(); vals_=(); bad=0
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in ''|'#'*) continue ;; esac
      key="${line%%=*}"
      val="${line#*=}"
      if ! [[ "$key" =~ ^[A-Z][A-Z0-9_]*$ ]]; then echo "a malformed line (not KEY=VALUE)" >&2; bad=1; continue; fi
      case "$key" in AIRBAG_KEY_*) echo "$key: keys are set with '$0 keys $svc', not from an env file: delete the line" >&2; bad=1; continue ;; esac
      case "$val" in *'<'*'>'*) echo "$key still holds a <placeholder>: fill it in or delete the line" >&2; bad=1; continue ;; esac
      if [ "$key" = "AIRBAG_SERVICE" ] && [ "$val" != "$svc" ]; then echo "AIRBAG_SERVICE in $file is not $svc" >&2; bad=1; fi
      keys_+=("$key"); vals_+=("$val")
    done < "$file"
    [ "$bad" = 0 ] || { echo "nothing set: fix the lines above" >&2; exit 3; }
    # pass 2: one `railway variable set NAME --stdin` per line
    for i in "${!keys_[@]}"; do printf '%s' "${vals_[$i]}" | set_var "${keys_[$i]}"; done
    echo "${#keys_[@]} variable(s) for $svc$([ "$apply" = 1 ] || echo ' (dry run: add --apply)')"
    ;;
  keys)
    dir="${3:-keys/devnet}"
    case "$svc" in
      archivist) roles="prover" ;;
      factory) roles="factory keeper" ;;
      pusher) roles="pusher print-BTC print-SOL" ;;
      indexer) roles="admin" ;;
      *) echo "$svc takes no keys" >&2; exit 2 ;;
    esac
    for r in $roles; do
      f="$dir/$r.json"
      [ -s "$f" ] || { echo "missing $f" >&2; exit 3; }
      name="AIRBAG_KEY_$(echo "$r" | tr 'a-z-' 'A-Z_')"
      set_var "$name" < "$f"
    done
    [ "$apply" = 1 ] || echo "(dry run: add --apply)"
    ;;
  *) sed -n '2,17p' "$0"; exit 2 ;;
esac
