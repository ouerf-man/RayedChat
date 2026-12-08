import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.js';
import { Engine, DAY } from '../src/engine.js';
import { MetaError, MockMeta } from '../src/meta.js';
import { validateCampaign } from '../src/campaign.js';
import { normalizeWebhook } from '../src/webhook.js';
import { bindNextVideos } from '../cloudflare/media-target.js';

const example = JSON.parse(readFileSync(new URL('../campaigns/guide.example.json', import.meta.url), 'utf8'));
const quick = { ...example, flow_type: 'quick', require_follow: false, opening_button: 'Send it', delivery_message: 'Here 👇' };
function fixture(t, changes = {}) {
  const store = new Store(); t.after(() => store.close());
  let now = Date.now(); let serial = 0;
  const meta = new MockMeta();
  const engine = new Engine(store, meta, { now: () => now });
  if (changes !== null) engine.saveCampaign({ ...quick, enabled: true, media_ids: ['post-1'], ...changes });
  const dm = (text, more = {}) => ({ id: `interaction:${++serial}`, type: 'interaction', channel: 'ig', source: 'dm', senderId: 'viewer', text, payload: null, at: now, ...more });
  const comment = (more = {}) => ({ id: `comment:${++serial}`, type: 'comment', channel: 'ig', senderId: 'viewer', commentId: `c-${serial}`, mediaId: 'post-1', text: 'GUIDE', at: now, ...more });
  const drain = async () => { while (await engine.dispatchOne()) {} };
  const sessions = () => store.all('SELECT * FROM sessions ORDER BY rowid');
  return { store, meta, engine, dm, comment, drain, sessions, advance: n => { now += n; }, now: () => now };
}

test('DM keyword answers in the DM without a private reply; other DMs are left alone', async t => {
  const f = fixture(t, { keywords: ['GUIDE'], triggers: { comments: true, dm: true } });
  await f.engine.handle(f.dm('hello, how are you?')); await f.drain();
  await f.engine.handle(f.dm('can you guide me with my project')); await f.drain();
  assert.equal(f.meta.sent.length, 0, 'exact match by default: a sentence containing the word is not a trigger');
  await f.engine.handle(f.dm('Guide 🙏')); await f.drain();
  assert.equal(f.meta.sent.length, 1);
  assert.deepEqual(f.meta.sent[0].recipient, { id: 'viewer' });
  assert.equal(f.meta.sent[0].message.attachment.payload.text, 'Here 👇');
  assert.equal(f.store.all("SELECT * FROM outbox WHERE kind='private_reply'").length, 0);
});

test('DM keyword is off unless the campaign turns it on', async t => {
  const f = fixture(t, { keywords: ['GUIDE'] });
  await f.engine.handle(f.dm('GUIDE')); await f.drain();
  assert.equal(f.meta.sent.length, 0);
});

test('a double-sent keyword answers once; typing it again later restarts the flow', async t => {
  const f = fixture(t, { keywords: ['GUIDE'], triggers: { dm: true } });
  await f.engine.handle(f.dm('guide')); await f.engine.handle(f.dm('guide')); await f.drain();
  assert.equal(f.meta.sent.length, 1);
  f.advance(10 * 60000);
  await f.engine.handle(f.dm('GUIDE')); await f.drain();
  assert.equal(f.meta.sent.length, 2);
  assert.equal(f.sessions().filter(s => s.state !== 'stopped').length, 1);
});

test('story reply keyword triggers only with the story trigger on', async t => {
  const f = fixture(t, { keywords: ['studio'], triggers: { comments: false, story_reply: true } });
  const now = f.now();
  const [event] = normalizeWebhook({ object: 'instagram', entry: [{ id: 'demo-account', time: now, messaging: [{ sender: { id: 'viewer' }, recipient: { id: 'demo-account' }, timestamp: now, message: { mid: 'm-story', text: 'Studio', reply_to: { story: { id: 's1', url: 'https://x' } } } }] }] }, 'demo-account', now);
  assert.equal(event.source, 'story_reply');
  await f.engine.handle(f.dm('studio')); await f.drain();
  assert.equal(f.meta.sent.length, 0, 'plain DM does not fire a story-only automation');
  await f.engine.handle(event); await f.drain();
  assert.equal(f.meta.sent.length, 1);
});

