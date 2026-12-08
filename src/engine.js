import { randomBytes, randomUUID } from 'node:crypto';
import { matches, validateCampaign } from './campaign.js';

export const DAY = 86400000;
// Meta rate limits (code 4 etc.): escalating pauses, then a slow drain (one send per DRAIN_GAP_MS per channel).
export const RATE_STEPS = [15, 30, 60].map(m => m * 60000);
export const RATE_STRIKE_RESET = 3 * 3600000;
export const DRAIN_MS = 3600000;
export const DRAIN_GAP_MS = 90000;
const buttonMessage = (text, buttons) => ({ attachment: { type: 'template', payload: { template_type: 'button', text, buttons } } });
const postback = (title, payload) => ({ type: 'postback', title, payload });

// "fb:<PSID>" is the stored Facebook contact id; Meta needs the bare PSID.
export const rawId = id => String(id).startsWith('fb:') ? String(id).slice(3) : String(id);
const LANES = [['ig', 'message'], ['fb', 'message'], ['ig', 'private_reply'], ['fb', 'private_reply'], ['ig', 'comment_reply'], ['fb', 'comment_reply']];
// Public reply under the comment ("check your DM"); varied so it does not look like spam. Campaigns can override or set [] to turn off.
export const DEFAULT_PUBLIC_REPLIES = ['بعثتلك في الـ DM 📩', 'شوف الـ DM متاعك 📩', 'تبعثتلك في الـ message 🙌', 'هاو في الـ DM 👀', 'تفقّد الـ messages متاعك 📩'];

