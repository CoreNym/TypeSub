const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function createOverlayServer(options = {}) {
  const token = options.token || crypto.randomBytes(24).toString('hex');
  const port = Number.isInteger(options.port) && options.port > 0 && options.port <= 65535 ? options.port : 0;
  const assets = path.join(__dirname, '..', 'src');
  const clients = new Set();
  let current = { typed: '', syllables: [], cursor: false, visible: true, settings: {} };
  let pendingStart;
  const files = {
    '/': ['overlay.html', 'text/html; charset=utf-8'],
    '/overlay.css': ['overlay.css', 'text/css; charset=utf-8'],
    '/overlay.js': ['overlay.js', 'text/javascript; charset=utf-8']
  };
  const server = http.createServer((req, res) => {
    const pathname = req.url.split('?', 1)[0];
    const prefix = `/overlay/${token}`;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
        req.method !== 'GET' || !pathname.startsWith(prefix + '/')) {
      res.writeHead(404).end();
      return;
    }
    const route = pathname.slice(prefix.length);
    const headers = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'"
    };
    if (route === '/events') {
      res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
      res.write(`retry: 1000\ndata: ${JSON.stringify(current)}\n\n`);
      clients.add(res);
      res.on('close', () => clients.delete(res));
      return;
    }
    const asset = files[route];
    if (!asset) { res.writeHead(404).end(); return; }
    try {
      const body = fs.readFileSync(path.join(assets, asset[0]));
      res.writeHead(200, { ...headers, 'Content-Type': asset[1] });
      res.end(body);
    } catch {
      res.writeHead(500).end();
    }
  });
  const url = () => `http://127.0.0.1:${server.address().port}/overlay/${token}/`;
  return {
    start() {
      if (!pendingStart) {
        if (server.listening) return Promise.resolve(url());
        pendingStart = new Promise((resolve, reject) => {
          const onError = (error) => {
            server.removeListener('listening', onListening);
            reject(error);
          };
          const onListening = () => {
            server.removeListener('error', onError);
            resolve(url());
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(port, '127.0.0.1');
        }).finally(() => { pendingStart = undefined; });
      }
      return pendingStart;
    },
    publish(patch) {
      current = { ...current, ...patch };
      const payload = `data: ${JSON.stringify(current)}\n\n`;
      for (const client of clients) {
        if (!client.write(payload)) client.destroy();
      }
    },
    close() {
      for (const client of clients) client.end();
      clients.clear();
      server.close();
    }
  };
}

async function startConfiguredOverlay(overlay, readConfig, writeConfig, onError) {
  let overlayUrl;
  try {
    overlayUrl = await overlay.start();
  } catch (error) {
    onError(error);
    const overlayError = error.code === 'EADDRINUSE'
      ? { code: 'port-in-use', port: error.port }
      : { code: 'unavailable' };
    return { overlayUrl: '', overlayError };
  }
  const config = readConfig();
  const port = Number(new URL(overlayUrl).port || 80);
  if (config.overlayPort !== port) writeConfig({ ...config, overlayPort: port });
  return { overlayUrl, overlayError: null };
}

module.exports = { createOverlayServer, startConfiguredOverlay };
