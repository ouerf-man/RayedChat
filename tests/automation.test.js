import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { Store } from '../src/store.js';
import { Engine, DAY, WorkerLease } from '../src/engine.js';
import { MetaClient, MetaError, MockMeta } from '../src/meta.js';
import { validateCampaign, matches } from '../src/campaign.js';
import { normalizeWebhook, enqueueEvents, validSignature } from '../src/webhook.js';
import { createApp } from '../src/server.js';
import { config } from '../src/config.js';
import { bindNextVideos } from '../cloudflare/media-target.js';

const example = JSON.parse(readFileSync(new URL('../campaigns/guide.example.json', import.meta.url), 'utf8'));
function fixture(t, changes = {}) {
  const store = new Store(); t.after(() => store.close());
  let now = Date.now(); let serial = 0;
  const meta = new MockMeta();
  const engine = new Engine(store, meta, { now: () => now });
  engine.saveCampaign({ ...example, enabled: true, media_ids: ['post-1'], ...changes });
  const comment = (more = {}) => ({ id: `comment:${++serial}`, type: 'comment', senderId: 'viewer', commentId: `c-${serial}`, mediaId: 'post-1', text: 'GUIDE!', at: now, ...more });
  const inbound = (more = {}) => ({ id: `interaction:${++serial}`, type: 'interaction', senderId: 'viewer', text: 'START', payload: null, at: now, ...more });
  const session = () => store.get('SELECT * FROM sessions ORDER BY rowid DESC LIMIT 1');
  const drain = async () => { while (await engine.dispatchOne()) {} };
  const enroll = async () => { await engine.handle(comment()); await drain(); return session(); };
  const choose = async (link = 'guide', senderId = 'viewer') => engine.handle(inbound({ senderId, text: '', payload: `flow:${session().id}:link:${link}` }));
  return { store, meta, engine, comment, inbound, session, drain, enroll, choose, advance: n => { now += n; }, now: () => now };
}

test('real-shaped comment → DM → follow gate → menu → selected link → matching delayed follow-up', async t => {
  const f = fixture(t);
  const entry = { id: 'demo-account', time: f.now(), changes: [{ field: 'comments', value: { id: 'comment-real', from: { id: 'viewer' }, media: { id: 'post-1' }, text: 'GUIDE please' } }] };
  const events = normalizeWebhook({ object: 'instagram', entry: [entry] }, 'demo-account', f.now());
  assert.equal(enqueueEvents(f.store, events, f.now()), 1);
  assert.equal(enqueueEvents(f.store, events, f.now()), 0);
  assert.equal(await f.engine.processInbox(), true);
  await f.drain();
  assert.deepEqual(f.meta.sent[0].recipient, { comment_id: 'comment-real' });
  assert.equal(f.meta.sent.length, 1);
  await f.engine.handle(f.inbound()); await f.drain();
  assert.equal(f.session().state, 'awaiting_follow');
  assert.equal(f.meta.sent.at(-1).message.attachment.payload.buttons[0].type, 'postback');
  assert.equal(JSON.stringify(f.meta.sent).includes('https://example.com/'), false);
  f.meta.followers.add('viewer');
  await f.engine.handle(f.inbound({ text: '', payload: `flow:${f.session().id}:check` })); await f.drain();
  assert.equal(f.session().state, 'menu');
  assert.equal(f.meta.sent.at(-1).message.attachment.payload.buttons.length, 2);
  await f.choose('templates'); await f.drain();
  assert.equal(f.meta.sent.at(-1).message.attachment.payload.buttons[0].url, 'https://example.com/templates');
  const count = f.meta.sent.length;
  f.advance(29999); await f.drain(); assert.equal(f.meta.sent.length, count);
  f.advance(1); await f.drain();
  assert.equal(f.meta.sent.at(-1).message.text, example.links[1].follow_up.text);
  assert.equal(f.meta.sent.length, count + 1);
});