test('DM trigger still applies the follow gate on Instagram', async t => {
  const f = fixture(t, { keywords: ['GUIDE'], triggers: { dm: true }, require_follow: true });
  await f.engine.handle(f.dm('guide')); await f.drain();
  assert.equal(f.meta.sent.length, 1);
  assert.equal(f.meta.sent[0].message.attachment.payload.buttons[0].type, 'postback');
  const sid = f.sessions()[0].id;
  // Repeated "I'm following" taps from a non-follower queue one prompt at a time.
  f.meta.send = async () => { throw new MetaError('slow', { retryable: true }); };
  await f.engine.handle(f.dm('', { payload: `flow:${sid}:check` }));
  await f.engine.handle(f.dm('', { payload: `flow:${sid}:check` }));
  assert.equal(f.store.all("SELECT * FROM outbox WHERE id LIKE ? AND status='pending'", `${sid}:follow:%`).length, 1);
});

test('newest automation wins when two use the same DM keyword', async t => {
  const f = fixture(t, null);
  f.engine.saveCampaign({ ...quick, id: 'a-old', enabled: true, keywords: ['GUIDE'], triggers: { comments: false, dm: true }, delivery_message: 'old' });
  f.advance(1000);
  f.engine.saveCampaign({ ...quick, id: 'b-new', enabled: true, keywords: ['GUIDE'], triggers: { comments: false, dm: true }, delivery_message: 'new' });
  await f.engine.handle(f.dm('GUIDE')); await f.drain();
  assert.equal(f.meta.sent[0].message.attachment.payload.text, 'new');
});

test('Facebook comment → private reply to the Page comment → tap → link via the Page, no follow gate', async t => {
  const f = fixture(t, { media_ids: [], triggers: { comments: false }, facebook_post_ids: ['111_222'], any_comment: true, require_follow: true });
  const now = f.now();
  const events = normalizeWebhook({ object: 'page', entry: [{ id: '111', time: now, changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: '222_9', post_id: '111_222', parent_id: '111_222', from: { id: '555' }, message: 'nice', created_time: Math.floor(now / 1000) } }] }] }, 'demo-account', now, '111');
  assert.equal(events.length, 1);
  await f.engine.handle(events[0]); await f.drain();
  assert.deepEqual(f.meta.sent[0].recipient, { comment_id: '222_9' });
  assert.equal(f.meta.sent[0].channel, 'fb');
  const sid = f.sessions()[0].id;
  let checked = false; f.meta.follows = async () => { checked = true; return false; };
  await f.engine.handle({ id: 'interaction:fb:tap', type: 'interaction', channel: 'fb', source: 'dm', senderId: 'fb:555', text: '', payload: `flow:${sid}:menu`, at: f.now() }); await f.drain();
  assert.equal(checked, false);
  assert.deepEqual(f.meta.sent[1].recipient, { id: '555' });
  assert.equal(f.meta.sent[1].channel, 'fb');
  // The same Instagram comment trigger does not answer Facebook and vice versa.
  await f.engine.handle(f.comment({ mediaId: '111_222' })); await f.drain();
  assert.equal(f.meta.sent.length, 2);
});

test('Page events are ignored when no Page is configured', () => {
  const now = Date.now();
  assert.deepEqual(normalizeWebhook({ object: 'page', entry: [{ id: '111', changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: 'x', post_id: 'y', from: { id: 'z' }, message: 'm' } }] }] }, 'demo-account', now), []);
});

