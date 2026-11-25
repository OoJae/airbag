#!/usr/bin/env node
// Exercises the keepers' RPC path against a LOCAL validator (solana-test-validator):
// the Clock sysvar read, airdrop, send + confirm, a preflight failure parsed from
// the logs, lookup-table create + extend through the Sender, and table discovery
// with a real getProgramAccounts memcmp on the authority (byte 22). Refuses any RPC
// whose genesis is devnet/testnet/mainnet. Needs `pnpm --filter @airbag/archivist-prover build`.
//
//   solana-test-validator --reset --ledger /tmp/x --rpc-port 18899 --faucet-port 19900 &
//   AIRBAG_RPC_URL=http://127.0.0.1:18899 node scripts/rpc-selftest.mjs
import { address, airdropFactory, createSolanaRpc, createSolanaRpcSubscriptions, generateKeyPairSigner, lamports } from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';

const kit = await import('../dist/kit/index.js');
const { RpcChain, Store, Sender, AltManager, Logger, MemorySink, GENESIS_HASH } = kit;
const { simpleTx } = await import('@airbag/sdk');

const url = process.env.AIRBAG_RPC_URL ?? 'http://127.0.0.1:18899';
const chain = new RpcChain(url);
for (let i = 0; ; i++) {
  try {
    await chain.slot();
    break;
  } catch (e) {
    if (i > 60) throw e;
    await new Promise((r) => setTimeout(r, 1000));
  }
}
const genesis = await chain.genesisHash();
if (Object.values(GENESIS_HASH).includes(genesis)) {
  console.error(`refusing: ${url} is a public cluster (${genesis})`);
  process.exit(3);
}
const out = { genesis };
out.now = String(await chain.now());
out.wall = Math.floor(Date.now() / 1000);

const payer = await generateKeyPairSigner();
const rpc = createSolanaRpc(url);
const ws = createSolanaRpcSubscriptions(url.replace(/^http/, 'ws').replace(/:(\d+)$/, (_, p) => `:${Number(p) + 1}`));
await airdropFactory({ rpc, rpcSubscriptions: ws })({ recipientAddress: payer.address, lamports: lamports(5_000_000_000n), commitment: 'confirmed' });
out.balance = String(await chain.balance(payer.address));

const sink = new MemorySink();
const log = new Logger('selftest', 'debug', sink);
const store = new Store(':memory:');
const sender = new Sender(chain, store, log, { dryRun: false, guard: { cluster: 'localnet', envCluster: 'localnet', realFundsFlag: false, dryRun: false }, keeper: 'selftest', lifetime: () => chain.latestBlockhash() });

// a failing transfer: preflight refuses it, the logs come back
const other = await generateKeyPairSigner();
const bad = await sender.send({ ref: 'fail', kind: 'test', label: 'overdraw', msg: simpleTx(payer, [getTransferSolInstruction({ source: payer, destination: other.address, amount: 10n ** 15n })], 10_000, { lifetime: await chain.latestBlockhash() }) });
out.failure = { status: bad.status, err: bad.result?.err?.slice(0, 120), logs: bad.result?.logs?.length ?? 0 };

// a good transfer, confirmed
const ok = await sender.send({ ref: 'ok', kind: 'test', label: 'transfer', msg: simpleTx(payer, [getTransferSolInstruction({ source: payer, destination: other.address, amount: 1_000_000n })], 10_000, { lifetime: await chain.latestBlockhash() }) });
out.transfer = { status: ok.status, slot: String(ok.result?.slot), cu: ok.result?.cu, again: (await sender.send({ ref: 'ok', kind: 'test', label: 'transfer', msg: simpleTx(payer, [], 1, { lifetime: await chain.latestBlockhash() }) })).status };

// lookup table: create + extend (40 addresses, two transactions), then discover it by authority via getProgramAccounts
const alts = new AltManager(chain, store, sender, log, payer);
const addrs = await Promise.all(Array.from({ length: 40 }, async () => (await generateKeyPairSigner()).address));
let t = await alts.ensure('selftest', addrs, () => chain.latestBlockhash());
for (let i = 0; !t && i < 40; i++) {
  await new Promise((r) => setTimeout(r, 500));
  t = await alts.ensure('selftest', addrs, () => chain.latestBlockhash());
}
out.table = { address: t?.address, addresses: t?.addresses.length };
const fresh = new AltManager(chain, new Store(':memory:'), sender, log, payer);
out.discovered = await fresh.discover([payer.address, address('11111111111111111111111111111111')]);
out.discoveredHasAll = Boolean(fresh.containing(addrs));
out.txs = store.all('SELECT label, status, size, cu FROM txs ORDER BY id');
console.log(JSON.stringify(out, null, 1));
const pass = bad.status === 'failed' && out.failure.logs > 0 && ok.status === 'confirmed' && out.transfer.again === 'skipped' && t && out.discovered === 1 && out.discoveredHasAll && Math.abs(Number(out.now) - out.wall) < 120;
console.log(pass ? 'OK: RPC self-test passed' : 'FAILED');
process.exit(pass ? 0 : 1);