test('follow status is never queried from a comment; unavailable status locks resources', async t => {
  const f = fixture(t); let checks = 0;
  f.meta.follows = async () => { checks++; throw new MetaError('Profile unavailable'); };
  await f.enroll(); assert.equal(checks, 0);
  enqueueEvents(f.store, [f.inbound()], f.now()); await f.engine.processInbox();
  assert.equal(checks, 1);
  assert.equal(f.store.get("SELECT status FROM inbox").status, 'failed');
  assert.equal(f.store.all("SELECT * FROM outbox WHERE kind!='comment_reply'").length, 1);
});

test('repeat comments and repeat button taps deliver each resource and follow-up once', async t => {
  const f = fixture(t, { require_follow: false });
  await f.enroll(); await f.engine.handle(f.comment()); await f.drain();
  assert.equal(f.meta.sent.length, 1);
  await f.engine.handle(f.inbound()); await f.drain();
  await f.choose('guide'); await f.choose('guide'); await f.drain();
  f.advance(30000); await f.drain();
  assert.equal(f.store.all("SELECT * FROM outbox WHERE id LIKE '%:link:guide'").length, 1);
  assert.equal(f.store.all("SELECT * FROM outbox WHERE id LIKE '%:followup:guide'").length, 1);
  assert.equal(f.meta.sent.length, 4);
});

test('each campaign is pinned to post and keyword, with Unicode word matching', t => {
  const f = fixture(t);
  const c = validateCampaign({ ...example, enabled: true, media_ids: ['post-1'], keywords: ['AI', 'دليل'] });
  for (const text of ['AI please', 'send ai!', 'دليل من فضلك']) assert.equal(matches(c, f.comment({ text })), true);
  for (const text of ['email', 'chair', 'GUIDE', 'aix']) assert.equal(matches(c, f.comment({ text })), false);
  assert.equal(matches(c, f.comment({ mediaId: 'another-post', text: 'AI' })), false);
  assert.equal(matches({ ...c, match: 'exact' }, f.comment({ text: 'AI please' })), false);
  assert.equal(matches({ ...c, keywords: ['C++'] }, f.comment({ text: 'C++ please' })), true);
});

test('campaign validation enforces Meta template limits and safe configured URLs', () => {
  for (const mutation of [
    { links: [...example.links, ...example.links] }, { menu_message: 'x'.repeat(641) },
    { links: [{ ...example.links[0], url: 'javascript:alert(1)' }] },
    { links: [{ ...example.links[0], title: 'x'.repeat(21) }] },
    { links: [{ ...example.links[0], follow_up: { text: 'hi', delay_seconds: -1 } }] },
    { opening_message: 'missing code' }, { enabled: 'true' },
    { links: [{ ...example.links[0], follow_up: { text: 'ا'.repeat(501), delay_seconds: 1 } }] },
  ]) assert.throws(() => validateCampaign({ ...example, ...mutation }));
});

test('cross-contact, unknown-link, and foreign-account events cannot unlock a flow', async t => {
  const f = fixture(t, { require_follow: false }); await f.enroll();
  await f.choose('guide', 'attacker'); await f.choose('unknown'); await f.drain();
  assert.equal(f.meta.sent.length, 1);
  const payload = { object: 'instagram', entry: [{ id: 'foreign', time: f.now(), changes: [{ field: 'comments', value: { id: 'c', from: { id: 'x' }, media: { id: 'post-1' }, text: 'GUIDE' } }] }] };
  assert.deepEqual(normalizeWebhook(payload, 'demo-account'), []);
});

test('echoes, deleted messages, invalid/future timestamps and wrong recipients are ignored', t => {
  const f = fixture(t);
  const base = { sender: { id: 'viewer' }, recipient: { id: 'demo-account' }, timestamp: f.now(), message: { mid: 'm1', text: 'START' } };
  for (const message of [
    { ...base, message: { ...base.message, is_echo: true } },
    { ...base, message: { ...base.message, is_deleted: true } },
    { ...base, recipient: { id: 'other' } }, { ...base, timestamp: 'bad' },
    { ...base, timestamp: f.now() + 600000 },
  ]) assert.deepEqual(normalizeWebhook({ object: 'instagram', entry: [{ id: 'demo-account', messaging: [message] }] }, 'demo-account', f.now()), []);
  const normalized = normalizeWebhook({ object: 'instagram', entry: [{ id: 'demo-account', messaging: [base] }] }, 'demo-account', f.now());
  assert.equal(normalized[0].id, 'interaction:m1');
});