test('a commenter whose opening failed can comment again and get a DM', async t => {
  const f = fixture(t, { keywords: ['GUIDE'] });
  f.meta.send = async () => { throw new MetaError('Meta rejected request: HTTP 400, code 10'); };
  await f.engine.handle(f.comment()); await f.drain();
  assert.equal(f.store.get("SELECT status FROM outbox").status, 'failed');
  f.meta.send = MockMeta.prototype.send.bind(f.meta);
  await f.engine.handle(f.comment()); await f.drain();
  assert.equal(f.meta.sent.length, 1);
});

test('a tap on an uncertain opening proves delivery and continues the flow', async t => {
  const f = fixture(t, { keywords: ['GUIDE'] });
  f.meta.send = async () => { throw new MetaError('timeout', { uncertain: true }); };
  await f.engine.handle(f.comment()); await f.drain();
  assert.equal(f.store.get("SELECT status FROM outbox WHERE kind='private_reply'").status, 'uncertain');
  f.meta.send = MockMeta.prototype.send.bind(f.meta);
  const sid = f.sessions()[0].id;
  await f.engine.handle(f.dm('Send it', { payload: `flow:${sid}:menu` })); await f.drain();
  assert.equal(f.meta.sent.length, 1);
  assert.equal(f.store.get('SELECT status FROM outbox WHERE id=?', `${sid}:opening`).status, 'sent');
});

test('a Meta rate limit pauses the channel without burning attempts', async t => {
  const f = fixture(t, { keywords: ['GUIDE'] });
  let calls = 0;
  f.meta.send = async () => { calls++; throw new MetaError('limited', { rateLimited: true, retryable: true, retryAfterMs: 120000 }); };
  await f.engine.handle(f.comment());
  assert.equal(await f.engine.dispatchOne(['ig', 'private_reply']), 'paused');
  assert.equal(await f.engine.dispatchOne(['ig', 'private_reply']), 'paused');
  assert.equal(calls, 1);
  const row = f.store.get('SELECT status,attempts FROM outbox');
  assert.deepEqual({ ...row }, { status: 'pending', attempts: 0 });
  f.advance(120001);
  assert.equal(await f.engine.dispatchOne(['ig', 'private_reply']), 'paused', 'first strike pauses 15 minutes, longer than retry-after');
  f.advance(15 * 60000); f.meta.send = MockMeta.prototype.send.bind(f.meta);
  assert.equal(await f.engine.dispatchOne(['ig', 'private_reply']), 'sent');
  assert.equal(f.engine.draining('ig'), true, 'after the pause the channel drains slowly');
});

test('repeated rate limits back off 15, 30, then 60 minutes and reset after 3 quiet hours', async t => {
  const f = fixture(t, { keywords: ['GUIDE'] });
  f.meta.send = async () => { throw new MetaError('limited', { rateLimited: true, retryable: true }); };
  await f.engine.handle(f.comment());
  const pauses = [];
  for (let i = 0; i < 4; i++) {
    const before = f.now();
    assert.equal(await f.engine.dispatchOne(['ig', 'private_reply']), 'paused');
    pauses.push((f.engine.pausedUntil('ig') - before) / 60000);
    f.advance(f.engine.pausedUntil('ig') - f.now());
  }
  assert.deepEqual(pauses, [15, 30, 60, 60]);
  f.advance(3 * 3600000 + 1);
  await f.engine.dispatchOne(['ig', 'private_reply']);
  assert.equal((f.engine.pausedUntil('ig') - f.now()) / 60000, 15);
});

test('taps and DMs are processed before a backlog of comments', async t => {
  const f = fixture(t, { keywords: ['GUIDE'], triggers: { dm: true } });
  const { enqueueEvents } = await import('../src/webhook.js');
  enqueueEvents(f.store, Array.from({ length: 20 }, (_, i) => f.comment({ senderId: `u${i}` })), f.now());
  enqueueEvents(f.store, [f.dm('guide', { senderId: 'chatter' })], f.now());
  await f.engine.processInbox();
  assert.equal(f.sessions()[0].sender_id, 'chatter');
});

