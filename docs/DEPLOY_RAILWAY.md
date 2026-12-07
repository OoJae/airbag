# Airbag devnet on Railway

> **Update 2026-12-07.** The Hermes-free mirror source has landed (commit "Free devnet price source (Pyth Pro mirror) and off-chain gate parity"). With `AIRBAG_PRINT_SOURCE=mirror` the pusher re-posts mainnet's signed Pyth Pro prints on devnet and serves them on `AIRBAG_MIRROR_SERVE`; the archivist and factory read them from `AIRBAG_MIRROR_URL`. None of them needs `HERMES_API_KEY` on devnet any more. The statements below about keepers refusing to start without Hermes describe the `pre-hackathon-2026-11-25` code. The hosted devnet ended up on a small self-managed VPS running this same image and these same variables, because Railway's included usage was already spent; the Railway steps here still work.

Status 2026-12-06 (UTC). **Packaging only.** No Railway project, service, variable or volume exists yet. Nothing was deployed or linked, and nothing was sent to devnet or mainnet. The image was built and every service was started locally from a clean export of `pre-hackathon-2026-11-25` (§9).

Five services run from **one image**, built by the root `Dockerfile`. They share one start command, `scripts/railway/start.sh`, and the variable `AIRBAG_SERVICE` picks the service at run time. So the per-service settings are mostly variables. That matters because Railway no longer lets new services use Config as Code (§3).

| service | `AIRBAG_SERVICE` | runs | HTTP | volume | keys (`AIRBAG_KEY_*`) |
|---|---|---|---|---|---|
| app | `app` | `serve-static.mjs app/out`, the Next.js static export | public domain, port 8080, healthcheck `/` | none | none |
| indexer | `indexer` | `node indexer/dist/main.js run` | public domain, port 8787, healthcheck `/health` | `/data` (`AIRBAG_INDEXER_DB=/data/indexer.sqlite`) | `ADMIN`, only for the faucet route (optional) |
| archivist | `archivist` | `node keepers/archivist-prover/dist/main.js run` | no domain; `/healthz` on 9464 | `/data` (`AIRBAG_STATE_DIR=/data/archivist`) | `PROVER` |
| factory | `factory` | `node keepers/rung-factory/dist/main.js run`, Recoverable-first schedule | no domain; `/healthz` on 9464 | `/data` (`AIRBAG_STATE_DIR=/data/factory`) | `FACTORY`, `KEEPER` |
| pusher | `pusher` | `node cli/dist/main.js devnet pusher --every 3 --assets BTC,SOL` | none | none | `PUSHER`, `PRINT_BTC`, `PRINT_SOL` |

Files:
- `Dockerfile`
- `.dockerignore`
- `scripts/railway/`: `start.sh`, `keys.mjs`, `serve-static.mjs`, `provision.sh`, and the five `<service>.env.example` templates
- this document

## 1. The image

The `Dockerfile` has three stages on `node:26.0.0-bookworm-slim`. Node 26 is the version the keepers were developed on; the engines need ≥ 22.13 for `node:sqlite`.

1. **build:**
   - Installs pnpm 11.1.2 with npm, because Node ≥ 25 ships no corepack.
   - Runs `pnpm install --frozen-lockfile`, then `pnpm --filter "!@airbag/app" -r run build`. The order is SDK → archivist-prover (+ kit) → rung-factory, indexer, CLI.
   - Builds the Next.js export (`app/out`) with the `NEXT_PUBLIC_*` build args **only when the build arg is `AIRBAG_SERVICE=app`**. The other four services skip it.
2. **deps:** `pnpm install --prod --offline`, from the build stage's store, without the app.
3. **runtime:**
   - production `node_modules` and every package's `dist/`;
   - the keepers' `config/`, `clients/ts/wasm/`, the manifests in `app/public/deployments/`, `app/out` and `scripts/railway/`;
   - `Cargo.toml` and an empty `programs/`, which the CLI needs to find the repository root (§10).

   `ENTRYPOINT` is `start.sh`. Railway runs it with no arguments. Locally, `docker run <image> factory once --dry-run` passes the arguments through.

**No Rust.** Both WASM modules are committed: the quote engine (`clients/ts/wasm/airbag_wasm.wasm` + `manifest.json`) and the browser verifier (`app/public/wasm/airbag_verify.wasm`). `clients/ts` runs `build-wasm.mjs --if-missing`, which skips cargo when the module is present ("wasm/airbag_wasm.wasm present; not rebuilding" in the build log). `app/scripts/sync-assets.mjs` only copies files and checks their sha256. The build stage asserts that the modules exist and that neither `cargo` nor `rustc` is on the PATH.