test('private reply expires after seven days; normal sends require inbound interaction', async t => {
  const f = fixture(t, { require_follow: false });
  await f.engine.handle(f.comment());
  f.advance(7 * DAY); await f.drain();
  assert.equal(f.meta.sent.length, 0);
  assert.equal(f.store.get('SELECT status FROM outbox').status, 'cancelled');
});

test('late scheduled follow-ups are cancelled at send time, even after a successful link delivery', async t => {
  const f = fixture(t, { require_follow: false }); await f.enroll();
  await f.engine.handle(f.inbound()); await f.drain(); await f.choose(); await f.drain();
  const count = f.meta.sent.length;
  f.advance(DAY + 1); await f.drain();
  assert.equal(f.meta.sent.length, count);
  assert.equal(f.store.get("SELECT status FROM outbox WHERE id LIKE '%:followup:guide'").status, 'cancelled');
});

test('STOP cancels pending deliveries across campaigns and blocks new comments', async t => {
  const f = fixture(t, { require_follow: false }); await f.enroll();
  await f.engine.handle(f.inbound()); await f.drain(); await f.choose();
  await f.engine.handle(f.inbound({ text: 'STOP' })); await f.drain();
  assert.equal(f.meta.sent.length, 2);
  assert.equal(f.store.get('SELECT opted_out FROM contacts').opted_out, 1);
  await f.engine.handle(f.comment()); await f.drain(); assert.equal(f.meta.sent.length, 2);
});

test('disabling a campaign cancels pending sends and blocks buttons in existing sessions', async t => {
  const f = fixture(t, { require_follow: false }); await f.enroll();
  await f.engine.handle(f.inbound());
  f.engine.saveCampaign({ ...JSON.parse(f.session().campaign), enabled: false });
  await f.drain(); await f.choose(); await f.drain();
  assert.equal(f.meta.sent.length, 1);
  assert.equal(f.store.get("SELECT status FROM outbox WHERE kind='message'").status, 'cancelled');
});

test('campaign edits do not change the promised resource in existing sessions', async t => {
  const f = fixture(t, { require_follow: false }); await f.enroll();
  const changed = JSON.parse(f.session().campaign); changed.links[0].url = 'https://example.com/new';
  f.engine.saveCampaign(changed); await f.choose(); await f.drain();
  assert.equal(f.meta.sent.at(-1).message.attachment.payload.buttons[0].url, example.links[0].url);
});

test('overlapping campaigns require an explicit start code and scope buttons to their sessions', async t => {
  const f = fixture(t, { require_follow: false }); await f.enroll();
  const first = f.session();
  f.engine.saveCampaign({ ...example, id: 'other', enabled: true, require_follow: false, media_ids: ['post-2'] });
  await f.engine.handle(f.comment({ mediaId: 'post-2' })); await f.drain();
  await f.engine.handle(f.inbound()); await f.drain(); assert.equal(f.meta.sent.length, 2);
  await f.engine.handle(f.inbound({ text: `START ${first.id}` })); await f.drain();
  assert.equal(f.meta.sent.length, 3);
  assert.match(f.meta.sent.at(-1).message.attachment.payload.buttons[0].payload, new RegExp(first.id));
});