test('validation: at least one trigger; DM and story triggers need keywords', () => {
  const base = { ...quick, enabled: true };
  assert.throws(() => validateCampaign({ ...base, media_ids: [], keywords: ['x'] }), /at least one trigger/);
  assert.throws(() => validateCampaign({ ...base, media_ids: [], keywords: [], any_comment: true, triggers: { dm: true } }), /need at least one keyword/);
  assert.throws(() => validateCampaign({ ...base, media_ids: [], keywords: ['x'], facebook_post_ids: ['abc'] }), /Facebook post ids/);
  const ok = validateCampaign({ ...base, media_ids: [], keywords: ['x'], triggers: { dm: true } });
  assert.deepEqual(ok.triggers, { comments: true, dm: true, story_reply: false });
  // Old campaigns without the new fields stay valid and comment-only.
  assert.deepEqual(validateCampaign({ ...base, media_ids: ['p'], keywords: ['x'] }).triggers, { comments: true, dm: false, story_reply: false });
});

test('two prepared next-post automations take the next two posts in arming order', async t => {
  const f = fixture(t, null);
  const at = Date.parse('2026-11-01T12:00:00.000Z');
  for (const [id, offset] of [['second', 1000], ['first', 0]]) f.engine.saveCampaign({ ...quick, id, enabled: true, keywords: ['x'], target: { kind: 'next_video', armed_at: new Date(at + offset).toISOString(), baseline_ids: [] } });
  f.meta.videos = [{ id: 'reel-a', media_type: 'VIDEO', timestamp: '2026-11-01T12:05:00Z' }];
  await bindNextVideos(f.store, f.meta, at + 600000);
  const bound = () => Object.fromEntries(f.store.all('SELECT id,config FROM campaigns').map(r => [r.id, JSON.parse(r.config).media_ids[0]]));
  assert.deepEqual(bound(), { first: 'reel-a', second: '__next_video__' });
  f.meta.videos.push({ id: 'photo', media_type: 'IMAGE', timestamp: '2026-11-01T12:06:00Z' }, { id: 'reel-b', media_type: 'VIDEO', timestamp: '2026-11-01T12:07:00Z' });
  await bindNextVideos(f.store, f.meta, at + 900000);
  assert.deepEqual(bound(), { first: 'reel-a', second: 'reel-b' });
});

test('an opening is never sent after its 7-day private-reply window', async t => {
  const f = fixture(t, { keywords: ['GUIDE'] });
  await f.engine.handle(f.comment());
  f.advance(7 * DAY); await f.drain();
  assert.equal(f.meta.sent.length, 0);
});

test('a DM keyword whose follow check fails is answered on the retry, not dropped', async t => {
  const f = fixture(t, { keywords: ['GUIDE'], triggers: { dm: true }, require_follow: true });
  const { enqueueEvents } = await import('../src/webhook.js');
  let calls = 0;
  f.meta.follows = async () => { if (++calls === 1) throw new MetaError('busy', { retryable: true }); return true; };
  enqueueEvents(f.store, [f.dm('guide')], f.now());
  await f.engine.processInbox();
  assert.equal(f.store.get('SELECT status FROM inbox').status, 'pending');
  f.advance(31000); await f.engine.processInbox(); await f.drain();
  assert.equal(f.meta.sent.length, 1);
  assert.equal(f.meta.sent[0].message.attachment.payload.text, 'Here 👇');
});

test('DONE and MENU never trigger a DM keyword automation', async t => {
  const f = fixture(t, { keywords: ['menu'], triggers: { dm: true } });
  await f.engine.handle(f.dm('MENU')); await f.drain();
  assert.equal(f.meta.sent.length, 0);
});

test('the channel migration is safe to run again on an existing database', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'mig-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  new Store(join(dir, 'db.sqlite')).close();
  const again = new Store(join(dir, 'db.sqlite'));
  assert.ok(again.all('PRAGMA table_info(sessions)').some(c => c.name === 'channel'));
  again.close();
});

