import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { config } from './config.js';
import { Store } from './store.js';
import { enqueueEvents, normalizeWebhook, validSignature } from './webhook.js';

function equalToken(actual, expected) {
  if (!actual || !expected) return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function readBody(request) {
  const parts = []; let length = 0;
  for await (const part of request) {
    length += part.length;
    if (length > 1048576) throw Object.assign(new Error('Payload too large'), { status: 413 });
    parts.push(part);
  }
  return Buffer.concat(parts);
}
export function createApp(settings, store) {
  const server = createServer(async (req, res) => {
    const reply = (status, body, type = 'text/plain') => {
      res.writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(body);
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') return reply(200, JSON.stringify({ ok: true, mode: settings.mode }), 'application/json');
      if (url.pathname !== '/webhooks/instagram') return reply(404, 'Not found');
      if (req.method === 'GET') {
        if (url.searchParams.get('hub.mode') !== 'subscribe' || !equalToken(url.searchParams.get('hub.verify_token'), settings.verifyToken)) return reply(403, 'Verification failed');
        return reply(200, url.searchParams.get('hub.challenge') || '');
      }
      if (req.method !== 'POST') return reply(405, 'Method not allowed');
      const raw = await readBody(req);
      if (!validSignature(raw, req.headers['x-hub-signature-256'], settings.appSecret)) return reply(401, 'Invalid signature');
      let body;
      try { body = JSON.parse(raw.toString('utf8')); } catch { return reply(400, 'Invalid JSON'); }
      const events = normalizeWebhook(body, settings.accountId);
      // Persist before acknowledging Meta; outgoing calls happen in the worker.
      enqueueEvents(store, events);
      return reply(200, 'EVENT_RECEIVED');
    } catch (error) {
      if (!res.headersSent) reply(error.status || 500, error.status === 413 ? 'Payload too large' : 'Internal server error');
    }
  });
  server.requestTimeout = 20000;
  server.headersTimeout = 10000;
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const settings = config();
  const store = new Store(settings.dbPath, settings.mode, settings.accountId);
  const server = createApp(settings, store);
  server.listen(settings.port, settings.host, () => console.log(`Webhook server: http://${settings.host}:${server.address().port} (${settings.mode})`));
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close(() => { store.close(); });
    server.closeIdleConnections();
  };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