test('uncertain sends are never auto-retried; dependent follow-ups cannot overtake delivery', async t => {
  const f = fixture(t, { require_follow: false }); await f.enroll();
  await f.engine.handle(f.inbound()); await f.drain(); await f.choose();
  f.meta.send = async () => { throw new MetaError('timeout', { uncertain: true }); };
  await f.drain(); f.advance(60000); await f.drain();
  assert.equal(f.store.get("SELECT status FROM outbox WHERE id LIKE '%:link:guide'").status, 'uncertain');
  assert.equal(f.store.get("SELECT status FROM outbox WHERE id LIKE '%:followup:guide'").status, 'pending');
});

test('rate limits back off; success clears the error without duplicating an outbox item', async t => {
  const f = fixture(t); await f.engine.handle(f.comment());
  f.meta.send = async () => { throw new MetaError('rate limited', { retryable: true, retryAfterMs: 60000 }); };
  await f.drain(); assert.equal(f.store.get('SELECT status FROM outbox').status, 'pending');
  f.advance(59999); assert.equal(await f.engine.dispatchOne(), false);
  f.advance(1); f.meta.send = async () => ({ message_id: 'real-mid' }); await f.drain();
  assert.equal(f.store.get('SELECT status FROM outbox').status, 'sent');
  assert.equal(f.store.get('SELECT message_id FROM outbox').message_id, 'real-mid');
});

test('Meta transport uses the configured API version, authorization header, and exact follow field', async () => {
  const settings = { accountId: '123', graphVersion: 'v26.0', accessToken: 'secret', loginSetup: 'instagram' };
  const requests = [];
  const client = new MetaClient(settings, async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify(options.method === 'GET' ? { is_user_follow_business: true } : { message_id: 'mid' }));
  });
  assert.equal(await client.follows('viewer'), true);
  assert.equal(requests[0].url.origin, 'https://graph.instagram.com');
  assert.equal(requests[0].url.searchParams.get('fields'), 'is_user_follow_business');
  assert.equal(requests[0].url.searchParams.has('access_token'), false);
  assert.equal(requests[0].options.headers.Authorization, 'Bearer secret');
  assert.equal(requests[0].options.redirect, 'manual');
  await client.send({ recipient: { comment_id: 'comment' }, message: { text: 'hello' } });
  assert.equal(requests[1].url.pathname, '/v26.0/123/messages');
  assert.equal(JSON.parse(requests[1].options.body).recipient.comment_id, 'comment');
  await client.subscribe();
  assert.equal(requests[2].url.pathname, '/v26.0/123/subscribed_apps');
});

test('Meta transport locks missing profile status and classifies network/429/5xx without exposing secrets', async () => {
  const settings = { accountId: '123', graphVersion: 'v26.0', accessToken: 'secret' };
  const missing = new MetaClient(settings, async () => new Response('{}'));
  await assert.rejects(missing.follows('viewer'), /did not return/);
  await assert.rejects(missing.send({}), e => e.uncertain);
  const network = new MetaClient(settings, async () => { throw new Error('secret'); });
  await assert.rejects(network.send({}), e => e.uncertain && !e.message.includes('secret'));
  await assert.rejects(network.follows('viewer'), e => e.retryable && !e.uncertain);
  const limited = new MetaClient(settings, async () => new Response(JSON.stringify({ error: { code: 4, message: 'secret' } }), { status: 429, headers: { 'retry-after': '60' } }));
  await assert.rejects(limited.send({}), e => e.retryable && e.retryAfterMs === 60000 && !e.message.includes('secret'));
  const serverError = new MetaClient(settings, async () => new Response('{}', { status: 503 }));
  await assert.rejects(serverError.send({}), e => e.uncertain && !e.retryable);
});

test('the default Meta transport preserves the global fetch receiver required by Workers', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = function () {
    assert.equal(this, globalThis);
    return Promise.resolve(new Response(JSON.stringify({ id: 'account', username: 'creator' })));
  };
  try {
    const client = new MetaClient({ accountId: 'account', graphVersion: 'v26.0', accessToken: 'test' });
    assert.equal((await client.profile()).username, 'creator');
  } finally { globalThis.fetch = original; }
});

