#!/usr/bin/env node
/**
 * Serves the web app's static export (`next build` with output: "export" → app/out) for the
 * Railway "app" service. No dependencies: node:http, node:fs, node:zlib.
 *
 *   node scripts/railway/serve-static.mjs [dir]      dir defaults to app/out; PORT (Railway) or 8080
 *
 * - trailingSlash export: /verify → 308 /verify/ → verify/index.html; unknown paths → 404.html.
 * - /_next/static/* is content-hashed: cached for a year. HTML, /deployments/*.json (the
 *   deployment manifest), sw.js and the WASM manifests: no-cache, so a redeploy is seen at once.
 * - .wasm is served as application/wasm (the browser loaders stream-compile it).
 * - gzip for text and WASM when the client accepts it (compressed once, kept in memory; the
 *   export is a few MB and never changes while the container runs).
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = resolve(process.argv[2] ?? process.env.AIRBAG_STATIC_DIR ?? 'app/out');
const port = Number(process.env.PORT || 8080);
const host = process.env.HOST || '0.0.0.0';

if (!existsSync(join(root, 'index.html'))) {
  process.stderr.write(`serve-static: ${root}/index.html missing. Build the image with AIRBAG_SERVICE=app (the app's static export is built only then).\n`);
  process.exit(1);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.map', '.webmanifest', '.txt', '.xml', '.svg', '.wasm']);
const gzCache = new Map();

function cacheControl(urlPath, ext) {
  if (urlPath.startsWith('/_next/static/')) return 'public, max-age=31536000, immutable';
  if (ext === '.html' || ext === '.json' || urlPath === '/sw.js') return 'no-cache';
  return 'public, max-age=300';
}

/** Maps a URL path to a file under root, a redirect, or null (404). */
function locate(urlPath) {
  let p;
  try {
    p = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (p.includes('\0')) return null;
  const abs = resolve(root, '.' + p);
  if (abs !== root && !abs.startsWith(root + sep)) return null;
  let st;
  try {
    st = statSync(abs);
  } catch {
    return null;
  }
  if (st.isDirectory()) {
    if (!p.endsWith('/')) return { redirect: urlPath + '/' };
    const index = join(abs, 'index.html');
    return existsSync(index) ? { file: index, size: statSync(index).size } : null;
  }
  return st.isFile() ? { file: abs, size: st.size } : null;
}

async function send(req, res, file, size, status, urlPath) {
  const ext = extname(file).toLowerCase();
  const headers = {
    'content-type': TYPES[ext] ?? 'application/octet-stream',
    'cache-control': cacheControl(urlPath, ext),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    vary: 'accept-encoding',
  };
  const gzipOk = COMPRESSIBLE.has(ext) && size > 1024 && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
  if (gzipOk) {
    let body = gzCache.get(file);
    if (!body) {
      body = gzipSync(await readFile(file), { level: 9 });
      gzCache.set(file, body);
    }
    res.writeHead(status, { ...headers, 'content-encoding': 'gzip', 'content-length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  res.writeHead(status, { ...headers, 'content-length': size });
  if (req.method === 'HEAD') return res.end();
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

const server = createServer(async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' }).end();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://local');
    const hit = locate(url.pathname);
    if (hit?.redirect) {
      res.writeHead(308, { location: hit.redirect + url.search }).end();
      return;
    }
    if (hit) return await send(req, res, hit.file, hit.size, 200, url.pathname);
    const nf = join(root, '404.html');
    if (existsSync(nf)) return await send(req, res, nf, statSync(nf).size, 404, '/404.html');
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found\n');
  } catch (e) {
    process.stderr.write(`serve-static: ${e instanceof Error ? e.message : String(e)}\n`);
    if (!res.headersSent) res.writeHead(500).end();
    else res.destroy();
  }
});

server.listen(port, host, () => process.stdout.write(`serve-static: ${root} on http://${host}:${port}\n`));
for (const sig of ['SIGINT', 'SIGTERM'])
  process.on(sig, () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