test('direct flow: the private reply itself carries the link, no button, no follow check', async t => {
  const f = fixture(t, { flow_type: 'direct', keywords: ['META', 'ميتا'], delivery_message: 'هاو الـ guide 👇', links: [{ id: 'guide', title: 'Guide', url: 'https://example.com/guide?src=x', message: 'm' }] });
  let checked = false; f.meta.follows = async () => { checked = true; return false; };
  await f.engine.handle(f.comment({ text: 'ميتا 🔥' })); await f.drain();
  assert.equal(f.meta.sent.length, 1);
  assert.deepEqual(f.meta.sent[0].recipient, { comment_id: 'c-1' });
  const card = f.meta.sent[0].message.attachment.payload;
  assert.equal(card.template_type, 'button');
  assert.equal(card.text, 'هاو الـ guide 👇');
  assert.deepEqual(card.buttons, [{ type: 'web_url', title: 'Guide', url: 'https://example.com/guide?src=x' }]);
  assert.equal(f.meta.sent[0].message.quick_replies, undefined);
  assert.equal(checked, false);
  // A second comment from the same person does not send it again.
  await f.engine.handle(f.comment({ text: 'META' })); await f.drain();
  assert.equal(f.meta.sent.length, 1);
  assert.throws(() => validateCampaign({ ...quick, flow_type: 'direct', require_follow: true, media_ids: ['p'], keywords: ['x'] }), /cannot require a follow/);
});

test('standby copies (another app owns the thread) are read like normal messages', () => {
  const now = Date.now();
  const events = normalizeWebhook({ object: 'instagram', entry: [{ id: 'demo-account', time: now, standby: [{ sender: { id: 'viewer' }, recipient: { id: 'demo-account' }, timestamp: now, message: { mid: 'sb1', text: 'hi', quick_reply: { payload: 'flow:abc:menu' } } }] }] }, 'demo-account', now);
  assert.equal(events.length, 1);
  assert.equal(events[0].payload, 'flow:abc:menu');
});

const gateCampaign = {
  id: 'wifi', enabled: true, require_follow: true, flow_type: 'gate', media_ids: ['post-1'], keywords: ['wifi'], triggers: { comments: true, dm: true },
  gate: { follower_message: 'هاو الدليل 👇', ask_message: 'اعمل follow و اضغط', ask_button: '✅ عملت follow', thanks_message: 'يعيشك على الـ follow 🙌 هاو 👇', retry_message: 'مازال ما بانليش الـ follow 😅' },
  links: [{ id: 'guide', title: 'الـ guide 📘', url: 'https://example.com/guide-wifi?src=wifi' }],
};

test('gate: a follower gets the link in the first DM', async t => {
  const f = fixture(t, null); f.engine.saveCampaign(gateCampaign); f.meta.followers.add('viewer');
  await f.engine.handle(f.comment({ text: 'wifi' })); await f.drain();
  const card = f.meta.sent[0].message.attachment.payload;
  assert.equal(card.text, 'هاو الدليل 👇');
  assert.deepEqual(card.buttons.map(b => [b.type, b.url]), [['web_url', 'https://example.com/guide-wifi?src=wifi']]);
});

test('gate: a non-follower (or unknown) is asked, retried, then gets thanks + link once', async t => {
  const f = fixture(t, null); f.engine.saveCampaign(gateCampaign);
  f.meta.follows = async () => { throw new MetaError('no consent yet'); };
  await f.engine.handle(f.comment({ text: 'wifi' })); await f.drain();
  assert.equal(f.meta.sent[0].message.attachment.payload.text, 'اعمل follow و اضغط');
  const sid = f.sessions()[0].id;
  f.meta.follows = async () => false;
  await f.engine.handle(f.dm('✅ عملت follow', { payload: `flow:${sid}:check` })); await f.drain();
  assert.equal(f.meta.sent[1].message.attachment.payload.text, 'مازال ما بانليش الـ follow 😅');
  f.meta.follows = async () => true;
  await f.engine.handle(f.dm('✅ عملت follow', { payload: `flow:${sid}:check` })); await f.drain();
  await f.engine.handle(f.dm('✅ عملت follow', { payload: `flow:${sid}:check` })); await f.drain();
  assert.equal(f.meta.sent[2].message.attachment.payload.text, 'يعيشك على الـ follow 🙌 هاو 👇');
  assert.equal(f.meta.sent.length, 3, 'the link is not sent twice');
});

