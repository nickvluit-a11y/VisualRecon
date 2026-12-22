// Standalone production server: serves the built app plus the geodata proxy it depends on.
//   npm run build && npm start
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGeoProxy } from './geo-proxy.js';

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
};
const proxy = createGeoProxy();

const server = http.createServer((req, res) => {
  proxy(req, res, async () => {
    try {
      const { pathname } = new URL(req.url, 'http://localhost');
      const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
      const file = path.resolve(DIST, rel);
      if (!file.startsWith(DIST + path.sep)) throw new Error('outside dist');
      const body = await readFile(file);
      res.setHeader('Content-Type', TYPES[path.extname(file)] || 'application/octet-stream');
      if (rel.startsWith('assets/')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.end(body);
    } catch {
      res.statusCode = 404;
      res.end('Not found');
    }
  });
});

const port = Number(process.env.PORT) || 8080;
server.listen(port, () => console.log(`GravelPeaks on http://localhost:${port}`));
