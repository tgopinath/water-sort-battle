// Local dev server: serves /public and /shared, and runs the same API handler Vercel runs.
// Without DATABASE_URL it uses embedded PGlite stored in data/pglite (zero setup).
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, extname, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.md': 'text/plain; charset=utf-8' };

export async function startServer({ port = Number(process.env.PORT) || 8787, quiet = false } = {}) {
  if (!process.env.DATABASE_URL && process.env.PGLITE_DIR === undefined) process.env.PGLITE_DIR = join(ROOT, 'data', 'pglite');
  const { handle, localAdminToken } = await import('./api.js');
  const { openDb } = await import('./db.js');
  const db = await openDb();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return handle(req, res);
    let rel = url.pathname === '/' ? '/index.html' : url.pathname === '/admin' ? '/admin.html' : url.pathname;
    const base = rel.startsWith('/shared/') ? ROOT : join(ROOT, 'public');
    const file = normalize(join(base, rel));
    if (!file.startsWith(base)) { res.writeHead(403); return res.end(); }
    try {
      if (!(await stat(file)).isFile()) throw 0;
      res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(await readFile(file));
    } catch {
      if (!extname(rel)) { res.writeHead(200, { 'content-type': MIME['.html'] }); return res.end(await readFile(join(ROOT, 'public', 'index.html'))); }
      res.writeHead(404); res.end('not found');
    }
  });
  return new Promise((resolve) => server.listen(port, () => {
    const actual = server.address().port;
    if (!quiet) console.log(`Water Sort Battle on http://localhost:${actual}  (admin token: ${localAdminToken()})`);
    resolve({ server, port: actual, db, adminToken: localAdminToken(), close: () => new Promise((r) => server.close(r)) });
  }));
}
if (process.argv[1] === fileURLToPath(import.meta.url)) startServer();