test('Meta redirects are rejected without forwarding credentials or retrying a possible send', async () => {
  let calls = 0;
  const client = new MetaClient({ accountId: 'account', graphVersion: 'v26.0', accessToken: 'secret' }, async (_url, options) => {
    calls++;
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location: 'https://unrelated.example/' } });
  });
  await assert.rejects(client.send({}), e => e.uncertain && !e.retryable);
  assert.equal(calls, 1);
});

test('Unified Login sends messages, checks follows and subscribes on graph.facebook.com with the Instagram account id', async () => {
  const requests = [];
  const client = new MetaClient({ accountId: 'ig-account', graphVersion: 'v26.0', accessToken: 'system-user-token', loginSetup: 'unified' }, async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify(options.method === 'GET' ? { is_user_follow_business: true } : { message_id: 'mid', success: true }));
  });
  await client.send({ recipient: { comment_id: 'comment-1' }, message: { text: 'hello' } });
  assert.equal(await client.follows('viewer'), true);
  await client.subscribe();
  assert.deepEqual(requests.map(r => r.url.origin), Array(3).fill('https://graph.facebook.com'));
  assert.deepEqual(requests.map(r => r.url.pathname), ['/v26.0/ig-account/messages', '/v26.0/viewer', '/v26.0/ig-account/subscribed_apps']);
  for (const request of requests) assert.equal(request.options.headers.Authorization, 'Bearer system-user-token');
  assert.equal(new MetaClient({}).host, 'graph.facebook.com');
  assert.throws(() => new MetaClient({ loginSetup: 'anything' }), /Unsupported/);
});

test('worker lease prevents competing workers and recovers interrupted jobs conservatively', t => {
  const f = fixture(t); let now = f.now();
  const a = new WorkerLease(f.store, () => now), b = new WorkerLease(f.store, () => now);
  a.acquire(); assert.throws(() => b.acquire(), /Another worker/);
  f.store.run("INSERT INTO inbox(id,event,status,created_at,due_at) VALUES ('stale','{}','processing',?,?)", now, now);
  now += 60001; b.acquire();
  assert.equal(f.store.get("SELECT status FROM inbox WHERE id='stale'").status, 'pending');
  a.release(); assert.throws(() => a.acquire(), /Another worker/); b.release(); a.acquire(); a.release();
});

test('a crash during send is recovered as uncertain and never resent automatically', async t => {
  const f = fixture(t); await f.engine.handle(f.comment());
  f.store.run("UPDATE outbox SET status='sending'");
  const lease = new WorkerLease(f.store); lease.acquire();
  assert.equal(f.store.get('SELECT status FROM outbox').status, 'uncertain');
  await f.drain(); assert.equal(f.meta.sent.length, 0); lease.release();
});

test('blocked follow-ups expire even when the parent send remains uncertain', async t => {
  const f = fixture(t, { require_follow: false }); await f.enroll();
  await f.choose();
  f.meta.send = async () => { throw new MetaError('timeout', { uncertain: true }); };
  await f.drain(); f.advance(DAY + 1); await f.drain();
  assert.equal(f.store.get("SELECT status FROM outbox WHERE id LIKE '%:followup:guide'").status, 'cancelled');
});

test('accepts both documented envelope and comment-entry shapes, using the original timestamp', t => {
  const f = fixture(t);
  const change = { field: 'comments', value: { id: 'different-shape', created_time: new Date(f.now() - 1000).toISOString(), from: { id: 'viewer' }, media: { id: 'post-1' }, text: 'GUIDE' } };
  const events = normalizeWebhook([{ object: 'instagram', entry: [{ id: 'demo-account', time: f.now(), ...change }] }], 'demo-account', f.now());
  assert.equal(events.length, 1); assert.equal(events[0].at, f.now() - 1000);
});