export class Engine {
  constructor(store, meta, { now = Date.now, linkUrl = (_s, link) => link.url } = {}) { this.store = store; this.meta = meta; this.now = now; this.linkUrl = linkUrl; }
  saveCampaign(input) {
    const c = validateCampaign(input);
    const prior = this.store.get('SELECT config FROM campaigns WHERE id=?', c.id);
    c.saved_at = (prior && JSON.parse(prior.config).saved_at) || new Date(this.now()).toISOString();
    this.store.run('INSERT INTO campaigns VALUES (?,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config', c.id, JSON.stringify(c));
    return c;
  }
  queue(session, suffix, body, { privateReply = false, commentReply = false, delay = 0, dependsOn = null } = {}) {
    const id = `${session.id}:${suffix}`;
    const c = this.store.get('SELECT * FROM contacts WHERE id=?', session.sender_id);
    const expires = privateReply || commentReply ? session.created_at + 7 * DAY : (c?.inbound_at ?? 0) + DAY;
    this.store.run(`INSERT OR IGNORE INTO outbox
      (id,session_id,kind,body,due_at,expires_at,depends_on) VALUES (?,?,?,?,?,?,?)`,
    id, session.id, commentReply ? 'comment_reply' : privateReply ? 'private_reply' : 'message', JSON.stringify(body), this.now() + delay, expires, dependsOn);
    if (suffix === 'opening' && session.publicReply) this.queue(session, 'public', session.publicReply, { commentReply: true, dependsOn: id });
    return id;
  }
  async handle(event) {
    if (event.type === 'comment') return this.comment(event);
    if (event.type === 'interaction') return this.interact(event);
  }
  campaigns() { return this.store.all('SELECT config FROM campaigns ORDER BY id').map(row => JSON.parse(row.config)); }
  // A session counts as live unless stopped or its opening never reached the person
  // (cancelled/failed), so a person whose first DM failed can comment again and get one.
  liveSession(senderId, campaignId) {
    return this.store.get(`SELECT s.id FROM sessions s WHERE s.sender_id=? AND json_extract(s.campaign,'$.id')=? AND s.state!='stopped'
      AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.id=s.id||':opening' AND o.status IN ('cancelled','failed'))`, senderId, campaignId);
  }
  newSession(event, campaign, commentId) {
    const session = { id: randomBytes(8).toString('hex'), sender_id: event.senderId, comment_id: commentId, created_at: event.at, campaign: JSON.stringify(campaign), channel: event.channel || 'ig', state: 'waiting_start' };
    this.store.run('INSERT INTO sessions(id,sender_id,comment_id,campaign,created_at,channel) VALUES (?,?,?,?,?,?)', session.id, session.sender_id, session.comment_id, session.campaign, session.created_at, session.channel);
    return session;
  }
  // Link buttons for a card. Tracked URLs carry the tags a click should add (e.g. clicked the course link).
  urlButtons(session, links) { return links.map((l, i) => ({ type: 'web_url', title: l.delivery_title || l.title, url: this.linkUrl(session, { id: l.id || `b${i}`, url: l.url, on_click_tags: l.on_click_tags }) })); }
  hasTag(contactId, tags) { return (tags || []).some(tag => this.store.get('SELECT tag FROM contact_tags WHERE contact_id=? AND tag=?', contactId, tag)); }
  async comment(event) {
    const s = this.store;
    if (this.now() - event.at >= 7 * DAY) return;
    if (s.get('SELECT id FROM sessions WHERE comment_id=?', event.commentId)) return;
    // Follow gate: ask Meta before the first DM. If Meta will not say (no conversation yet), treat as "ask to follow".
    const pick = this.campaigns().find(c => matches(c, event));
    let follows = null;
    if (pick?.flow_type === 'gate') {
      if ((event.channel || 'ig') === 'fb') follows = true;
      else try { follows = await this.meta.follows(rawId(event.senderId)); } catch { follows = null; }
    }
    s.transaction(() => {
      if (s.get('SELECT id FROM sessions WHERE comment_id=?', event.commentId)) return;
      s.run('INSERT OR IGNORE INTO contacts(id) VALUES (?)', event.senderId);
      if (s.get('SELECT opted_out FROM contacts WHERE id=?', event.senderId).opted_out) return;
      const campaign = this.campaigns().find(c => matches(c, event));
      if (!campaign) return;
      // One live enrollment per person and campaign prevents repeated keyword comments from spamming DMs.
      if (this.liveSession(event.senderId, campaign.id)) return;
      // Earlier sessions whose opening never arrived are closed, so plain-text replies stay unambiguous.
      s.run(`UPDATE sessions SET state='stopped' WHERE sender_id=? AND json_extract(campaign,'$.id')=? AND state!='stopped'`, event.senderId, campaign.id);
      const session = this.newSession(event, campaign, event.commentId);
      const to = { comment_id: event.commentId };
      const replies = campaign.public_replies ?? DEFAULT_PUBLIC_REPLIES;
      // Queued right after the first DM (see queue), and sent only once that DM went out.
      if (replies.length) session.publicReply = { comment_id: event.commentId, message: replies[Math.floor(Math.random() * replies.length)] };
      if (campaign.if_tagged && this.hasTag(event.senderId, campaign.if_tagged.tags)) {
        this.queue(session, 'opening', { recipient: to, message: buttonMessage(campaign.if_tagged.message, this.urlButtons(session, campaign.if_tagged.buttons)) }, { privateReply: true });
        s.run("UPDATE sessions SET state='active' WHERE id=?", session.id);
        return;
      }
      if (campaign.flow_type === 'gate') {
        const g = campaign.gate;
        const yes = follows === true && campaign.id === pick?.id;
        this.queue(session, 'opening', { recipient: to, message: yes ? buttonMessage(g.follower_message, this.urlButtons(session, campaign.links)) : buttonMessage(g.ask_message, [postback(g.ask_button, `flow:${session.id}:check`)]) }, { privateReply: true });
        s.run('UPDATE sessions SET state=? WHERE id=?', yes ? 'active' : 'awaiting_follow', session.id);
        return;
      }
      if (campaign.flow_type === 'direct') {
        // Button card: text + up to 3 link buttons, sent as the private reply itself.
        const body = campaign.delivery_message || campaign.opening_message.replaceAll('{start_code}', '').trim();
        this.queue(session, 'opening', { recipient: { comment_id: event.commentId }, message: buttonMessage(body, campaign.links.map(l => ({ type: 'web_url', title: l.title, url: this.linkUrl(session, l) }))) }, { privateReply: true });
        this.store.run("UPDATE sessions SET state='active' WHERE id=?", session.id);
        return;
      }
      const code = `START ${session.id}`;
      const opening = campaign.opening_message.replaceAll('{start_code}', code);
      // Real buttons inside the card, not quick-reply chips under the message.
      const message = campaign.opening_mode === 'choices'
        ? buttonMessage(opening, campaign.links.map(l => postback(l.title, `flow:${session.id}:link:${l.id}`)))
        : campaign.opening_button ? buttonMessage(opening, [postback(campaign.opening_button, `flow:${session.id}:menu`)]) : { text: opening };
      this.queue(session, 'opening', { recipient: { comment_id: event.commentId }, message }, { privateReply: true });
    });
  }
  findSession(event) {
    const payload = event.payload?.split(':');
    if (payload && payload[0] === 'flow' && payload.length >= 3) {
      return this.store.get('SELECT * FROM sessions WHERE id=? AND sender_id=?', payload[1], event.senderId);
    }
    const match = event.text.trim().match(/^START\s+([a-f0-9]{16})$/i);
    if (match) return this.store.get('SELECT * FROM sessions WHERE id=? AND sender_id=?', match[1].toLowerCase(), event.senderId);
    const active = this.store.all("SELECT * FROM sessions WHERE sender_id=? AND state!='stopped' ORDER BY created_at DESC", event.senderId);
    // Ambiguous free-text replies never accidentally activate a different campaign.
    return active.length === 1 ? active[0] : undefined;
  }
  // DM / story-reply keyword: newest matching campaign wins (the same keyword is often reused per reel).
  dmCampaign(event) {
    const hits = this.campaigns().filter(c => matches(c, event));
    return hits.sort((a, b) => String(b.saved_at || '').localeCompare(String(a.saved_at || '')))[0];
  }
  startFromDm(event, campaign) {
    const s = this.store;
    // A retried event (e.g. the follow check failed) continues its own session instead of being dropped.
    const own = s.get("SELECT * FROM sessions WHERE comment_id=? AND state!='stopped'", `dm:${event.id}`);
    if (own) return own;
    const recent = s.get(`SELECT id FROM sessions WHERE sender_id=? AND json_extract(campaign,'$.id')=? AND created_at>?`, event.senderId, campaign.id, event.at - 120000);
    if (recent) return null; // double-sent keyword: answer once
    return s.transaction(() => {
      // Typing the keyword again restarts the flow (people do this when they lost the link).
      s.run(`UPDATE outbox SET status='cancelled',error='Restarted by a new keyword DM' WHERE status='pending'
        AND session_id IN (SELECT id FROM sessions WHERE sender_id=? AND json_extract(campaign,'$.id')=? AND state!='stopped')`, event.senderId, campaign.id);
      s.run(`UPDATE sessions SET state='stopped' WHERE sender_id=? AND json_extract(campaign,'$.id')=? AND state!='stopped'`, event.senderId, campaign.id);
      const session = this.newSession(event, campaign, `dm:${event.id}`);
      // The person opened the conversation, so there is no opening message to send.
      s.run(`INSERT INTO outbox (id,session_id,kind,body,status,due_at,expires_at,message_id) VALUES (?,?,?,?,?,?,?,?)`,
        `${session.id}:opening`, session.id, 'message', '{}', 'sent', this.now(), this.now(), `trigger:${event.source || 'dm'}`);
      return session;
    });
  }
  async interact(event) {
    const s = this.store;
    const text = event.text.trim().toUpperCase();
    s.run('INSERT OR IGNORE INTO contacts(id) VALUES (?)', event.senderId);
    s.run('UPDATE contacts SET inbound_at=MAX(COALESCE(inbound_at,0),?) WHERE id=?', event.at, event.senderId);
    if (['STOP', 'UNSUBSCRIBE', 'CANCEL'].includes(text)) {
      s.transaction(() => {
        s.run('UPDATE contacts SET opted_out=1 WHERE id=?', event.senderId);
        s.run("UPDATE outbox SET status='cancelled',error='Contact opted out' WHERE status='pending' AND session_id IN (SELECT id FROM sessions WHERE sender_id=?)", event.senderId);
        s.run("UPDATE sessions SET state='stopped' WHERE sender_id=?", event.senderId);
      });
      return;
    }
    if (s.get('SELECT opted_out FROM contacts WHERE id=?', event.senderId).opted_out) return;
    if (this.now() - event.at >= DAY) return;
    if (!event.payload && !/^START(?:\s+[A-F0-9]{16})?$/.test(text) && text !== 'DONE' && text !== 'MENU') {
      const campaign = this.dmCampaign(event);
      if (campaign) {
        const session = this.startFromDm(event, campaign);
        if (session) await this.advance(session, campaign, event, { action: null, link: null });
        return;
      }
    }
    const session = this.findSession(event);
    if (!session || session.state === 'stopped') return;
    const campaign = JSON.parse(session.campaign);
    // Disabling a campaign stops existing sessions as well as new enrollments.
    const current = s.get('SELECT config FROM campaigns WHERE id=?', campaign.id);
    if (!current || !JSON.parse(current.config).enabled) return;
    const parts = event.payload?.split(':') || [];
    const action = parts[0] === 'flow' && parts[1] === session.id ? parts[2] : null;
    const opening = s.get('SELECT status FROM outbox WHERE id=?', `${session.id}:opening`);
    const namesSession = Boolean(action) || text === `START ${session.id.toUpperCase()}`;
    // A tap on the opening's button proves an "uncertain" (timed-out) opening was delivered.
    if (opening?.status === 'uncertain' && namesSession) s.run("UPDATE outbox SET status='sent',error=NULL,message_id=COALESCE(message_id,'confirmed-by-reply') WHERE id=?", `${session.id}:opening`);
    else if (opening?.status !== 'sent') return;
    const linkId = action === 'link' || action === 'check' ? parts[3] : null;
    const link = linkId ? campaign.links.find(l => l.id === linkId) : null;
    if (action && !['check', 'link', 'menu'].includes(action)) return;
    if (action === 'link' && !link) return;
    const start = /^START(?:\s+[A-F0-9]{16})?$/.test(text);
    if (!action && !start && text !== 'DONE' && text !== 'MENU') return;
    await this.advance(session, campaign, event, { action, link });
  }
  async advance(session, campaign, event, { link }) {
    const s = this.store;
    const to = { id: rawId(event.senderId) };
    // Profile consent comes from this actual inbound messaging event, never the public comment.
    // Facebook has no follower check, so the gate applies to Instagram only.
    const follows = !campaign.require_follow || (session.channel || 'ig') === 'fb' || await this.meta.follows(rawId(event.senderId));
    if (campaign.flow_type === 'gate') return this.advanceGate(session, campaign, event, follows, to);
    s.transaction(() => {
      if (!follows) {
        // One follow prompt waiting at a time; repeated taps do not queue more.
        if (s.get("SELECT id FROM outbox WHERE session_id=? AND id LIKE ? AND status='pending'", session.id, `${session.id}:follow:%`)) return;
        this.queue(session, `follow:${event.id}`, {
          recipient: to,
          message: buttonMessage(campaign.follow_message, [postback("I'm following", `flow:${session.id}:check${link ? `:${link.id}` : ''}`)]),
        });
        s.run("UPDATE sessions SET state='awaiting_follow' WHERE id=?", session.id);
      } else if (link) {
        for (const tag of link.add_tags || []) s.run('INSERT OR IGNORE INTO contact_tags VALUES (?,?)', event.senderId, tag);
        // Payload is scoped to sender + session + configured link. A fabricated payload cannot supply arbitrary URLs.
        const delivery = this.queue(session, `link:${link.id}`, {
          recipient: to,
          message: buttonMessage(link.message, [{ type: 'web_url', title: link.delivery_title || 'Open link', url: this.linkUrl(session, link) }, ...this.urlButtons(session, (link.extra_buttons || []).map((b, i) => ({ ...b, id: `${link.id}-x${i}` })))]),
        });
        let parent = delivery;
        if (link.after) parent = this.queue(session, `after:${link.id}`, { recipient: to, message: buttonMessage(link.after.message, [{ type: 'web_url', title: link.after.title, url: this.linkUrl(session, { ...link.after, id: `after-${link.id}` }) }]) }, { dependsOn: delivery });
        if (link.follow_up) this.queue(session, `followup:${link.id}`, {
          recipient: to, message: link.follow_up.url ? buttonMessage(link.follow_up.text, [{ type: 'web_url', title: link.follow_up.title || 'Open link', url: this.linkUrl(session, { id: link.id, url: link.follow_up.url, on_click_tags: link.follow_up.on_click_tags ?? link.on_click_tags }) }]) : { text: link.follow_up.text },
        }, { delay: link.follow_up.delay_seconds * 1000, dependsOn: parent });
        s.run("UPDATE sessions SET state='active' WHERE id=?", session.id);
      } else if (campaign.flow_type === 'quick' || campaign.flow_type === 'direct') {
        this.queue(session, 'quick-delivery', { recipient: to, message: buttonMessage(campaign.delivery_message || campaign.menu_message, campaign.links.map(l => ({ type: 'web_url', title: l.title, url: this.linkUrl(session, l) }))) });
        s.run("UPDATE sessions SET state='active' WHERE id=?", session.id);
      } else {
        this.queue(session, `menu:${event.id}`, {
          recipient: to,
          message: buttonMessage(campaign.menu_message, campaign.links.map(l => postback(l.title, `flow:${session.id}:link:${l.id}`))),
        });
        s.run("UPDATE sessions SET state='menu' WHERE id=?", session.id);
      }
    });
  }
  advanceGate(session, campaign, event, follows, to) {
    const s = this.store, g = campaign.gate;
    const firstFromDm = String(session.comment_id).startsWith('dm:') && !s.get("SELECT id FROM outbox WHERE session_id=? AND id!=?", session.id, `${session.id}:opening`);
    s.transaction(() => {
      if (follows) {
        // The link goes out once per session; extra taps do not resend it.
        this.queue(session, 'gate-link', { recipient: to, message: buttonMessage(firstFromDm ? g.follower_message : g.thanks_message, this.urlButtons(session, campaign.links)) });
        s.run("UPDATE sessions SET state='active' WHERE id=?", session.id);
        return;
      }
      if (s.get("SELECT id FROM outbox WHERE session_id=? AND id LIKE ? AND status='pending'", session.id, `${session.id}:gate-ask:%`)) return;
      this.queue(session, `gate-ask:${event.id}`, { recipient: to, message: buttonMessage(firstFromDm ? g.ask_message : g.retry_message, [postback(g.ask_button, `flow:${session.id}:check`)]) });
      s.run("UPDATE sessions SET state='awaiting_follow' WHERE id=?", session.id);
    });
  }
  // Taps and DMs go before comments: a person waiting in the chat is served first.
  async processInbox() {
    const s = this.store;
    const row = s.transaction(() => {
      const next = s.get(`SELECT * FROM inbox WHERE status='pending' AND due_at<=?
        ORDER BY (json_extract(event,'$.type')='comment'), created_at, rowid LIMIT 1`, this.now());
      if (next) s.run("UPDATE inbox SET status='processing',attempts=attempts+1 WHERE id=?", next.id);
      return next;
    });
    if (!row) return false;
    try {
      await this.handle(JSON.parse(row.event));
      s.run("UPDATE inbox SET status='done',error=NULL WHERE id=?", row.id);
    } catch (error) {
      const retry = error.retryable && row.attempts < 5;
      s.run('UPDATE inbox SET status=?,error=?,due_at=? WHERE id=?', retry ? 'pending' : 'failed', error.message, this.now() + 30000 * 2 ** row.attempts, row.id);
    }
    return true;
  }
  // A campaign switched to direct: queued DMs that still ask to follow (postback button) become the guide DM.
  convertQueuedToDirect(campaignId) {
    const c = JSON.parse(this.store.get('SELECT config FROM campaigns WHERE id=?', campaignId)?.config || 'null');
    if (!c || c.flow_type !== 'direct') throw Object.assign(new Error('Campaign must exist and be direct'), { status: 400 });
    let converted = 0;
    for (const row of this.store.all(`SELECT o.id,o.body,o.session_id FROM outbox o JOIN sessions s ON s.id=o.session_id
      WHERE o.status='pending' AND o.kind IN ('private_reply','message') AND json_extract(s.campaign,'$.id')=?`, campaignId)) {
      const body = JSON.parse(row.body);
      // Postback menus (old gate/choices) and plain-text test rows become the link card.
      if (body.message?.attachment && !(body.message.attachment.payload?.buttons || []).some(b => b.type === 'postback')) continue;
      const session = this.store.get('SELECT * FROM sessions WHERE id=?', row.session_id);
      body.message = buttonMessage(c.delivery_message, this.urlButtons(session, c.links));
      this.store.run('UPDATE outbox SET body=? WHERE id=?', JSON.stringify(body), row.id);
      converted++;
    }
    return converted;
  }
  // A/B test: rewrite every `every`-th pending DM of a direct campaign to plain text (message + link, no button).
  convertQueuedToText(campaignId, every = 2) {
    const c = JSON.parse(this.store.get('SELECT config FROM campaigns WHERE id=?', campaignId)?.config || 'null');
    if (!c || c.flow_type !== 'direct') throw Object.assign(new Error('Campaign must exist and be direct'), { status: 400 });
    let converted = 0, i = 0;
    for (const row of this.store.all(`SELECT o.id,o.body,o.session_id FROM outbox o JOIN sessions s ON s.id=o.session_id
      WHERE o.status='pending' AND o.kind IN ('private_reply','message') AND json_extract(s.campaign,'$.id')=? ORDER BY o.due_at, o.rowid`, campaignId)) {
      if (i++ % every) continue;
      const body = JSON.parse(row.body);
      if (!body.message?.attachment) continue;
      const session = this.store.get('SELECT * FROM sessions WHERE id=?', row.session_id);
      const urls = this.urlButtons(session, c.links).map(b => b.url).join('\n');
      body.message = { text: `${c.delivery_message}\n${urls}` };
      this.store.run('UPDATE outbox SET body=? WHERE id=?', JSON.stringify(body), row.id);
      converted++;
    }
    return converted;
  }
  // A/B test: every `every`-th pending DM of a direct campaign gets the campaign's own URLs instead of tracked /r/ links.
  convertQueuedToDirectUrls(campaignId, every = 2) {
    const c = JSON.parse(this.store.get('SELECT config FROM campaigns WHERE id=?', campaignId)?.config || 'null');
    if (!c || c.flow_type !== 'direct') throw Object.assign(new Error('Campaign must exist and be direct'), { status: 400 });
    let converted = 0, i = 0;
    for (const row of this.store.all(`SELECT o.id,o.body FROM outbox o JOIN sessions s ON s.id=o.session_id
      WHERE o.status='pending' AND o.kind IN ('private_reply','message') AND json_extract(s.campaign,'$.id')=? ORDER BY o.due_at, o.rowid`, campaignId)) {
      if (i++ % every) continue;
      const body = JSON.parse(row.body);
      const buttons = body.message?.attachment?.payload?.buttons;
      if (!buttons || buttons.some(b => b.type !== 'web_url')) continue;
      body.message.attachment.payload.buttons = buttons.map((b, n) => ({ ...b, url: c.links[n]?.url || b.url }));
      this.store.run('UPDATE outbox SET body=? WHERE id=?', JSON.stringify(body), row.id);
      converted++;
    }
    return converted;
  }
  setting(key) { return this.store.get('SELECT value FROM settings WHERE key=?', key)?.value; }
  putSetting(key, value) { this.store.run('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, String(value)); }
  // One more rate-limit strike: strikes within RATE_STRIKE_RESET escalate the pause; after it, sending drains slowly.
  ratePause(channel, retryAfterMs = 0, { pauseMs, strikes: forced } = {}) {
    const now = this.now();
    const recent = now - Number(this.setting(`rate_strike_at:${channel}`) || 0) < RATE_STRIKE_RESET;
    const strikes = forced ?? (recent ? Number(this.setting(`rate_strikes:${channel}`) || 0) : 0) + 1;
    const until = now + (pauseMs ?? Math.max(RATE_STEPS[Math.min(strikes, RATE_STEPS.length) - 1], retryAfterMs));
    this.putSetting(`rate_strikes:${channel}`, strikes);
    this.putSetting(`rate_strike_at:${channel}`, now);
    this.putSetting(`send_paused:${channel}`, until);
    this.putSetting(`drain_until:${channel}`, until + DRAIN_MS);
    return until;
  }
  drainUntil(channel) { return Number(this.setting(`drain_until:${channel}`) || 0); }
  draining(channel) { const now = this.now(); return this.pausedUntil(channel) <= now && now < this.drainUntil(channel); }
  pausedUntil(channel) { return Number(this.store.get('SELECT value FROM settings WHERE key=?', `send_paused:${channel}`)?.value || 0); }
  // Returns false (nothing due), 'skipped' (cancelled a message), 'sent', 'failed', or 'paused'.
  // lane = [channel, kind] restricts the pick so private replies and messages are paced separately.
  async dispatchOne(lane = null) {
    const s = this.store;
    const [channel, kind] = lane || [];
    if (channel && this.pausedUntil(channel) > this.now()) return 'paused';
    const row = s.transaction(() => {
      const expired = s.run("UPDATE outbox SET status='cancelled',error='Messaging window expired' WHERE status='pending' AND expires_at<=?", this.now());
      const blocked = s.run(`UPDATE outbox SET status='cancelled',error='Parent message cancelled'
        WHERE status='pending' AND depends_on IN (SELECT id FROM outbox WHERE status='cancelled')`);
      const next = s.get(`SELECT o.*,s.sender_id,s.comment_id,s.campaign,s.state,s.channel,c.opted_out,c.inbound_at
        FROM outbox o JOIN sessions s ON s.id=o.session_id JOIN contacts c ON c.id=s.sender_id
        WHERE o.status='pending' AND o.due_at<=? AND (? IS NULL OR (s.channel=? AND o.kind=?))
          AND (o.depends_on IS NULL OR EXISTS(SELECT 1 FROM outbox parent WHERE parent.id=o.depends_on AND parent.status='sent'))
        ORDER BY o.due_at,o.rowid LIMIT 1`, this.now(), channel ?? null, channel ?? null, kind ?? null);
      if (!next) return Number(expired.changes) + Number(blocked.changes) > 0 ? { skipped: true } : undefined;
      if (!channel && this.pausedUntil(next.channel || 'ig') > this.now()) return { paused: true };
      const campaignId = JSON.parse(next.campaign).id;
      const current = s.get('SELECT config FROM campaigns WHERE id=?', campaignId);
      const enabled = current && JSON.parse(current.config).enabled;
      const original = JSON.parse(next.campaign);
      const route = original.links.find(l => next.id === `${next.session_id}:followup:${l.id}`);
      const required = route?.follow_up?.required_tags || [];
      const excluded = route?.follow_up?.skip_if_tags || [];
      const has = tag => Boolean(s.get('SELECT tag FROM contact_tags WHERE contact_id=? AND tag=?', next.sender_id, tag));
      if (required.some(tag => !has(tag)) || excluded.some(has)) {
        s.run("UPDATE outbox SET status='cancelled',error='Follow-up condition no longer matches' WHERE id=?", next.id);
        return { skipped: true };
      }
      const windowExpired = this.now() >= next.expires_at || (next.kind === 'message' && (!next.inbound_at || this.now() >= next.inbound_at + DAY));
      if (windowExpired || next.opted_out || !enabled || next.state === 'stopped') {
        s.run("UPDATE outbox SET status='cancelled',error=? WHERE id=?", windowExpired ? 'Messaging window expired' : 'Campaign or contact stopped', next.id);
        return { skipped: true };
      }
      s.run("UPDATE outbox SET status='sending',attempts=attempts+1 WHERE id=?", next.id);
      return next;
    });
    if (!row) return false;
    if (row.skipped) return 'skipped';
    if (row.paused) return false; // unlaned callers loop until false; the pause ends on its own
    try {
      const body = JSON.parse(row.body);
      const response = row.kind === 'comment_reply' ? await this.meta.replyToComment(body.comment_id, body.message, row.channel || 'ig') : await this.meta.send(body, row.channel || 'ig');
      s.run("UPDATE outbox SET status='sent',message_id=?,error=NULL WHERE id=?", response.message_id, row.id);
      if (row.kind !== 'comment_reply') this.putSetting(`block_streak:${row.channel || 'ig'}`, 0);
      return 'sent';
    } catch (error) {
      if (error.rateLimited && !error.uncertain) {
        // Meta throttled the whole account: pause this channel and keep the message, without using up its attempts.
        // Repeated limits back off 15 -> 30 -> 60 min (probing every minute only extends Instagram's block).
        const until = this.ratePause(row.channel || 'ig', error.retryAfterMs || 0);
        s.run("UPDATE outbox SET status='pending',attempts=MAX(attempts-1,0),error=?,due_at=? WHERE id=?", error.message, until, row.id);
        return 'paused';
      }
      if (error.blocked && !error.uncertain) {
        // Instagram's anti-spam block (100/2534001). One alone can be a single unreachable thread: retry it later.
        // Three in a row = the account is blocked: pause the channel (15 -> 30 -> 60 min) and keep every message.
        const ch = row.channel || 'ig';
        const streak = Number(this.setting(`block_streak:${ch}`) || 0) + 1;
        if (streak >= 3) {
          this.putSetting(`block_streak:${ch}`, 2); // after the pause, one more block pauses again at once
          const until = this.ratePause(ch);
          s.run("UPDATE outbox SET status='pending',attempts=MAX(attempts-1,0),error=?,due_at=? WHERE id=?", error.message, until, row.id);
          return 'paused';
        }
        this.putSetting(`block_streak:${ch}`, streak);
        s.run('UPDATE outbox SET status=?,error=?,due_at=? WHERE id=?', row.attempts < 6 ? 'pending' : 'failed', error.message, this.now() + 10 * 60000, row.id);
        return 'failed';
      }
      const retry = error.retryable && row.attempts < 5;
      const status = error.uncertain ? 'uncertain' : retry ? 'pending' : 'failed';
      const backoff = Math.max(30000 * 2 ** row.attempts, error.retryAfterMs || 0);
      s.run('UPDATE outbox SET status=?,error=?,due_at=? WHERE id=?', status, error.message, this.now() + backoff, row.id);
      return 'failed';
    }
  }
}
export { LANES };

// One worker owns this database. A crash while sending is treated as uncertain, never auto-replayed.
export class WorkerLease {
  constructor(store, now = Date.now) { this.store = store; this.now = now; this.owner = randomUUID(); }
  acquire() {
    return this.store.transaction(() => {
      const row = this.store.get("SELECT value FROM settings WHERE key='worker'");
      const prior = row ? JSON.parse(row.value) : null;
      if (prior && prior.owner !== this.owner && prior.until > this.now()) throw new Error('Another worker owns this database');
      if (!prior || prior.owner !== this.owner) {
        this.store.run("UPDATE inbox SET status='pending' WHERE status='processing'");
        this.store.run("UPDATE outbox SET status='uncertain',error='Worker stopped during send; inspect delivery before resolving' WHERE status='sending'");
      }
      this.store.run("INSERT INTO settings VALUES ('worker',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify({ owner: this.owner, until: this.now() + 60000 }));
    });
  }
  release() {
    const row = this.store.get("SELECT value FROM settings WHERE key='worker'");
    if (row && JSON.parse(row.value).owner === this.owner) this.store.run("DELETE FROM settings WHERE key='worker'");
  }
}
