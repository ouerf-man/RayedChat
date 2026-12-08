import { readFileSync } from 'node:fs';
import { validateCampaign } from './campaign.js';

const [command, sub, arg, extra] = process.argv.slice(2);
const origin = process.env.CLOUD_WORKER_URL;
const token = process.env.CLOUD_ADMIN_TOKEN;
if (!origin || !token) throw new Error('Set CLOUD_WORKER_URL and CLOUD_ADMIN_TOKEN in .env first');
const base = new URL(origin);
if (base.protocol !== 'https:' || base.username || base.password) throw new Error('CLOUD_WORKER_URL must be an HTTPS URL without credentials');
async function call(path, method = 'GET', body) {
  const response = await fetch(new URL(path, base), {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Cloud request failed: HTTP ${response.status}`);
  return response.json();
}
try {
  let result;
  if (['status', 'outbox', 'events'].includes(command)) result = await call(`/admin/${command}${command === 'events' && sub === 'recent' ? '?recent=1' : ''}`);
  else if (command === 'wake') result = await call('/admin/wake', 'POST');
  else if (command === 'import-tags' && sub) result = await call('/admin/contact-tags', 'POST', JSON.parse(readFileSync(sub, 'utf8')));
  else if (command === 'fb-subscribe') result = await call('/admin/fb-subscribe', 'POST');
  else if (command === 'fb-posts') result = await call(`/admin/fb-posts${sub ? `?after=${encodeURIComponent(sub)}` : ''}`);
  else if (command === 'campaign' && sub === 'put' && arg) {
    const campaign = validateCampaign(JSON.parse(readFileSync(arg, 'utf8')));
    result = await call('/admin/campaigns', 'PUT', campaign);
  } else if (command === 'campaign' && sub === 'list') result = await call('/admin/campaigns');
  else if (command === 'campaign' && ['pause', 'resume'].includes(sub) && arg) {
    const all = await call('/admin/campaigns');
    const campaign = all.find(c => c.id === arg);
    if (!campaign) throw new Error('Campaign not found');
    result = await call('/admin/campaigns', 'PUT', { ...campaign, enabled: sub === 'resume' });
  } else if (command === 'resolve' && sub && ['sent', 'retry'].includes(arg)) {
    if (arg === 'sent' && !extra) throw new Error('Supply the actual Meta message id');
    result = await call('/admin/resolve', 'POST', { id: sub, action: arg, message_id: extra });
  } else if (command === 'retry-event' && sub) result = await call('/admin/retry-event', 'POST', { id: sub, force: process.argv.includes('--force') });
  else if (command === 'pause' && sub) result = await call('/admin/pause', 'POST', { channel: sub, minutes: Number(arg || 60), drop_public: process.argv.includes('--drop-public') });
  else if (command === 'convert-urls' && sub) result = await call('/admin/convert-urls', 'POST', { campaign: sub, every: Number(arg || 2) });
  else if (command === 'convert-text' && sub) result = await call('/admin/convert-text', 'POST', { campaign: sub, every: Number(arg || 2) });
  else if (command === 'convert-direct' && sub) result = await call('/admin/convert-direct', 'POST', { campaign: sub });
  else throw new Error('Commands: status, outbox, events [recent], wake, fb-subscribe, fb-posts [cursor], campaign put <file>, campaign list, campaign pause/resume <id>, resolve <id> sent <message-id>|retry, retry-event <id>, pause <ig|fb> [minutes] [--drop-public], convert-direct <campaign-id>, convert-text <campaign-id> [every]');
  console.log(JSON.stringify(result, null, 2));
} catch (error) { console.error(error.message); process.exitCode = 1; }