test('database survives restart and refuses cross-mode or cross-account reuse', t => {
  const dir = mkdtempSync(join(tmpdir(), 'comment-dm-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.sqlite');
  let store = new Store(file, 'mock', 'one');
  store.run("INSERT INTO contacts(id) VALUES ('viewer')"); store.close();
  store = new Store(file, 'mock', 'one'); assert.equal(store.get('SELECT id FROM contacts').id, 'viewer'); store.close();
  assert.throws(() => new Store(file, 'live', 'one'), /mode mismatch/);
  assert.throws(() => new Store(file, 'mock', 'two'), /accountId mismatch/);
});

test('webhook endpoint verifies challenge, signature and body; persists duplicates once before acknowledging', async t => {
  const f = fixture(t);
  const appSecret = 'test-app-secret';
  const server = createApp({ appSecret, verifyToken: 'verify-me', accountId: 'demo-account', mode: 'mock' }, f.store);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}/webhooks/instagram`;
  assert.equal((await fetch(`${url}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc`)).status, 403);
  const verified = await fetch(`${url}?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=abc`);
  assert.equal(await verified.text(), 'abc');
  const body = JSON.stringify({ object: 'instagram', entry: [{ id: 'demo-account', time: f.now(), changes: [{ field: 'comments', value: { id: 'webhook-comment', from: { id: 'viewer' }, media: { id: 'post-1' }, text: 'GUIDE' } }] }] });
  const sig = raw => `sha256=${createHmac('sha256', appSecret).update(raw).digest('hex')}`;
  assert.equal(validSignature(Buffer.from(body), 'sha256=wrong', appSecret), false);
  assert.equal((await fetch(url, { method: 'POST', body })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', body: body + ' ', headers: { 'x-hub-signature-256': sig(body) } })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', body: '{', headers: { 'x-hub-signature-256': sig('{') } })).status, 400);
  for (let i = 0; i < 2; i++) assert.equal((await fetch(url, { method: 'POST', body, headers: { 'x-hub-signature-256': sig(body) } })).status, 200);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM inbox').n, 1);
  assert.equal(f.meta.sent.length, 0);
  assert.equal((await fetch(url.replace('/webhooks/instagram', '/campaigns'))).status, 404);
});

test('live mode requires all credentials and mock defaults cannot silently enable real sending', () => {
  assert.equal(config({}).mode, 'mock');
  assert.equal(config({}).loginSetup, 'unified');
  assert.equal(config({ META_LOGIN_SETUP: 'instagram' }).loginSetup, 'instagram');
  assert.throws(() => config({ META_LOGIN_SETUP: 'anything' }), /META_LOGIN_SETUP/);
  assert.throws(() => config({ MODE: 'live' }), /Missing live configuration/);
  assert.throws(() => config({ MODE: 'typo' }), /MODE/);
  assert.throws(() => config({ SEND_INTERVAL_MS: '0' }), /SEND_INTERVAL_MS/);
  assert.throws(() => config({ META_GRAPH_VERSION: '../bad' }), /META_GRAPH_VERSION/);
});

test('example follow-gate flow accepts any comment and delivers three links after the follow check', async t => {
  const source = JSON.parse(readFileSync(new URL('../campaigns/examples/follow-gate.json', import.meta.url), 'utf8'));
  const f = fixture(t, { ...source, enabled: true, media_ids: ['post-1'] });
  await f.engine.handle(f.comment({ text: 'thanks' })); await f.drain();
  assert.deepEqual(f.meta.sent[0].message.attachment.payload.buttons.map(b => [b.type, b.title]), [['postback', source.opening_button]]);
  await f.engine.handle(f.inbound()); await f.drain();
  assert.equal(f.session().state, 'awaiting_follow');
  f.meta.followers.add('viewer');
  await f.engine.handle(f.inbound({ text: '', payload: `flow:${f.session().id}:check` })); await f.drain();
  assert.deepEqual(f.meta.sent.at(-1).message.attachment.payload.buttons.map(b => b.url), source.links.map(l => l.url));
  assert.equal(f.meta.sent.length, 3);
});

test('example choices flow delivers waitlist then guide and suppresses its reminder after a waitlist open', async t => {
  const source = JSON.parse(readFileSync(new URL('../campaigns/examples/choices-reminder.json', import.meta.url), 'utf8'));
  const f = fixture(t, { ...source, enabled: true, media_ids: ['post-1'] });
  await f.engine.handle(f.comment({ text: 'guide' })); await f.drain();
  assert.equal(f.meta.sent[0].message.attachment.payload.buttons.filter(b => b.type === 'postback').length, 2);
  await f.choose('waitlist'); await f.drain();
  assert.equal(f.meta.sent.length, 3);
  assert.equal(f.meta.sent[1].message.attachment.payload.buttons[0].url, source.links[0].url);
  assert.equal(f.meta.sent[2].message.attachment.payload.buttons[0].url, source.links[0].after.url);
  assert.equal(f.store.get("SELECT tag FROM contact_tags WHERE contact_id='viewer'").tag, 'interested');
  f.store.run("INSERT INTO contact_tags VALUES ('viewer','clicked_waitlist')");
  f.advance(10800000); await f.drain();
  assert.equal(f.meta.sent.length, 3);
  assert.equal(f.store.get("SELECT status FROM outbox WHERE id LIKE '%:followup:waitlist'").status, 'cancelled');
});

test('guide-only choice never joins the waitlist reminder branch', async t => {
  const source = JSON.parse(readFileSync(new URL('../campaigns/examples/choices-reminder.json', import.meta.url), 'utf8'));
  const f = fixture(t, { ...source, enabled: true, media_ids: ['post-1'] });
  await f.engine.handle(f.comment({ text: 'guide' })); await f.drain(); await f.choose('guide-only'); await f.drain();
  f.advance(10800000); await f.drain();
  assert.equal(f.meta.sent.length, 2);
  assert.equal(f.store.all('SELECT * FROM contact_tags').length, 0);
});

test('next video targeting selects the earliest new video, excludes existing videos and stays bound', async t => {
  const f = fixture(t, { enabled: true, target: { kind: 'next_video', armed_at: new Date(fixedTime()).toISOString(), baseline_ids: ['old'] } });
  function fixedTime() { return Date.parse('2026-11-01T12:00:00.000Z'); }
  f.meta.videos = [
    { id: 'second', media_type: 'VIDEO', timestamp: '2026-11-01T12:02:00Z' },
    { id: 'old', media_type: 'VIDEO', timestamp: '2026-11-01T12:00:00Z' },
    { id: 'first', media_type: 'VIDEO', timestamp: '2026-11-01T12:01:00Z', permalink: 'https://example.com/reel' },
  ];
  await bindNextVideos(f.store, f.meta, fixedTime() + 300000);
  const saved = JSON.parse(f.store.get('SELECT config FROM campaigns').config);
  assert.deepEqual(saved.media_ids, ['first']);
  assert.equal(saved.target.bound_media_id, 'first');
  f.meta.videos.unshift({ id: 'third', media_type: 'VIDEO', timestamp: '2026-11-01T12:00:01Z' });
  await bindNextVideos(f.store, f.meta, fixedTime() + 400000);
  assert.deepEqual(JSON.parse(f.store.get('SELECT config FROM campaigns').config).media_ids, ['first']);
});

test('next post targeting also binds a new carousel, but not a photo', async t => {
  const at = Date.parse('2026-11-01T12:00:00.000Z');
  const f = fixture(t, { enabled: true, target: { kind: 'next_video', armed_at: new Date(at).toISOString(), baseline_ids: [] } });
  f.meta.videos = [
    { id: 'photo', media_type: 'IMAGE', timestamp: '2026-11-01T12:00:30Z' },
    { id: 'carousel', media_type: 'CAROUSEL_ALBUM', timestamp: '2026-11-01T12:01:00Z', permalink: 'https://example.com/p' },
  ];
  await bindNextVideos(f.store, f.meta, at + 300000);
  assert.deepEqual(JSON.parse(f.store.get('SELECT config FROM campaigns').config).media_ids, ['carousel']);
});
