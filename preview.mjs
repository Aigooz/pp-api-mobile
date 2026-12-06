import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'app', 'src', 'main', 'assets', 'www');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const upstreams = { site: 'https://ipkey.vip', page: 'https://ipkey.vip', model: 'https://api.ipkey.vip', canvas: 'https://canvas.ipkey.vip' };
const forwardHeaders = ['accept', 'accept-language', 'authorization', 'content-type', 'x-user-ui-request', 'x-model-channel-id', 'x-user-model-channel-id'];
const canvasPolicies = [
  ['GET', /^\/api\/settings$/],
  ['GET', /^\/api\/prompts$/],
  ['GET', /^\/api\/auth\/me$/],
  ['GET', /^\/api\/v1\/user-config$/],
  ['POST', /^\/sso\/api$/],
  ['GET', /^\/api\/v1\/canvas\/image-tasks$/],
  ['POST', /^\/api\/v1\/canvas\/image-tasks$/],
  ['POST', /^\/api\/v1\/canvas\/image-tasks\/status$/]
];
function policyMatches(policies, pathname, method) {
  return policies.some(([allowedMethod, pattern]) => allowedMethod === method && pattern.test(pathname));
}
function isCanvasTaskDelete(pathname, method) {
  const prefix = '/api/v1/canvas/image-tasks/';
  if (method !== 'DELETE' || !pathname.startsWith(prefix)) return false;
  const encoded = pathname.slice(prefix.length);
  if (!encoded || encoded.includes('/')) return false;
  let decoded;
  try { decoded = decodeURIComponent(encoded); } catch { return false; }
  return decoded.length <= 128 && /^[A-Za-z0-9._~:-]+$/.test(decoded);
}
function previewTargetAllowed(target, pathname, method) {
  if (target === 'site') {
    return /^\/api\/v1\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(pathname) ||
      (method === 'GET' && pathname === '/api/public/channel-status') ||
      (method === 'GET' && pathname === '/api/rankings') ||
      (method === 'GET' && pathname === '/api/daycard/info') ||
      (method === 'POST' && pathname === '/api/daycard/buy');
  }
  if (target === 'page') return method === 'GET' && pathname === '/rankings.html';
  if (target === 'canvas') return policyMatches(canvasPolicies, pathname, method) ||
    isCanvasTaskDelete(pathname, method);
  return /^\/v1\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(pathname);
}
// Ports 6665-6669 are browser-blocked (ERR_UNSAFE_PORT). Tests previously requested
// port 0, so CI could intermittently receive one of them and fail before the app loaded.
export const UNSAFE_PREVIEW_PORTS = new Set([1723, 6665, 6666, 6667, 6668, 6669]);

export function listenPreview(server, preferredPort = 0, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    function attempt(port, remaining) {
      const onError = error => {
        server.off('listening', onListening);
        if (error.code === 'EADDRINUSE' && preferredPort === 0 && remaining > 0) {
          attempt(0, remaining - 1);
          return;
        }
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        const address = server.address();
        if (preferredPort === 0 && UNSAFE_PREVIEW_PORTS.has(address.port)) {
          server.close(() => attempt(0, remaining - 1));
          return;
        }
        resolve(address);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    }
    attempt(preferredPort, 8);
  });
}

export function createPreviewServer() {
  return http.createServer(async (req, res) => {
    const host = req.headers.host;
    if (!/^127\.0\.0\.1:\d+$/.test(host || '')) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    let url;
    try { url = new URL(req.url, `http://${host}`); } catch { res.writeHead(400).end(); return; }
    if (url.pathname.startsWith('/__proxy/')) {
      const match = url.pathname.match(/^\/__proxy\/(site|page|model|canvas)(\/.*)$/);
      const allowed = match && previewTargetAllowed(match[1], match[2], req.method);
      if (!allowed || req.headers['x-pp-preview'] !== '1' ||
          !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ||
          (req.headers.origin && req.headers.origin !== `http://${host}`) ||
          (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      const headers = {};
      for (const name of forwardHeaders) if (req.headers[name]) headers[name] = req.headers[name];
      const upstreamUrl = new URL(match[2] + url.search, upstreams[match[1]]);
      if (!previewTargetAllowed(match[1], upstreamUrl.pathname, req.method)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      const options = { method: req.method, headers, redirect: 'manual' };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        options.body = Readable.toWeb(req);
        options.duplex = 'half';
      }
      try {
        const upstream = await fetch(upstreamUrl, options);
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff'
        });
        if (upstream.body) Readable.fromWeb(upstream.body).pipe(res);
        else res.end();
      } catch {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'UPSTREAM_ERROR', message: '无法连接 Pp API' }));
      }
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    let pathname;
    try { pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname); }
    catch { res.writeHead(400).end(); return; }
    const filename = path.resolve(root, '.' + pathname);
    if (!filename.startsWith(root + path.sep) || !types[path.extname(filename)]) {
      res.writeHead(404).end();
      return;
    }
    fs.stat(filename, (err, stat) => {
      if (err || !stat.isFile()) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': types[path.extname(filename)], 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      if (req.method === 'HEAD') res.end();
      else fs.createReadStream(filename).pipe(res);
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PP_PREVIEW_PORT || 8798);
  createPreviewServer().listen(port, '127.0.0.1', () => console.log(`Pp API preview: http://127.0.0.1:${port}/`));
}
