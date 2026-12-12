// A small local web server for the desktop app: serves the built pages (dist/)
// to the app's windows and to OBS Browser Sources, plus the live relay on /live.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { attachLiveHub } from './liveHub.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.ico': 'image/x-icon',
};

/**
 * Serves `root` on 127.0.0.1 only, trying `port` and the next few if it is taken.
 * Resolves to { server, port }.
 */
export async function startServer({ root, port, tries = 10 }) {
  const rootDir = path.resolve(root);

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end();
        return;
      }
      const { pathname } = new URL(req.url ?? '/', 'http://localhost');
      let rel = decodeURIComponent(pathname);
      if (rel.endsWith('/')) rel += 'vtuber.html';
      const file = path.resolve(rootDir, `.${rel}`);
      if (file !== rootDir && !file.startsWith(rootDir + path.sep)) {
        res.writeHead(403).end();
        return;
      }
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': info.size,
        'Cache-Control': 'no-cache',
      });
      if (req.method === 'HEAD') res.end();
      else createReadStream(file).pipe(res);
    } catch (err) {
      console.error('Server error:', err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  attachLiveHub(server);

  for (let p = port; p < port + tries; p++) {
    const ok = await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        if (err.code === 'EADDRINUSE') resolve(false);
        else reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve(true);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(p, '127.0.0.1');
    });
    if (ok) return { server, port: p };
  }
  throw new Error(`Ports ${port}-${port + tries - 1} are all in use.`);
}
