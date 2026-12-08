#!/usr/bin/env node
/**
 * Browser end-to-end on the live devnet site: a real Chrome (Playwright) opens the Hit Board,
 * connects a Wallet Standard test wallet, picks a sellable rung, sets the smallest cover and
 * buys it through the app's own buy flow (quote, fresh print, wallet signature, send, confirm).
 *
 * The test wallet is injected into the page through the Wallet Standard registration events,
 * exactly as a browser extension registers. It signs in Node: the page sends it the
 * transaction bytes and gets the signed bytes back, so the key never enters the page.
 *
 *   (playwright-core is an app devDependency; run from the repo root: NODE_PATH=app/node_modules)
 *   AIRBAG_E2E_KEYPAIR=keys/devnet/tester.json node scripts/e2e/devnet-buy.cjs
 *
 * Options (env): AIRBAG_E2E_URL (default https://airbag-beta.vercel.app), AIRBAG_E2E_OUT
 * (screenshots and a JSON report; default ./e2e-out), AIRBAG_E2E_HEADED=1, AIRBAG_E2E_MAX_RUNGS,
 * AIRBAG_E2E_FAUCET=1 (a fresh wallet: first ask the app's devnet faucet for test dUSDC from the
 * wallet menu, as a visitor would; the wallet still needs a little devnet SOL for fees and rent).
 * It sends one devnet transaction (the buy) from the keypair: devnet test money only.
 */
const { chromium } = require('playwright-core');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const URL_BASE = process.env.AIRBAG_E2E_URL ?? 'https://airbag-beta.vercel.app';
const OUT = path.resolve(process.env.AIRBAG_E2E_OUT ?? 'e2e-out');
const KEYPAIR = process.env.AIRBAG_E2E_KEYPAIR;
const MAX_RUNGS = Number(process.env.AIRBAG_E2E_MAX_RUNGS ?? 12);
if (!KEYPAIR) throw new Error('set AIRBAG_E2E_KEYPAIR to a devnet keypair JSON file');

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  let n = BigInt('0x' + Buffer.from(bytes).toString('hex'));
  let s = '';
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = '1' + s;
  }
  return s;
}

const raw = Uint8Array.from(JSON.parse(fs.readFileSync(KEYPAIR, 'utf8')));
const seed = raw.slice(0, 32);
const pub = raw.slice(32, 64);
const key = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed)]), format: 'der', type: 'pkcs8' });
const address = base58(pub);

function shortvec(buf, at) {
  let v = 0;
  let shift = 0;
  for (let i = 0; ; i++) {
    const b = buf[at + i];
    v |= (b & 0x7f) << shift;
    shift += 7;
    if ((b & 0x80) === 0) return [v, i + 1];
  }
}

/** Signs a wire transaction (legacy or v0) for our key; refuses one we are not a required signer of. */
function signWire(tx) {
  const [nSig, l1] = shortvec(tx, 0);
  const msgAt = l1 + 64 * nSig;
  const msg = tx.subarray(msgAt);
  const v0 = (msg[0] & 0x80) !== 0;
  const h = v0 ? 1 : 0;
  const required = msg[h];
  const [nKeys, l2] = shortvec(msg, h + 3);
  const keysAt = h + 3 + l2;
  let idx = -1;
  for (let i = 0; i < Math.min(required, nKeys); i++) {
    if (Buffer.compare(Buffer.from(msg.subarray(keysAt + 32 * i, keysAt + 32 * (i + 1))), Buffer.from(pub)) === 0) idx = i;
  }
  if (idx < 0) throw new Error('the test wallet is not a required signer of this transaction');
  const sig = crypto.sign(null, Buffer.from(msg), key);
  const out = Buffer.from(tx);
  sig.copy(out, l1 + 64 * idx);
  return out;
}