**Build args.**
- Railway passes a service variable to a Dockerfile build only when the Dockerfile declares it with `ARG`.
- Declared: `AIRBAG_SERVICE` and the 12 `NEXT_PUBLIC_*` variables the app reads.
- Keys and API keys are never declared, so they never reach an image layer.

**No cache mounts.** Railway requires `--mount=type=cache,id=s/<service-id>-…`, which would tie the shared Dockerfile to one service. Builds are free on Railway (§5), so this costs only build time.

**`.dockerignore`** keeps these out of the build context:
- secrets: `keys/`, `.env*`, `.private/`, `wallets/`, keypair files;
- generated or local material: `.git`, `node_modules`, `target/`, `dist/`, `.next/`, `app/out`;
- state and runs: `scripts/.qa`, `scripts/localnet/.state`, `scripts/devnet/.state` and `.rehearsal`, `scripts/demo/.runs`, every `.state/`;
- directories no TypeScript build reads: `research/`, `spikes/`, `tests/`, `crates/`, `programs/`, `idls/`.

## 2. Keys

The keepers, the CLI and the indexer load Solana CLI keypair **files**. On Railway each key is a **variable that holds the content of `keys/devnet/<role>.json`**: the JSON array of 64 numbers. Base58 of the same 64 bytes is accepted too.

At start, `scripts/railway/keys.mjs`:
- parses the value and checks that the public half matches the secret half (Ed25519, `node:crypto`);
- checks the key against the manifest in the image (`roles.<role>`, `printAccounts.<ASSET>`). A key pasted into the wrong variable stops the service (exit 5) instead of sending from the wrong wallet;
- writes `/tmp/airbag-keys/<role>.json` (directory 0700, file 0600). This path is container-local, never the volume;
- prints the role and the **public key only**. No error message quotes the value. It does not even pass on `JSON.parse` errors, because those would quote it.

`start.sh` then points the usual path variables at those files and **unsets every `AIRBAG_KEY_*`** before it `exec`s the service. Tested: the service process sees none of them (§9).

| variable | file | service | becomes |
|---|---|---|---|
| `AIRBAG_KEY_PROVER` | `keys/devnet/prover.json` | archivist | `AIRBAG_KEYPAIR` |
| `AIRBAG_KEY_FACTORY` | `keys/devnet/factory.json` | factory | `AIRBAG_FACTORY_KEYPAIR` |
| `AIRBAG_KEY_KEEPER` | `keys/devnet/keeper.json` | factory | `AIRBAG_KEEPER_KEYPAIR` |
| `AIRBAG_KEY_PUSHER` | `keys/devnet/pusher.json` | pusher | `AIRBAG_DEVNET_KEYS=/tmp/airbag-keys` |
| `AIRBAG_KEY_PRINT_BTC`, `AIRBAG_KEY_PRINT_SOL` | `keys/devnet/print-BTC.json`, `print-SOL.json` | pusher | same directory |
| `AIRBAG_KEY_ADMIN` | `keys/devnet/admin.json` | indexer, **optional** | `AIRBAG_FAUCET_KEYPAIR` (enables `POST /v1/devnet/faucet`) |

These keys never go to Railway: `deployer`, `guardian`, `treasury`, `usdc-mint`.

**The admin key is the lead's decision.** It is the dUSDC mint authority and also Config admin (docs/DEVNET.md §10, §15.4), so giving it to the indexer gives the indexer both. Without it, the faucet route answers 404 and testers get dUSDC from `airbag devnet faucet <wallet>`, run locally.

**Set the keys without printing them.**
- `scripts/railway/provision.sh keys <service> <keys-dir> --apply` pipes each file into `railway variable set AIRBAG_KEY_<ROLE> --stdin --service <service> --skip-deploys`. No value goes on a command line, into shell history or into the output.
- Then **seal** each `AIRBAG_KEY_*` in the dashboard (variable menu → Seal). Nobody can read a sealed value back through the UI, the CLI or the API.
- Never run `railway variable list --kv` or `--json` on these services: they print the raw values of unsealed variables.

`keys/devnet/print-*.json` signed only the creation of the two price accounts; since then the pusher key has been their write authority. `airbag devnet pusher` still loads them, so they go to the pusher.

## 3. Railway configuration

**New services cannot use Config as Code.** Railway's docs (read 2026-12-06):
- `railway.json` / `railway.toml` are deprecated. Services created now cannot opt in, and Railway stops reading existing files on 2027-01-01.
- Their replacement is Infrastructure as Code (`.railway/railway.ts`, `railway config plan|apply`). Its docs do not cover local-directory sources (`railway up`), restart policy, serverless or resource limits.
- The Railway MCP's `update-service` also refuses a config file path for new services.

