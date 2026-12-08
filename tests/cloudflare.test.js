import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const example = JSON.parse(readFileSync(new URL('../campaigns/guide.example.json', import.meta.url), 'utf8'));
const bundle = build({ entryPoints: ['cloudflare/worker.js'], bundle: true, write: false, format: 'esm', platform: 'neutral', loader: { '.html': 'text' }, external: ['cloudflare:workers', 'node:*'], target: 'es2022' }).then(r => r.outputFiles[0].text);
async function fixture(t, sending = true, extraBindings = {}) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: await bundle, compatibilityDate: '2026-10-30', compatibilityFlags: ['nodejs_compat'],
    durableObjects: { ACCOUNT: { className: 'InstagramAccount', useSQLite: true } },
    bindings: { MODE: 'mock', META_LOGIN_SETUP: 'unified', META_GRAPH_VERSION: 'v26.0', META_IG_USER_ID: 'test-account', META_ACCESS_TOKEN: 'mock-token', META_APP_SECRET: 'mock-secret', META_VERIFY_TOKEN: 'verify-test', CLOUD_ADMIN_TOKEN: 'admin-test', SENDING_ENABLED: String(sending), SEND_INTERVAL_MS: '1000', MOCK_FOLLOWERS: 'viewer', ...extraBindings },
  }));
  t.after(() => mf.dispose());
  const admin = (path, method = 'GET', body) => mf.dispatchFetch(`https://example.test/admin/${path}`, { method, headers: { Authorization: 'Bearer admin-test', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const webhook = body => {
    const raw = JSON.stringify(body);
    return mf.dispatchFetch('https://example.test/webhooks/instagram', { method: 'POST', body: raw, headers: { 'x-hub-signature-256': 'sha256=' + createHmac('sha256', 'mock-secret').update(raw).digest('hex') } });
  };
  const outbox = async () => (await admin('outbox')).json();
  return { mf, admin, webhook, outbox };
}
async function until(fn, timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  assert.fail('Timed out waiting for the Cloudflare alarm');
}

test('Cloudflare runtime verifies webhook requests and protects administration', async t => {
  const f = await fixture(t);
  const health = await f.mf.dispatchFetch('https://example.test/health');
  assert.equal((await health.json()).runtime, 'cloudflare');
  const challenge = await f.mf.dispatchFetch('https://example.test/webhooks/instagram?hub.mode=subscribe&hub.verify_token=verify-test&hub.challenge=123');
  assert.equal(await challenge.text(), '123');
  assert.equal((await f.mf.dispatchFetch('https://example.test/webhooks/instagram', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await f.mf.dispatchFetch('https://example.test/admin/status')).status, 401);
  assert.equal((await f.admin('status')).status, 200);
  const invalid = await f.admin('campaigns', 'PUT', { id: 'bad' });
  assert.equal(invalid.status, 400);
});

test('real Cloudflare SQLite and alarms run the entire comment-to-link branch without Meta calls', async t => {
  const f = await fixture(t);
  const campaign = { ...example, enabled: true, media_ids: ['test-post'], links: example.links.map(l => ({ ...l, follow_up: { ...l.follow_up, delay_seconds: 1 } })) };
  assert.equal((await f.admin('campaigns', 'PUT', campaign)).status, 200);
  const comment = { object: 'instagram', entry: [{ id: 'test-account', time: Date.now(), changes: [{ field: 'comments', value: { id: 'test-comment', from: { id: 'viewer' }, media: { id: 'test-post' }, text: 'GUIDE' } }] }] };
  assert.equal((await f.webhook(comment)).status, 200);
  assert.equal((await f.webhook(comment)).status, 200);
  const opening = await until(async () => (await f.outbox()).find(r => r.kind === 'private_reply' && r.status === 'sent'));
  assert.equal(opening.body.recipient.comment_id, 'test-comment');
  assert.equal((await f.outbox()).filter(r => r.kind === 'private_reply').length, 1);
  const sessionId = opening.id.split(':')[0];
  const interact = (mid, content) => f.webhook({ object: 'instagram', entry: [{ id: 'test-account', messaging: [{ sender: { id: 'viewer' }, recipient: { id: 'test-account' }, timestamp: Date.now(), ...content, ...(content.message ? { message: { mid, ...content.message } } : { postback: { mid, ...content.postback } }) }] }] });
  await interact('start', { message: { text: 'START' } });
  const menu = await until(async () => (await f.outbox()).find(r => r.id.includes(':menu:') && r.status === 'sent'));
  assert.equal(menu.body.message.attachment.payload.buttons.length, 2);
  await interact('choice', { postback: { payload: `flow:${sessionId}:link:templates` } });
  const followup = await until(async () => (await f.outbox()).find(r => r.id.endsWith(':followup:templates') && r.status === 'sent'));
  const link = (await f.outbox()).find(r => r.id.endsWith(':link:templates'));
  assert.equal(link.status, 'sent');
  const trackingUrl = link.body.message.attachment.payload.buttons[0].url;
  assert.match(trackingUrl, /^https:\/\/example\.test\/r\/[a-f0-9]{48}$/);
  const redirect = await f.mf.dispatchFetch(trackingUrl, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), example.links[1].url);
  assert.equal(followup.body.message.text, example.links[1].follow_up.text);
  await interact('stop', { message: { text: 'STOP' } });
  await until(async () => (await (await f.admin('status')).json()).sessions.some(s => s.state === 'stopped'));
});

test('recent event diagnostics identify comment targets without exposing message content', async t => {
  const f = await fixture(t, false);
  assert.equal((await f.mf.dispatchFetch('https://example.test/admin/events?recent=1')).status, 401);
  await f.webhook({ object: 'instagram', entry: [{ id: 'test-account', time: Date.now(), changes: [{ field: 'comments', value: { id: 'unmatched-comment', from: { id: 'viewer' }, media: { id: 'different-post' }, text: 'Private diagnostic text' } }] }] });
  await f.webhook({ object: 'instagram', entry: [{ id: 'test-account', messaging: [{ sender: { id: 'viewer' }, recipient: { id: 'test-account' }, timestamp: Date.now(), message: { mid: 'unmatched-dm', text: 'Private DM text' } }] }] });
  const recent = await (await f.admin('events?recent=1')).json();
  assert.equal(recent.length, 2);
  assert.equal(recent.find(e => e.type === 'comment').media_id, 'different-post');
  assert.equal(recent.find(e => e.type === 'interaction').media_id, null);
  assert.ok(recent.every(e => Number.isFinite(e.event_at)));
  assert.doesNotMatch(JSON.stringify(recent), /Private|senderId|"event"/);
  assert.deepEqual(await (await f.admin('events')).json(), []);
});

test('dashboard access tickets are single-use and session writes require the same origin', async t => {
  const f = await fixture(t, false);
  const page = await f.mf.dispatchFetch('https://example.test/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /script-src 'nonce-/);
  assert.match(await page.text(), /Your automations/);
  const { ticket } = await (await f.admin('login-link', 'POST')).json();
  const options = { method: 'POST', headers: { origin: 'https://example.test', 'content-type': 'application/json' }, body: JSON.stringify({ ticket }) };
  const login = await f.mf.dispatchFetch('https://example.test/auth/ticket', options);
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly; Secure; SameSite=Strict/);
  const again = await f.mf.dispatchFetch('https://example.test/auth/ticket', options);
  assert.equal(again.status, 401);
  const headers = { cookie: cookie.split(';')[0] };
  assert.equal((await f.mf.dispatchFetch('https://example.test/auth/session', { headers })).status, 200);
  assert.equal((await f.mf.dispatchFetch('https://example.test/admin/status', { headers })).status, 200);
  assert.equal((await f.mf.dispatchFetch('https://example.test/admin/wake', { method: 'POST', headers })).status, 403);
  assert.equal((await f.mf.dispatchFetch('https://example.test/admin/wake', { method: 'POST', headers: { ...headers, origin: 'https://example.test' } })).status, 200);
});

test('global Cloudflare sending switch holds queued DMs while preserving incoming events', async t => {
  const f = await fixture(t, false);
  await f.admin('campaigns', 'PUT', { ...example, enabled: true, media_ids: ['post'] });
  await f.webhook({ object: 'instagram', entry: [{ id: 'test-account', time: Date.now(), changes: [{ field: 'comments', value: { id: 'held-comment', from: { id: 'viewer' }, media: { id: 'post' }, text: 'GUIDE' } }] }] });
  const row = await until(async () => (await f.outbox()).find(r => r.kind === 'private_reply'));
  assert.equal(row.status, 'pending');
  assert.equal((await (await f.admin('status')).json()).sendingEnabled, false);
  const paused = { ...example, enabled: false, media_ids: ['post'] };
  await f.admin('campaigns', 'PUT', paused);
  assert.equal((await f.outbox())[0].status, 'cancelled');
});

test('tracked waitlist requests cancel the conditional reminder without creating a new messaging interaction', async t => {
  const f = await fixture(t);
  const link = { ...example.links[0], add_tags: ['interested'], on_click_tags: ['clicked_waitlist'], follow_up: { text: 'Join the waitlist', delay_seconds: 4, required_tags: ['interested'], skip_if_tags: ['clicked_waitlist'] } };
  await f.admin('campaigns', 'PUT', { ...example, enabled: true, media_ids: ['post'], links: [link] });
  await f.webhook({ object: 'instagram', entry: [{ id: 'test-account', time: Date.now(), changes: [{ field: 'comments', value: { id: 'tracked-comment', from: { id: 'viewer' }, media: { id: 'post' }, text: 'GUIDE' } }] }] });
  const opening = await until(async () => (await f.outbox()).find(r => r.kind === 'private_reply' && r.status === 'sent'));
  const id = opening.id.split(':')[0];
  await f.webhook({ object: 'instagram', entry: [{ id: 'test-account', messaging: [{ sender: { id: 'viewer' }, recipient: { id: 'test-account' }, timestamp: Date.now(), postback: { mid: 'tracked-choice', payload: `flow:${id}:link:guide` } }] }] });
  const delivery = await until(async () => (await f.outbox()).find(r => r.id.endsWith(':link:guide') && r.status === 'sent'));
  const url = delivery.body.message.attachment.payload.buttons[0].url;
  const before = await (await f.admin('status')).json();
  const result = await f.mf.dispatchFetch(url, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 human-browser' } });
  assert.equal(result.status, 302);
  assert.equal(result.headers.get('location'), link.url);
  const cancelled = await until(async () => (await f.outbox()).find(r => r.id.endsWith(':followup:guide') && r.status === 'cancelled'));
  assert.match(cancelled.error, /condition/);
  const after = await (await f.admin('status')).json();
  assert.deepEqual(after.inbox, before.inbox);
});

test('comments arriving before the next-video polling interval bind the new video without being lost', async t => {
  const at = Date.now() + 3000;
  const f = await fixture(t, false, { MOCK_VIDEOS: JSON.stringify([{ id: 'new-reel', media_type: 'VIDEO', timestamp: new Date(at).toISOString(), _availableAt: at }]) });
  assert.equal((await f.admin('campaigns', 'PUT', { ...example, enabled: true, target: { kind: 'next_video' } })).status, 200);
  await until(() => Date.now() >= at);
  await f.webhook({ object: 'instagram', entry: [{ id: 'test-account', time: Date.now(), changes: [{ field: 'comments', value: { id: 'early-comment', from: { id: 'viewer' }, media: { id: 'new-reel' }, text: 'GUIDE' } }] }] });
  const opening = await until(async () => (await f.outbox()).find(r => r.kind === 'private_reply'));
  assert.equal(opening.body.recipient.comment_id, 'early-comment');
  const list = await (await f.admin('campaigns')).json();
  assert.equal(list[0].target.bound_media_id, 'new-reel');
});

test('a constant stream of echo/read webhooks does not postpone sending', async t => {
  const f = await fixture(t);
  const campaign = { ...example, enabled: true, media_ids: ['test-post'] };
  assert.equal((await f.admin('campaigns', 'PUT', campaign)).status, 200);
  await f.webhook({ object: 'instagram', entry: [{ id: 'test-account', time: Date.now(), changes: [{ field: 'comments', value: { id: 'spam-c', from: { id: 'viewer' }, media: { id: 'test-post' }, text: 'GUIDE' } }] }] });
  let stop = false;
  const noise = (async () => {
    for (let i = 0; !stop; i++) {
      await f.webhook({ object: 'instagram', entry: [{ id: 'test-account', messaging: [{ sender: { id: 'test-account' }, recipient: { id: 'viewer' }, timestamp: Date.now(), message: { mid: `echo-${i}`, text: 'x', is_echo: true } }] }] });
      await new Promise(r => setTimeout(r, 300));
    }
  })();
  try {
    await until(async () => (await f.outbox()).find(r => r.kind === 'private_reply' && r.status === 'sent'), 8000);
  } finally { stop = true; await noise; }
});

test('a comment flood does not starve sends, and status reports pending per lane', async t => {
  const f = await fixture(t);
  assert.equal((await f.admin('campaigns', 'PUT', { ...example, enabled: true, media_ids: ['test-post'], require_follow: false })).status, 200);
  const changes = Array.from({ length: 60 }, (_, i) => ({ field: 'comments', value: { id: `flood-${i}`, from: { id: `fan-${i}` }, media: { id: i % 2 ? 'other-post' : 'test-post' }, text: 'GUIDE' } }));
  assert.equal((await f.webhook({ object: 'instagram', entry: [{ id: 'test-account', time: Date.now(), changes }] })).status, 200);
  const sent = await until(async () => {
    const rows = (await f.outbox()).filter(r => r.status === 'sent');
    return rows.length >= 2 && rows;
  }, 12000);
  assert.ok(sent.length >= 2);
  const status = await (await f.admin('status')).json();
  assert.equal(status.facebook.configured, false);
  assert.equal(status.nextPostArmed, false);
  assert.ok(Array.isArray(status.pending));
});

test('Facebook Page comment to DM runs through the same Worker callback', async t => {
  const f = await fixture(t, true, { FB_PAGE_ID: '111', FB_PAGE_ACCESS_TOKEN: 'page-mock' });
  const campaign = { ...example, id: 'fb-guide', enabled: true, media_ids: [], triggers: { comments: false }, facebook_post_ids: ['111_222'], keywords: ['GUIDE'] };
  const saved = await f.admin('campaigns', 'PUT', campaign);
  assert.equal(saved.status, 200, await saved.clone().text());
  const status = await (await f.admin('status')).json();
  assert.deepEqual(status.facebook, { configured: true, pageId: '111' });
  assert.equal((await (await f.admin('fb-posts')).json()).available, true);
  await f.webhook({ object: 'page', entry: [{ id: '111', time: Date.now(), changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: '222_7', post_id: '111_222', parent_id: '111_222', from: { id: '999' }, message: 'guide please', created_time: Math.floor(Date.now() / 1000) } }] }] });
  const opening = await until(async () => (await f.outbox()).find(r => r.kind === 'private_reply' && r.status === 'sent'));
  assert.equal(opening.body.recipient.comment_id, '222_7');
});

