# `airbag_verify.wasm` is not in this commit

The browser print verifier was left out of this historical commit when the repository was
published, because that build embedded absolute paths of the build machine. `verifier.json`
next to this note still describes that original build (its sha256 and size).

Rebuild it from `app/verifier` with the app's build script:

    cd app && pnpm build:verifier        # scripts/build-verifier.mjs (needs the wasm32-unknown-unknown target)

From the next commit on, the binary is included, rebuilt with path remapping.