So this setup uses no config file:
- **Start command:** the image's `ENTRYPOINT` dispatches on `AIRBAG_SERVICE`. Nothing to set.
- **Variables, volumes, domains:** the Railway CLI (§6).
- **Healthcheck, serverless, resource limits, restart policy:** set once per service, either in the dashboard (service → Settings → Deploy) or with the Railway MCP `update-service` tool, using the field names below.

| service | `healthcheckPath` | `healthcheckTimeout` | `sleepApplication` | `limits` (per replica) | `restartPolicyType` / `restartPolicyMaxRetries` |
|---|---|---|---|---|---|
| app | `/` | 60 | **true** (serverless) | `{vCPUs: 0.25, memoryGB: 0.25}` | `ON_FAILURE` / 10 |
| indexer | `/health` | 120 | false | `{vCPUs: 0.5, memoryGB: 0.5}` | `ON_FAILURE` / 25 |
| archivist | `/healthz` | 300 | false | `{vCPUs: 0.5, memoryGB: 0.5}` | `ON_FAILURE` / 25 |
| factory | `/healthz` | 300 | false | `{vCPUs: 0.5, memoryGB: 0.5}` | `ON_FAILURE` / 25 |
| pusher | none | — | false | `{vCPUs: 0.25, memoryGB: 0.25}` | `ON_FAILURE` / 25 |

**Healthchecks** run **only at deploy time**; Railway does not monitor them afterwards. They hit `PORT`, which the templates set.
- A keeper answers `/healthz` with 200 once its first tick has completed (`healthy()`: a tick within max(30 s, 10 ticks)). A keeper that hangs at start therefore fails its deploy instead of looking live.
- Railway's docs do not say whether it healthchecks a service that has no public domain. If a keeper deploy waits on the healthcheck while its logs show ticks, remove that keeper's healthcheck path. The keepers do not need one to run.

**Limits** cap a runaway; they reserve nothing, and billing is for what is used. 0.5 GB is about 3× the measured need (§5).

**Restart policy.**
- Railway's default is already `ON_FAILURE` with 10 retries.
- Without a Hermes key, a keeper on devnet exits 4 at once and goes through its retries in a few seconds of CPU.
- A long-running service is better with more retries, so that RPC trouble over 9 days does not leave it down.

**Serverless (app only).**
- The app sleeps after 5–10 minutes without outbound traffic and wakes on the next request. The first request may get a 502 or a cold start of about 1 s.
- The indexer and the keepers poll the chain continuously, so they never sleep. Do not enable serverless for them.

## 4. Variables

There is one template per service, with placeholders only: `scripts/railway/{app,indexer,archivist,factory,pusher}.env.example`.
1. Copy each to `scripts/railway/.env.<service>`. That name is git-ignored by the root `.env.*` rule and kept out of the image by `.dockerignore`.
2. Fill it in and delete the `AIRBAG_KEY_*` lines.
3. Run:

```bash
scripts/railway/provision.sh vars indexer scripts/railway/.env.indexer            # dry run: names only
scripts/railway/provision.sh vars indexer scripts/railway/.env.indexer --apply    # one `railway variable set NAME --stdin` per line
scripts/railway/provision.sh keys indexer ~/Desktop/solana/keys/devnet --apply     # AIRBAG_KEY_* from the key files
```

`provision.sh`:
- checks the whole file before it sends anything;
- refuses a value that still holds a `<placeholder>`;
- refuses `AIRBAG_KEY_*` lines, because keys go through `keys`;
- sends every value on stdin, prints names only, and passes `--skip-deploys`.

What each service needs (the templates carry the comments):

- **all:**
  - `AIRBAG_SERVICE`;
  - `AIRBAG_DEPLOYMENT=/app/app/public/deployments/devnet.json`, the committed manifest in the image. `start.sh` defaults to it.
- **app (build time):**
  - `NEXT_PUBLIC_DATA=live`, `NEXT_PUBLIC_CLUSTER=devnet`, `NEXT_PUBLIC_INDEXER_URL=https://<indexer domain>`;
  - `NEXT_PUBLIC_GEO_URL` (§8);
  - optional `NEXT_PUBLIC_RPC_URL`. It is public: it ships in the bundle;
  - optional `NEXT_PUBLIC_PRICE_POLL_MS`.

  At run time it needs `PORT=8080`.
