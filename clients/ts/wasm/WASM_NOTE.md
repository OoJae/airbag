# `airbag_wasm.wasm` is not in this commit

The compiled quote engine was left out of this historical commit when the repository was
published, because that build embedded absolute paths of the build machine. `manifest.json`
next to this note still describes that original build (its sha256 and size).

Rebuild it from `crates/airbag_wasm` with the package's build script:

    cd clients/ts && pnpm build:wasm     # scripts/build-wasm.mjs (needs the wasm32-unknown-unknown target)

From the next commit on, the binary is included, rebuilt with path remapping.