/** Runs in the page: registers a Wallet Standard wallet whose signing calls back into Node. */
function injectWallet({ address, pub }) {
  const publicKey = new Uint8Array(pub);
  const chains = ['solana:devnet', 'solana:localnet', 'solana:mainnet'];
  const account = { address, publicKey, chains, features: ['solana:signTransaction', 'solana:signMessage'], label: 'E2E test wallet' };
  const b64 = (u8) => btoa(String.fromCharCode(...u8));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const icon = 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="6" fill="#5b5bd6"/></svg>');
  const wallet = {
    version: '1.0.0',
    name: 'E2E Test Wallet',
    icon,
    chains,
    accounts: [],
    features: {
      'standard:connect': {
        version: '1.0.0',
        connect: async () => {
          wallet.accounts = [account];
          return { accounts: [account] };
        },
      },
      'standard:disconnect': { version: '1.0.0', disconnect: async () => void (wallet.accounts = []) },
      'standard:events': { version: '1.0.0', on: () => () => {} },
      'solana:signTransaction': {
        version: '1.0.0',
        supportedTransactionVersions: ['legacy', 0],
        signTransaction: async (...inputs) => {
          const out = [];
          for (const i of inputs) out.push({ signedTransaction: unb64(await window.__e2eSign(b64(i.transaction))) });
          return out;
        },
      },
      'solana:signMessage': {
        version: '1.0.0',
        signMessage: async (...inputs) => {
          const out = [];
          for (const i of inputs) out.push({ signedMessage: i.message, signature: unb64(await window.__e2eSignMessage(b64(i.message))) });
          return out;
        },
      },
    },
  };
  const callback = ({ register }) => register(wallet);
  try {
    window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: callback }));
  } catch {}
  try {
    window.addEventListener('wallet-standard:app-ready', ({ detail }) => callback(detail));
  } catch {}
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const report = { url: URL_BASE, wallet: address, startedAt: new Date().toISOString(), steps: [], consoleErrors: [], signed: 0 };
  const step = (name, extra = {}) => {
    report.steps.push({ t: new Date().toISOString(), name, ...extra });
    process.stdout.write(`${new Date().toISOString()} ${name} ${Object.keys(extra).length ? JSON.stringify(extra) : ''}\n`);
  };
  const browser = await chromium.launch({ channel: 'chrome', headless: process.env.AIRBAG_E2E_HEADED !== '1' });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await ctx.exposeFunction('__e2eSign', (b) => {
    report.signed++;
    return signWire(Buffer.from(b, 'base64')).toString('base64');
  });
  await ctx.exposeFunction('__e2eSignMessage', (b) => crypto.sign(null, Buffer.from(b, 'base64'), key).toString('base64'));
  await ctx.addInitScript(injectWallet, { address, pub: Array.from(pub) });
  const page = await ctx.newPage();
  page.on('console', (m) => m.type() === 'error' && report.consoleErrors.push(m.text().slice(0, 300)));
  page.on('pageerror', (e) => report.consoleErrors.push(`pageerror: ${String(e).slice(0, 300)}`));
  const shot = (n) => page.screenshot({ path: path.join(OUT, `${String(report.steps.length).padStart(2, '0')}-${n}.png`) });

  let ok = false;
  try {
    await page.goto(URL_BASE + '/board/', { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const levels = page.locator('button[aria-label*=" touches "][aria-label*=": pays "]');
    await levels.first().waitFor({ timeout: 60_000 });
    step('hit board loaded', { levels: await levels.count() });
    await shot('board');

    await page.getByRole('button', { name: 'Connect', exact: true }).first().click();
    await page.getByRole('button', { name: /E2E Test Wallet/ }).click();
    await page.getByRole('button', { name: /Connect$/ }).first().waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});
    step('wallet connected');
    await shot('connected');

    if (process.env.AIRBAG_E2E_FAUCET === '1') {
      await page.locator('button[aria-haspopup="menu"]').first().click();
      await page.getByRole('button', { name: /^Get test .* \(devnet\)$/ }).click();
      const sent = page.getByText(/^Sent .* \(devnet test token, no value\)\.$/);
      await sent.waitFor({ timeout: 90_000 });
      step('faucet', { message: await sent.textContent() });
      await shot('faucet');
      await page.keyboard.press('Escape');
      await page.locator('button[aria-haspopup="menu"]').first().click(); // close the menu
      await page.waitForTimeout(8_000); // the balance lands with the faucet transaction
    }

    const n = Math.min(await levels.count(), MAX_RUNGS);
    for (let i = 0; i < n && !ok; i++) {
      const label = await levels.nth(i).getAttribute('aria-label');
      await levels.nth(i).click();
      const buy = page.getByRole('button', { name: /^Buy · \$/ });
      const attest = page.getByRole('button', { name: 'Sign attestation to continue' });
      if (await attest.isVisible().catch(() => false)) {
        step('attestation requested');
        await attest.click();
        await shot('attestation');
        await page.getByRole('button', { name: /Sign|Confirm|Agree/ }).last().click();
      }
      await buy.waitFor({ timeout: 30_000 }).catch(() => {});
      const slider = page.locator('input#cover');
      if (await slider.isVisible().catch(() => false)) {
        await slider.focus();
        await page.keyboard.press('Home'); // the smallest cover
      }
      // the quote and the vault headroom load with the next print
      let enabled = false;
      for (let t = 0; t < 20 && !enabled; t++) {
        enabled = await buy.isEnabled().catch(() => false);
        if (!enabled) await page.waitForTimeout(1_000);
      }
      if (!enabled) {
        const why = await page.locator('.sticky.bottom-0 span').first().textContent().catch(() => '');
        step('rung not buyable, next', { rung: label, why: (why ?? '').slice(0, 200) });
        await page.keyboard.press('Escape');
        await page.waitForTimeout(500);
        continue;
      }
      step('ticket ready', { rung: label, button: await buy.textContent() });
      await shot('ticket');
      await buy.click();
      const done = page.getByText(/^Bought\./);
      const bad = page.locator('[class*="text-bad"], [data-tone="bad"]');
      const t0 = Date.now();
      while (Date.now() - t0 < 120_000) {
        if (await done.isVisible().catch(() => false)) break;
        await page.waitForTimeout(1_000);
      }
      await shot('result');
      if (await done.isVisible().catch(() => false)) {
        const note = await done.locator('xpath=..').textContent();
        const href = await page.getByRole('link', { name: 'View transaction' }).getAttribute('href');
        report.result = { rung: label, note, tx: href, seconds: Math.round((Date.now() - t0) / 1000) };
        step('bought', report.result);
        ok = true;
      } else {
        const msg = await page.locator('div[role="alert"], div[role="status"]').allTextContents().catch(() => []);
        report.result = { rung: label, error: msg.join(' | ').slice(0, 500), bad: await bad.count() };
        step('buy did not confirm', report.result);
        break;
      }
    }
    if (ok) {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(3_000);
      await shot('after');
    }
  } catch (e) {
    step('error', { error: String(e).slice(0, 500) });
    await shot('error').catch(() => {});
  } finally {
    report.ok = ok;
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    await browser.close();
  }
  process.exitCode = ok ? 0 : 1;
}

main();