test('gate via DM keyword: follower gets the follower message, others the ask', async t => {
  const f = fixture(t, null); f.engine.saveCampaign(gateCampaign);
  f.meta.follows = async () => false;
  await f.engine.handle(f.dm('WIFI')); await f.drain();
  assert.equal(f.meta.sent[0].message.attachment.payload.text, 'اعمل follow و اضغط');
  assert.deepEqual(f.meta.sent[0].recipient, { id: 'viewer' });
});

const pitch = {
  id: 'sfx', enabled: true, require_follow: false, flow_type: 'choices', opening_mode: 'choices', media_ids: ['post-1'], keywords: [], any_comment: true,
  opening_message: 'الـ guide يوصلك… يهمّك؟', follow_message: 'f', menu_message: 'm',
  if_tagged: { tags: ['clicked_waitlist'], message: 'هاو الـ guide 👇', buttons: [{ title: 'الـ guide 📘', url: 'https://example.com/guide-sfx' }] },
  links: [
    { id: 'yes', title: 'إي نحب نقيّد', message: 'باهي يسر 🙌', delivery_title: 'شوف الـ course', url: 'https://example.com/course', on_click_tags: ['clicked_waitlist'] },
    { id: 'guide', title: 'الـ guide برك', message: 'هاو الـ guide 👇', delivery_title: 'الـ guide 📘', url: 'https://example.com/guide-sfx', add_tags: ['not_now'],
      extra_buttons: [{ title: 'Youtube video', url: 'https://example.com/yt' }],
      follow_up: { delay_seconds: 10800, text: 'ما تنساش 😉', url: 'https://example.com/course', title: 'شوف الـ course', required_tags: ['not_now'], skip_if_tags: ['clicked_waitlist'], on_click_tags: ['clicked_waitlist'] } },
  ],
};

test('pitch: guide-only path delivers guide (+ extra button) and reminds after 3 h', async t => {
  const f = fixture(t, null); f.engine.saveCampaign(pitch);
  await f.engine.handle(f.comment({ text: 'nice' })); await f.drain();
  assert.deepEqual(f.meta.sent[0].message.attachment.payload.buttons.map(b => b.title), ['إي نحب نقيّد', 'الـ guide برك']);
  const sid = f.sessions()[0].id;
  await f.engine.handle(f.dm('', { payload: `flow:${sid}:link:guide` })); await f.drain();
  assert.deepEqual(f.meta.sent[1].message.attachment.payload.buttons.map(b => b.title), ['الـ guide 📘', 'Youtube video']);
  f.advance(10800 * 1000); await f.drain();
  assert.equal(f.meta.sent[2].message.attachment.payload.text, 'ما تنساش 😉');
});

test('pitch: someone already tagged interested gets only the guide', async t => {
  const f = fixture(t, null); f.engine.saveCampaign(pitch);
  f.store.run('INSERT INTO contacts(id) VALUES (?)', 'viewer');
  f.store.run('INSERT INTO contact_tags VALUES (?,?)', 'viewer', 'clicked_waitlist');
  await f.engine.handle(f.comment({ text: 'nice' })); await f.drain();
  assert.equal(f.meta.sent[0].message.attachment.payload.text, 'هاو الـ guide 👇');
  assert.equal(f.meta.sent.length, 1);
});