test('a Worker without a Page rejects Facebook campaigns at send time, not at webhook time', async t => {
  const f = await fixture(t);
  assert.equal((await (await f.admin('fb-posts')).json()).available, false);
  const res = await f.webhook({ object: 'page', entry: [{ id: '111', changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: 'x_1', post_id: '111_1', from: { id: '9' }, message: 'GUIDE' } }] }] });
  assert.equal(res.status, 200);
});

test('Meta sign-in needs the dashboard session and a valid one-time state', async t => {
  const f = await fixture(t, true, { META_APP_ID: '123', META_LOGIN_CONFIG_ID: '456' });
  assert.equal((await f.mf.dispatchFetch('https://example.test/auth/meta/start', { redirect: 'manual' })).status, 401);
  assert.equal((await f.mf.dispatchFetch('https://example.test/auth/meta/callback?code=x&state=forged')).status, 401);
  const status = await (await f.admin('status')).json();
  assert.equal(status.tokenSource, 'env');
});

test('manual rate-limit pause holds sending, drops queued public replies and reports drain time', async t => {
  const f = await fixture(t);
  const paused = await (await f.admin('pause', 'POST', { channel: 'ig', minutes: 60, drop_public: true })).json();
  const pausedAt = Date.parse(paused.paused_until);
  assert.ok(Math.abs(pausedAt - (Date.now() + 3600000)) < 5000);
  assert.equal(Date.parse(paused.drain_until) - pausedAt, 3600000);
  assert.equal(paused.dropped_public, 0);
  const campaign = { ...example, enabled: true, media_ids: ['test-post'] };
  assert.equal((await f.admin('campaigns', 'PUT', campaign)).status, 200);
  const comment = { object: 'instagram', entry: [{ id: 'test-account', time: Date.now(), changes: [{ field: 'comments', value: { id: 'held-comment', from: { id: 'viewer' }, media: { id: 'test-post' }, text: 'GUIDE' } }] }] };
  assert.equal((await f.webhook(comment)).status, 200);
  await until(async () => (await f.outbox()).some(r => r.kind === 'private_reply'));
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.ok((await f.outbox()).every(r => r.status === 'pending'), 'nothing is sent while paused');
  const status = await (await f.admin('status')).json();
  assert.equal(status.paused.ig, pausedAt);
  assert.ok(status.draining.ig > pausedAt);
  assert.equal((await f.admin('pause', 'POST', { channel: 'xx', minutes: 60 })).status, 400);
});