- **indexer:**
  - `AIRBAG_CLUSTER=devnet`, `AIRBAG_RPC_URL`;
  - `AIRBAG_INDEXER_DB=/data/indexer.sqlite`;
  - `PORT=8787` and `AIRBAG_INDEXER_PORT=8787`, `AIRBAG_INDEXER_HOST=0.0.0.0`, `AIRBAG_INDEXER_CORS`;
  - `AIRBAG_INDEXER_RPS=4`;
  - **`AIRBAG_INDEXER_BACKFILL_MIN_SLOT`**: the slot of our first program deploy. Without it, the indexer back-fills the pm-AMM's whole devnet history (§9);
  - `AIRBAG_TEAM_WALLETS`;
  - for the faucet: `AIRBAG_KEY_ADMIN`, `AIRBAG_FAUCET_AMOUNT` and **`AIRBAG_FAUCET_TRUST_PROXY=1`**. Behind Railway's edge every request arrives from the proxy's address (§10).
- **archivist, factory:**
  - `AIRBAG_CLUSTER=devnet`, `AIRBAG_RPC_URL`;
  - `AIRBAG_STATE_DIR=/data/<service>`;
  - `HERMES_API_KEY`, required at `pre-hackathon-2026-11-25`;
  - `AIRBAG_PUSH_READS=false`, `AIRBAG_PRINT_RPC_URL`;
  - `PORT=9464` and `AIRBAG_METRICS_PORT=9464`, `AIRBAG_METRICS_HOST=0.0.0.0`;
  - factory only: `AIRBAG_SCHEDULE=/app/keepers/rung-factory/config/recoverable-first.json`, `AIRBAG_PRESET=recoverable-first`.

  The templates also carry `AIRBAG_PRINT_SOURCE=mirror` + `MAINNET_RPC_URL`, commented out, for when the final code gives the keepers the Hermes-free source too.
- **pusher:**
  - `AIRBAG_DEVNET_RPC_URL`, `AIRBAG_PUSHER_EVERY_S=3`, `AIRBAG_PUSHER_ASSETS=BTC,SOL`;
  - the print source: **`AIRBAG_PRINT_SOURCE=mirror` + `MAINNET_RPC_URL`**, the Hermes-free mode being added. `start.sh` passes the environment through and adds no flag for it. Or `HERMES_API_KEY`, for the behaviour at `pre-hackathon-2026-11-25`.
- **`NODE_OPTIONS`:** a V8 heap cap per service (48–256 MB), plus `--disable-warning=ExperimentalWarning` for `node:sqlite`.

Treat `HERMES_API_KEY`, `MAINNET_RPC_URL` and any provider RPC URL that carries a key as secrets too, and seal them.

**RPC load.**
- Four services poll devnet. The public endpoint `api.devnet.solana.com` is rate-limited per IP.
- Railway's outbound addresses are not static, and probably shared, so 429s are likely at the keepers' tick rate.
- Safer: a provider devnet RPC for `AIRBAG_RPC_URL` (keepers) and `AIRBAG_DEVNET_RPC_URL` (pusher). The indexer can stay on the public endpoint at 4 rps.

## 5. Sizing and cost

**Rates.** From Railway's published pricing ([plans](https://docs.railway.com/pricing/plans), read 2026-12-06):

| resource | rate |
|---|---|
| RAM | $10 / GB / month ($0.000231 / GB / min) |
| CPU | $20 / vCPU / month ($0.000463 / vCPU / min) |
| volumes | $0.15 / GB / month, for the storage used |
| egress | $0.05 / GB |

