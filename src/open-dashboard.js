import { createServer } from 'node:http';

// A one-shot loopback handoff keeps the sign-in ticket out of terminal output,
// chat, command arguments, and remote request query strings.
const origin = process.env.CLOUD_WORKER_URL;
const key = process.env.CLOUD_ADMIN_TOKEN;
if (!origin || !key || new URL(origin).protocol !== 'https:') throw new Error('Configure the cloud workspace first');
const response = await fetch(new URL('/admin/login-link', origin), {
  method: 'POST', headers: { Authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(20000),
});
if (!response.ok) throw new Error(`Could not create workspace access link: ${response.status}`);
const { ticket } = await response.json();
if (!/^[a-f0-9]{64}$/.test(ticket || '')) throw new Error('Invalid access link response');
const destination = new URL('/', origin);
destination.hash = 'ticket=' + ticket;
let served = false;
const server = createServer((request, reply) => {
  if (request.url !== '/' || request.method !== 'GET' || served) { reply.writeHead(404); reply.end(); return; }
  served = true;
  reply.writeHead(303, { Location: destination.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  reply.end();
  server.close();
});
server.listen(0, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/`));
setTimeout(() => server.close(), 60000).unref();