test('a public reply goes under the comment after the private DM, and can be turned off', async t => {
  const f = fixture(t, { keywords: ['GUIDE'] });
  await f.engine.handle(f.comment()); await f.drain();
  assert.equal(f.meta.replies.length, 1);
  assert.equal(f.meta.replies[0].commentId, 'c-1');
  const g = fixture(t, { keywords: ['GUIDE'], public_replies: [] });
  await g.engine.handle(g.comment()); await g.drain();
  assert.equal(g.meta.replies.length, 0);
});

test('pitch: "yes" sends one card with the course and the guide buttons', async t => {
  const f = fixture(t, null);
  const both = structuredClone(pitch);
  both.links[0].extra_buttons = [{ title: 'الـ guide 📘', url: 'https://example.com/guide-sfx' }];
  f.engine.saveCampaign(both);
  await f.engine.handle(f.comment({ text: 'nice' })); await f.drain();
  const sid = f.sessions()[0].id;
  await f.engine.handle(f.dm('', { payload: `flow:${sid}:link:yes` })); await f.drain();
  assert.equal(f.meta.sent.length, 2);
  assert.deepEqual(f.meta.sent[1].message.attachment.payload.buttons.map(b => b.title), ['شوف الـ course', 'الـ guide 📘']);
});

test('switching a gate campaign to direct turns queued follow asks into the guide DM', async t => {
  const f = fixture(t, null);
  const gate = { ...quick, id: 'g', flow_type: 'gate', require_follow: true, enabled: true, media_ids: ['post-1'], keywords: ['GUIDE'],
    gate: { follower_message: 'Here', ask_message: 'Follow first', ask_button: 'Done', thanks_message: 'Thanks', retry_message: 'Retry' } };
  f.engine.saveCampaign(gate);
  f.meta.follows = async () => false;
  await f.engine.handle(f.comment());
  assert.ok(f.store.get("SELECT body FROM outbox WHERE id LIKE '%:opening'").body.includes('postback'));
  f.engine.saveCampaign({ ...gate, flow_type: 'direct', require_follow: false, follow_message: '', menu_message: '', delivery_message: 'Guide here' });
  assert.equal(f.engine.convertQueuedToDirect('g'), 1);
  await f.drain();
  const sent = f.meta.sent.at(-1).message.attachment.payload;
  assert.equal(sent.text, 'Guide here');
  assert.ok(sent.buttons.every(b => b.type === 'web_url'));
  assert.equal(f.engine.convertQueuedToDirect('g'), 0);
});

test('convert-text rewrites every other queued direct DM to plain text with the link', async t => {
  const f = fixture(t, null);
  const direct = { ...quick, id: 'd', flow_type: 'direct', require_follow: false, enabled: true, media_ids: ['post-1'], keywords: ['GUIDE'], delivery_message: 'Guide here' };
  f.engine.saveCampaign(direct);
  for (const n of [1, 2, 3, 4]) await f.engine.handle(f.comment({ senderId: `u-${n}` }));
  assert.equal(f.engine.convertQueuedToText('d', 2), 2);
  await f.drain();
  const texts = f.meta.sent.filter(m => m.message.text);
  assert.equal(texts.length, 2);
  assert.ok(texts.every(m => m.message.text.startsWith('Guide here\nhttp')));
  assert.equal(f.meta.sent.filter(m => m.message.attachment).length, 2);
});

test('convert-urls swaps tracked links for the campaign URLs on every other queued DM', async t => {
  const f = fixture(t, null);
  f.engine.saveCampaign({ ...quick, id: 'd', flow_type: 'direct', require_follow: false, enabled: true, media_ids: ['post-1'], keywords: ['GUIDE'], delivery_message: 'Guide here' });
  for (const n of [1, 2]) await f.engine.handle(f.comment({ senderId: `u-${n}` }));
  assert.equal(f.engine.convertQueuedToDirectUrls('d', 2), 1);
  await f.drain();
  const urls = f.meta.sent.map(m => m.message.attachment.payload.buttons[0].url);
  assert.ok(urls.includes(quick.links[0].url));
});