- Hobby costs $5 a month and **includes $5 of usage**. Usage above that is billed.
- Builds are free: "Railway does not charge for build CPU, memory, base-image downloads, image exports, or image storage."
- A hard usage limit can be no lower than **$10** ([cost control](https://docs.railway.com/pricing/cost-control)).

Nine days (Mon 7 → Wed 16 Dec, 12,960 min) cost **$2.99 per GB of RAM** and **$6.00 per vCPU**.

| service | measured locally (§9) | sizing used (RSS, average CPU) | 9 days |
|---|---|---|---|
| app | 45–63 MB RSS serving, about 0 CPU | 64 MB, ~0 | $0.19 if always awake; ≈ $0.05 with serverless |
| indexer | 86–102 MB RSS; 1.1 % of a vCPU while back-filling devnet pm-AMM (5 min) | 120 MB, 0.015 vCPU | $0.45 |
| archivist | 97 MB at load (`status`); `run` refuses without Hermes at `pre-hackathon-2026-11-25` | 180 MB (3 h of payloads in memory), 0.03 vCPU | $0.72 |
| factory | 92 MB at load (`plan`); `run` refuses without Hermes | 160 MB, 0.03 vCPU | $0.66 |
| pusher | 92 MB at load; refuses without Hermes | 110 MB, 0.02 vCPU | $0.45 |
| volumes | indexer DB grows ≈ 150 MB/day (all devnet pm-AMM transactions, ≈ 7 KB each, ≈ 13/min observed) | ≤ 1.5 GB at the end | ≈ $0.05 |
| egress | — | ≤ 2 GB (pusher posts, RPC requests, app pages) | ≤ $0.10 |
| **total** | | **0.63 GB, 0.095 vCPU** | **≈ $2.6**; ≈ $2.5 with the app asleep |

**Uncertainty.**
- The keepers' live CPU could not be measured at `pre-hackathon-2026-11-25`, because they refuse to run without Hermes.
- With 1.5× the RAM and 2× the CPU, the total is ≈ $4.1, still under $5.
- Check the real figures on day 1 with `railway metrics --service <s>` and adjust.

**How it stays lean:**
- one image, no database service (SQLite on volumes);
- heap caps in `NODE_OPTIONS`;
- a static app server that sleeps when idle;
- no domains or healthchecks beyond what is needed;
- one replica each, in one region;
- per-replica limits as a runaway cap.

**The $5 is already spent this period (read-only `railway usage`, 2026-12-06).**
- The workspace's billing period Nov 9 – Dec 9, 2026 shows **$54.31 used, estimate $62.45**, from other projects. The largest are opentab $23.76, cadence $8.99, vigil-keel $6.99 and curb $5.12.
- The $5 of included usage is long gone. Airbag's usage on Dec 7–9 (≈ $0.65) is billed on top.
- From Dec 9 the new period's $5 goes to whatever runs. At the current rate of about $2/day, the other projects use it up in 2–3 days.
- **So "$0 extra" is only possible if the other projects are stopped or removed before Dec 9. Otherwise Airbag's ≈ $2.6 is all extra.** That is the owner's call.
- **Do not set a low hard limit.** The minimum is $10, and current usage is already $54. A hard limit takes **all** workloads in the workspace offline when reached, including Airbag during judging.
- Use an email alert instead (`railway usage limit set --target workspace --soft <amount>`). Watch spend with `railway usage projects`.

## 6. Deploy, step by step

### 6.0 Decisions first (lead/owner)
- the billing note above;
- the geofence (§8);
- whether the indexer gets the admin key (the faucet);
- a provider RPC;
- Hermes key or mirror mode;
- pusher cadence (3 s ≈ 0.29 SOL/day, 5 s ≈ 0.17 SOL/day, DEVNET.md §8).

### 6.1 Devnet comes first (docs/DEVNET.md; none of it runs on Railway)
1. The final code is merged. Run `scripts/devnet/build.sh`.
2. Fund the deployer, then `devnet pins --write`. Deploy the three programs (scripts/devnet/deploy.md), then `devnet status`.
3. Run `devnet mint --dry-run`, then `devnet mint`. Run `devnet bootstrap --dry-run --simulate`, then `devnet bootstrap`. The manifest is now `status: deployed`.
4. Note the slot of the first program deploy for `AIRBAG_INDEXER_BACKFILL_MIN_SLOT`: `solana --url devnet program show AirRsqwKxr5Ggo48HH5YukQAQLE6EvvSQk7SbqH6toN2` prints "Last Deployed In Slot".
5. **Commit `app/public/deployments/devnet.json`.** The image bakes it in, `keys.mjs` checks the keys against its `roles`, and the app reads it.
6. Commit the packaging too: `Dockerfile`, `.dockerignore`, `scripts/railway/`. Optionally run a last local check: `scripts/devnet/run.sh factory once --dry-run`.

### 6.2 A clean, slim export of that commit
It holds only what the image needs: 7.4 MB instead of 35 MB for each `railway up` upload.

```bash
cd ~/Desktop/solana
SHA=$(git rev-parse HEAD)          # the commit with the deployed manifest and the packaging
OUT=/tmp/airbag-railway; rm -rf "$OUT"; mkdir -p "$OUT"
git archive "$SHA" Dockerfile .dockerignore .gitignore package.json pnpm-lock.yaml pnpm-workspace.yaml Cargo.toml \
  clients/ts keepers indexer cli app docs/compliance scripts/railway | tar -x -C "$OUT"
node -e 'const m=require(process.argv[1]); if(m.status!=="deployed") throw new Error("manifest status "+m.status); console.log("manifest deployed", m.programs)' "$OUT/app/public/deployments/devnet.json"
docker build -t airbag:check --build-arg AIRBAG_SERVICE=indexer "$OUT"     # optional local check (~5 min cold)
```

### 6.3 Project, services, volumes (run from `$OUT`, so the link is there and not in the repo)
```bash
cd "$OUT"
railway init --name airbag-devnet                       # creates the project and links $OUT to it
for s in app indexer archivist factory pusher; do railway add --service "$s"; done
for s in indexer archivist factory; do railway volume add --service "$s" --mount-path /data; done
railway domain --service indexer --port 8787            # prints https://<indexer>.up.railway.app
railway domain --service app --port 8080                # prints https://<app>.up.railway.app
```

### 6.4 Variables and keys (still from `$OUT`; env files and keys come from the repo checkout)
```bash
R=~/Desktop/solana
for s in app indexer archivist factory pusher; do
  scripts/railway/provision.sh vars "$s" "$R/scripts/railway/.env.$s" --apply
done
scripts/railway/provision.sh keys archivist "$R/keys/devnet" --apply
scripts/railway/provision.sh keys factory   "$R/keys/devnet" --apply
scripts/railway/provision.sh keys pusher    "$R/keys/devnet" --apply
scripts/railway/provision.sh keys indexer   "$R/keys/devnet" --apply   # ONLY if the faucet runs here (admin key)
```

The app's `.env.app` carries the indexer domain from §6.3; the indexer's `.env.indexer` carries the app domain for CORS. Then seal every `AIRBAG_KEY_*`, `HERMES_API_KEY`, `MAINNET_RPC_URL` and provider RPC URL in the dashboard.

### 6.5 Service settings (§3 table)
Set them in the dashboard (Settings → Deploy), or with the Railway MCP `update-service` tool: `healthcheckPath`, `healthcheckTimeout`, `sleepApplication` (app only), `limits`, `restartPolicyType`, `restartPolicyMaxRetries`. They apply from the next deploy.

### 6.6 Deploy, in this order
Each `up` uploads `$OUT` and builds on Railway: about 5 min cold, free.

```bash
railway up --service pusher    --ci   # first: prints fresh, so the app has prices and buys can cite them
railway up --service indexer   --ci
railway up --service factory   --ci   # creates + seeds the 8 Hit Board rungs (cover rungs in their window)
railway up --service archivist --ci   # before the first buy arms (claims arm 30 s after purchase)
railway up --service app       --ci   # last: its build inlines the indexer URL
```

`--ci` streams the build log and returns; use `--detach` to return immediately. A change to any `NEXT_PUBLIC_*` needs `railway up --service app` again, because they are build-time values.

### 6.7 Go-live checks
```bash
railway service status
railway logs --service pusher --lines 50          # "[keys] pusher: EWGK67rx… (= manifest)", then "pushing" every 20 rounds
railway logs --service factory --lines 100        # keys "(= manifest)", "rung-factory starting", sampler, creates
curl -s https://<indexer>/health                   # {"ok":true,…}
curl -s https://<indexer>/v1/tables | head -c 300  # the active tables version
curl -s https://<indexer>/v1/hitboard | head -c 300
```

Then open `https://<app>/`: prices tick, the Hit Board lists rungs, and the geofence behaves as decided.

**Faucet proxy check.** It needs one devnet grant, so do it only at go-live, with a team wallet. Post twice with different `X-Forwarded-For` values. If the second one is not refused per IP, the edge passes client-supplied XFF through (§10). The per-wallet limit (24 h) and the global limit (60/h) still hold either way.

## 7. Logs, status, metrics

- `railway logs --service <s>` streams the logs.
  - `--lines 200` fetches history.
  - `--build` shows the build log; `--http` shows HTTP logs (app, indexer); `--json` gives structured output.
  - The keepers and the indexer log JSON lines.
- `railway metrics --service <s>` shows CPU, RAM and network: the inputs to §5.
- Spend: `railway usage` and `railway usage projects`.
- Indexer state: `https://<indexer>/v1/status` (cursors, queue, lag) and `/metrics` (Prometheus).
- Keeper state is not public (no domain). From inside the container:

  ```bash
  railway ssh --service factory
  node -e 'fetch("http://127.0.0.1:9464/status.json").then(r=>r.text()).then(console.log)'
  ```

  `/metrics` is on the same port. The image has no curl.

## 8. Geofence and compliance (options, not decided)

What the code does (`app/lib/data/live/index.ts`, `app/lib/data/mock/geo.ts`, `components/providers.tsx`, `lib/geofence.ts`):

- **`NEXT_PUBLIC_GEO_URL` set:** the browser fetches it and expects `{"country","region","anonymizer"}`. `country` is ISO-2 and `region` is ISO 3166-2, such as `UA-43`. A failed fetch counts as an unknown location, so it fails closed.
- **`NEXT_PUBLIC_GEO_URL` unset on a live devnet build:** the mock locator is used, and its "demo region" counts only for mock data or localnet. So every visitor gets **GEO_UNKNOWN**: "Airbag is not available here".
  - The Hit Board, Cover, Radar, quotes and wallet connection are off.
  - How it works, Verify, the Dashboard, Terms and Risk stay reachable.
  - Verified locally on the live devnet build (§9).
- **Gap (verified):** in that same build, the mock locator still honours its testing override. `/radar/?geo=JP` passes the gate to the eligibility step, so any visitor can declare a country. The policy calls the browser gate a convenience, never the enforcement point, but this is the only layer on a static deployment.
- Railway's edge adds no geolocation header. Its documented headers are `X-Real-IP`, `X-Forwarded-Proto` and `X-Forwarded-Host`. A Railway-hosted geo endpoint would need its own GeoIP database.

Options for a devnet, test-money deployment:

1. **Leave it unset (as built).** Fails closed for everyone, except anyone who uses `?geo=`. Judges see the read-only pages and the "not available" notice, which points them to JUDGES.md's replay. Cost $0, no change.
2. **A real geolocation endpoint (policy kept as written).**
   - A free Cloudflare Worker returning `request.cf.country` and `CC-` + `request.cf.regionCode` (anonymizer `false`), or a Vercel edge function reading its geo headers.
   - Or a third-party IP API with CORS. Those use other field names (for example `region_code` without the country prefix), so Crimea and the occupied regions would not match. They also send visitors' IPs to a third party.
   - US, UK, Canadian and EEA judges would then be blocked from the live surfaces.
3. **`NEXT_PUBLIC_MOCK_COUNTRY=<allowed ISO-2>` with no geo URL.** Every visitor counts as that country, which disables the geofence on devnet. It is a compliance change; DEVNET.md §15.2 says relaxing the geofence "was not made".
4. **A code change:** a devnet-only "test money, demo region" decision in `evaluateGeo`/`providers.tsx`, with a banner. That is the app team's change, not packaging.
5. **Mock data** (`NEXT_PUBLIC_DATA=mock`): the demo region is allowed, but there is no chain. It defeats the purpose.

The faucet is a separate question: it hands out a test token only, behind the per-wallet, per-IP and global limits.

## 9. Local test (2026-12-06, clean export of pre-hackathon-2026-11-25)

These ran on macOS with Docker 29.9.1, Linux arm64. Railway builds on amd64; the image has no native modules.

| check | result |
|---|---|
| `git archive pre-hackathon-2026-11-25 \| tar -x` + the new files; `docker build` (AIRBAG_SERVICE=indexer) | **ok**. pnpm install 4 m 10 s on this network (tarball retries), TS builds 14.5 s, prod install offline 3 s |
| WASM | "wasm/airbag_wasm.wasm present; not rebuilding"; no `cargo`/`rustc` in the image |
| image size | **448 MB** (Node services), **452 MB** with the app export. 365 MB of that is `node:26.0.0-bookworm-slim`; `node_modules` 63 MB, app export 3.5 MB |
| slim export (§6.2, 7.4 MB) | both images build (58 s, cached) and run the same |
| **indexer** `run` against public devnet (read-only), host dir as `/data` | listening; `/health` 200, `/v1/tables` 200, `/v1/status` 200. SQLite + WAL on `/data`. 86–102 MB RSS, 3.2 s CPU in 300 s. Back-filling devnet pm-AMM: ~13 tx/min, ~7 KB each |
| indexer SIGTERM | **not graceful**: still running after 15 s, 45 s (`--init`) and 60 s, then killed (137). Cause and fix in §10. SQLite WAL is crash-safe |
| **app** (live, devnet, indexer URL) | `next build` 16 static pages. Served by `serve-static.mjs`: `/` 200 (gzip, no-cache), `/dashboard` 308 → `/dashboard/`, `/deployments/devnet.json` 200 JSON, `.wasm` as `application/wasm`, `/_next/static/*` immutable, unknown → 404.html, POST 405, path traversal 404. Indexer URL inlined in the JS bundle. 45–63 MB RSS. SIGTERM: exit 0 at once |
| geofence (headless browser) | `/radar/` → "Location could not be determined (GEO_UNKNOWN)"; `/radar/?geo=JP` → eligibility step (the gap in §8) |
| **archivist** `run`, factory `run` (devnet, no key) | **exit 4**, "refusing to start on devnet without HERMES_API_KEY", as expected at `pre-hackathon-2026-11-25`. `archivist status`: 97 MB RSS, then stopped at "rungs Config … does not exist" (not deployed yet). `factory plan`: the Recoverable-first slots, 92 MB |
| **pusher** (throwaway keys, devnet genesis read) | CLI loads, genesis check passes, **exit 1** "refusing to start the devnet pusher without HERMES_API_KEY". 92 MB RSS at load |
| CLI without `programs/` | fails at import: "cannot find the repository root" (§10); the image creates `programs/` |
| keys | Accepted: JSON array and base58. Refused with exit 5 and no content printed: malformed value, swapped halves, a key that is not the manifest's role. Files 0600 in a 0700 dir. The service process sees **no** `AIRBAG_KEY_*` (checked with an env probe), only the path variables. All tests used freshly generated throwaway keys, never `keys/devnet` |
| `provision.sh` (dry run) | lists names only; refuses placeholders and key lines before sending anything |

Not tested, because it needs Railway, Hermes or a deployed program: the keepers' live loop and healthcheck, the pusher's posts, the faucet, and Railway's healthcheck on a service without a domain.

## 10. Code changes this needs (reported, not made)

1. **`indexer/src/ingest.ts` `cycle()` ignores the abort signal.** It drains the whole due queue (up to 1,000 × 40 fetches at 4 rps) before `run()` sees the signal. So SIGTERM waits minutes on a busy queue, and Railway kills the process at a redeploy. The same thing keeps `lastCycleAt` null for the whole first cycle. Fix: pass the signal into `cycle()` and break out of the drain loop. Until then it is safe but slow: SQLite WAL survives SIGKILL.
2. **`indexer/src/api.ts:178` faucet IP.** With `trustProxy` it takes the **first** `X-Forwarded-For` entry, which a client can set. Railway documents `X-Real-IP` as the client-IP header and does not document whether it overwrites or appends XFF. Without `trustProxy`, every request has the edge proxy's address, so the 5-per-IP limit applies to everyone at once. Fix: read `x-real-ip` (or the last XFF hop) when trusted.
3. **`cli/src/util/paths.ts` finds the repository root at import time** through `programs/` + `Cargo.toml`, so the CLI (and the pusher) cannot load in a slim image. Worked around in the Dockerfile. Fix: an `AIRBAG_REPO_ROOT` override, or resolve lazily.
4. **Keys are file paths only** (`AIRBAG_KEYPAIR`, `AIRBAG_FACTORY_KEYPAIR`, `AIRBAG_KEEPER_KEYPAIR`, `AIRBAG_FAUCET_KEYPAIR`, `--keys-dir`). Worked around by `keys.mjs`. Optional fix: accept the JSON in the variable.
5. **Hermes at `pre-hackathon-2026-11-25`:** the keepers (exit 4) and the pusher (exit 1) refuse to start on devnet without `HERMES_API_KEY`. The pusher's mirror mode is being added. The keepers still need the key unless the final code changes that.
6. **Geofence override in live builds** (`app/lib/data/mock/geo.ts`, used as the fallback in `live/index.ts`): `?geo=` works whenever `NEXT_PUBLIC_GEO_URL` is unset (§8). Compliance owner's call.
7. **Indexer scope (config, not code):** it ingests every devnet pm-AMM transaction, ≈ 150 MB/day at today's rate, and back-fills the pm-AMM's history from slot 0 unless `AIRBAG_INDEXER_BACKFILL_MIN_SLOT` is set.

## 11. Tear down after judging (after Tue 15 Dec)

```bash
cd /tmp/airbag-railway                       # the linked export
railway usage projects                       # the final cost of airbag-devnet
railway volume --service indexer files download / ./indexer-volume   # optional: keep the record (DB + WAL)
railway delete --project airbag-devnet --yes # services, volumes, domains, variables; Railway schedules the deletion
rm -rf /tmp/airbag-railway ~/Desktop/solana/scripts/railway/.env.*
```

- To pause instead of deleting: `railway down --service <s>` removes a service's running deployment and keeps its settings.
- The sealed key variables disappear with the project. The devnet keys stay throwaway keys.
- Closing the devnet programs to recover their 15.97 SOL is a separate and **permanent** step (docs/DEVNET.md §14, scripts/devnet/deploy.md §5). Railway does not need it.

Sources:
- [Pricing plans](https://docs.railway.com/pricing/plans)
- [Cost control](https://docs.railway.com/pricing/cost-control)
- [Config as Code (deprecated)](https://docs.railway.com/config-as-code/reference)
- [Infrastructure as Code](https://docs.railway.com/infrastructure-as-code)
- [Healthchecks](https://docs.railway.com/deployments/healthchecks)
- [Serverless](https://docs.railway.com/deployments/serverless)
- [Restart policy](https://docs.railway.com/deployments/restart-policy)
- [Volumes](https://docs.railway.com/volumes/reference)
- [Dockerfiles](https://docs.railway.com/builds/dockerfiles)
- [Public networking specs](https://docs.railway.com/networking/public-networking/specs-and-limits)
