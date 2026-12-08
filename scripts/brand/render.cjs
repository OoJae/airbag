#!/usr/bin/env node
// Renders the brand's raster assets with Chrome (playwright-core, an app devDependency):
//   NODE_PATH=app/node_modules node scripts/brand/render.cjs
// Writes app/public/brand/og.png (1200×630) and app/public/icons/icon-{192,512}.png, apple-touch-icon.png.
const { chromium } = require('playwright-core');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  await page.goto('file://' + path.join(__dirname, 'og.html'));
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(root, 'app/public/brand/og.png') });
  const svg = require('node:fs').readFileSync(path.join(root, 'app/public/icons/icon-maskable.svg'), 'utf8');
  for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]]) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<html><body style="margin:0">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
    await page.screenshot({ path: path.join(root, 'app/public/icons', name) });
  }
  await browser.close();
  console.log('ok');
})();
