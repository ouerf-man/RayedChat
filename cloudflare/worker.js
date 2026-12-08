import { DurableObject } from 'cloudflare:workers';
import { timingSafeEqual, randomBytes, createHash } from 'node:crypto';
import { Engine, LANES, DRAIN_GAP_MS, RATE_STEPS } from '../src/engine.js';
import { emptyPace, observe, recordSend, nextSendAt, PACE } from '../src/pacer.js';
import { MetaClient, MetaError, MockMeta } from '../src/meta.js';
import { enqueueEvents, normalizeWebhook, validSignature } from '../src/webhook.js';
import { SCHEMA } from '../src/schema.js';
import { CloudStore } from './store.js';
import { cloudSettings } from './settings.js';
import { hasSession, sessionCookie } from './auth.js';
import { awaitingNextPost, bindNextVideos } from './media-target.js';
import DASHBOARD from '../web/dashboard.html';

const reply = (status, value) => new Response(typeof value === 'string' ? value : JSON.stringify(value), {
  status, headers: { 'content-type': typeof value === 'string' ? 'text/plain; charset=utf-8' : 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
});
function equal(a, b) {
  if (!a || !b) return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
async function boundedBody(request) {
  if (Number(request.headers.get('content-length')) > 1048576) throw Object.assign(new Error('Payload too large'), { status: 413 });
  const reader = request.body?.getReader();
  const parts = []; let size = 0;
  if (reader) for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 1048576) { await reader.cancel(); throw Object.assign(new Error('Payload too large'), { status: 413 }); }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      const settings = cloudSettings(env);
      if (url.pathname === '/' && request.method === 'GET') {
        const nonce = randomBytes(16).toString('hex');
        return new Response(DASHBOARD.replaceAll('__NONCE__', nonce), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`, 'referrer-policy': 'no-referrer' } });
      }
      if (url.pathname === '/health' && request.method === 'GET') return reply(200, { ok: true, runtime: 'cloudflare', sendingEnabled: settings.sendingEnabled });
      if (url.pathname === '/auth/session' && request.method === 'GET') return reply(hasSession(request, env.CLOUD_ADMIN_TOKEN) ? 200 : 401, { authenticated: hasSession(request, env.CLOUD_ADMIN_TOKEN) });
      if (url.pathname === '/auth/logout' && request.method === 'POST') {
        if (request.headers.get('origin') !== url.origin) return reply(403, 'Invalid origin');
        return new Response('{}', { headers: { 'set-cookie': 'rc_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0', 'content-type': 'application/json' } });
      }
      // Meta sign-in (Facebook Login for Business): start needs the dashboard session; the callback is checked by its one-time state.
      if (url.pathname === '/auth/meta/start' && request.method === 'GET' && !hasSession(request, env.CLOUD_ADMIN_TOKEN)) return reply(401, 'Open the dashboard first, then use Connect with Meta');
      if (url.pathname !== '/webhooks/instagram' && !url.pathname.startsWith('/admin/') && url.pathname !== '/auth/ticket' && url.pathname !== '/auth/meta/start' && url.pathname !== '/auth/meta/callback' && !/^\/r\/[a-f0-9]{48}$/.test(url.pathname)) return reply(404, 'Not found');
      if (url.pathname.startsWith('/admin/')) {
        const bearer = equal(request.headers.get('authorization'), `Bearer ${env.CLOUD_ADMIN_TOKEN}`);
        if (!bearer && !hasSession(request, env.CLOUD_ADMIN_TOKEN)) return reply(401, 'Unauthorized');
        if (!bearer && request.method !== 'GET' && request.headers.get('origin') !== url.origin) return reply(403, 'Invalid origin');
      } else if (url.pathname === '/webhooks/instagram') {
        if (request.method === 'GET') {
          if (url.searchParams.get('hub.mode') !== 'subscribe' || !equal(url.searchParams.get('hub.verify_token'), settings.verifyToken)) return reply(403, 'Verification failed');
          return reply(200, url.searchParams.get('hub.challenge') || '');
        }
        if (request.method !== 'POST') return reply(405, 'Method not allowed');
        const raw = await boundedBody(request);
        if (!validSignature(raw, request.headers.get('x-hub-signature-256'), settings.appSecret)) return reply(401, 'Invalid signature');
        try { JSON.parse(raw.toString('utf8')); } catch { return reply(400, 'Invalid JSON'); }
        request = new Request(request.url, { method: 'POST', headers: request.headers, body: raw });
      }
      const objectId = env.ACCOUNT.idFromName(`${settings.mode}:${settings.loginSetup}:${settings.accountId}`);
      return await env.ACCOUNT.get(objectId).fetch(request);
    } catch (error) {
      return reply(error.status || 503, error.status === 413 ? 'Payload too large' : 'Service unavailable');
    }
  },
};

export class InstagramAccount extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.settings = cloudSettings(env);
    this.store = new CloudStore(ctx.storage, SCHEMA, this.settings.mode, this.settings.accountId);
    // A token from the Meta sign-in (/auth/meta/start) replaces the deploy-time secret.
    const signedIn = this.store.get("SELECT value FROM settings WHERE key='meta_access_token'")?.value;
    if (signedIn) this.settings.accessToken = signedIn;
    this.meta = this.settings.mode === 'live' ? new MetaClient(this.settings) : new MockMeta();
    if (this.settings.mode === 'mock') {
      for (const id of (env.MOCK_FOLLOWERS || '').split(',')) this.meta.followers.add(id);
      this.meta.videos = JSON.parse(env.MOCK_VIDEOS || '[]');
      this.meta.facebook = Boolean(this.settings.pageId);
    }
    // Extra Meta apps 2..9 (each its own hourly budget): they send IG DMs only; webhooks stay on the first app.
    this.extraApps = new Map();
    if (this.settings.mode === 'live') for (const row of this.store.all("SELECT key,value FROM settings WHERE key LIKE 'meta_access_token:%'")) {
      const n = Number(row.key.split(':')[1]);
      if (n >= 2 && n <= 9) this.extraApps.set(n, new MetaClient({ ...this.settings, accessToken: row.value }));
    }
    this.savedUsageAt = {};
    // Page route: IG DMs sent with a Page token (own, much larger Messenger business-use-case budget).
    const pageRoute = JSON.parse(this.store.get("SELECT value FROM settings WHERE key='page_route'")?.value || 'null');
    this.pageMeta = this.settings.mode === 'live' && pageRoute ? new MetaClient({ ...this.settings, igViaPage: pageRoute }) : null;
    this.engine = new Engine(this.store, this.meta, { linkUrl: (session, link) => this.trackedUrl(session, link) });
    this.tail = Promise.resolve();
    this.recoverInterrupted();
  }
  metaApp(app) {
    return app > 1 ? { id: this.env[`META_APP${app}_ID`], config: this.env[`META_APP${app}_LOGIN_CONFIG_ID`], secret: this.env[`META_APP${app}_SECRET`] }
      : { id: this.env.META_APP_ID, config: this.env.META_LOGIN_CONFIG_ID, secret: this.settings.appSecret };
  }
  trackedUrl(session, link) {
    const origin = this.store.get("SELECT value FROM settings WHERE key='public_origin'")?.value;
    if (!origin) return link.url;
    const previous = this.store.get('SELECT token FROM tracked_links WHERE session_id=? AND link_id=? AND url=?', session.id, link.id, link.url);
    if (previous) return `${origin}/r/${previous.token}`;
    const token = randomBytes(24).toString('hex');
    this.store.run('INSERT INTO tracked_links(token,session_id,link_id,url,tags) VALUES (?,?,?,?,?)', token, session.id, link.id, link.url, JSON.stringify(link.on_click_tags || []));
    return `${origin}/r/${token}`;
  }
  recoverInterrupted() {
    // An eviction/crash between the send and its receipt must not resend a DM.
    this.store.run("UPDATE inbox SET status='pending' WHERE status='processing'");
    this.store.run("UPDATE outbox SET status='uncertain',error='Cloud runtime stopped during send; inspect before resolving' WHERE status='sending'");
  }
  exclusive(fn) {
    return this.ctx.blockConcurrencyWhile(fn);
  }
  // fromAlarm=false (webhooks, admin): only ever move the alarm EARLIER. Moving it later on every webhook
  // (Meta sends echoes/reads constantly) would keep postponing work during a busy hour.
  async schedule(fromAlarm = false) {
    const now = Date.now();
    const times = [];
    const inbox = this.store.get("SELECT MIN(due_at) AS at FROM inbox WHERE status='pending'");
    if (inbox?.at != null) times.push(inbox.at);
    const expiry = this.store.get("SELECT MIN(expires_at) AS at FROM outbox WHERE status='pending'");
    if (expiry?.at != null) times.push(expiry.at);
    if (this.settings.sendingEnabled) {
      for (const [channel, kind] of LANES) {
        const ready = this.store.get(`SELECT MIN(o.due_at) AS at FROM outbox o JOIN sessions s ON s.id=o.session_id WHERE o.status='pending' AND s.channel=? AND o.kind=?
          AND (o.depends_on IS NULL OR EXISTS(SELECT 1 FROM outbox parent WHERE parent.id=o.depends_on AND parent.status='sent'))`, channel, kind);
        if (ready?.at != null) times.push(Math.max(ready.at, this.laneFreeAt(channel, kind)));
      }
    }
    const target = times.length ? Math.max(now + 1000, Math.min(...times)) : null;
    if (fromAlarm) {
      if (target == null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(target);
      return;
    }
    if (target == null) return;
    const existing = await this.ctx.storage.getAlarm();
    if (existing == null || target < existing) await this.ctx.storage.setAlarm(target);
  }
  // Highest X-App-Usage percentage from the last Meta response (kept in settings: the object may restart), null if older than 10 min.
  // Senders: '' = first app (webhooks + DMs), ':2' = second app (DMs only). Each has its own usage reading and pacer.
  senders() { return [{ k: '', n: 1, meta: this.meta }, ...[...this.extraApps].sort((a, b) => a[0] - b[0]).map(([n, meta]) => ({ k: `:${n}`, n, meta })), ...(this.pageMeta ? [{ k: ':page', n: 'page', meta: this.pageMeta }] : [])]; }
  // Save the Page token reachable from app n's system-user token as the Page route.
  async savePageRoute(app) {
    const sender = this.senders().find(x => x.n === app);
    const pages = await sender.meta.request('me/accounts', { query: { fields: 'id,name,access_token,instagram_business_account' } });
    const page = (pages.data || []).find(p => p.instagram_business_account?.id === this.settings.accountId);
    if (!page?.access_token) return null;
    const route = { pageId: page.id, token: page.access_token, app };
    this.store.run("INSERT INTO settings VALUES ('page_route',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify(route));
    this.pageMeta = new MetaClient({ ...this.settings, igViaPage: route });
    return page.name;
  }
  // Usage percent from a saved reading: X-App-Usage (app limit) or the Page's X-Business-Use-Case-Usage (Page route).
  usagePct(saved) {
    const u = saved?.['x-app-usage'];
    if (u) return Math.max(u.call_count || 0, u.total_time || 0, u.total_cputime || 0);
    const buc = saved?.['x-business-use-case-usage'];
    if (!buc) return null;
    return Math.max(0, ...Object.values(buc).flat().map(e => Math.max(e.call_count || 0, e.total_time || 0, e.total_cputime || 0)));
  }
  metaUsage(k = '') {
    for (const sender of this.senders()) {
      const u = sender.meta.lastUsage;
      // Only responses that carry X-App-Usage (GETs return only BUC headers) update the reading.
      if (u && (sender.k === ':page' ? u['x-business-use-case-usage'] : u['x-app-usage']) && u.at !== this.savedUsageAt[sender.k]) {
        this.store.run('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', `meta_usage${sender.k}`, JSON.stringify(u));
        this.savedUsageAt[sender.k] = u.at;
      }
    }
    const saved = JSON.parse(this.store.get('SELECT value FROM settings WHERE key=?', `meta_usage${k}`)?.value || 'null');
    const u = saved?.['x-app-usage'];
    if (!u || Date.now() - saved.at > 600000) return null;
    return Math.max(u.call_count || 0, u.total_time || 0, u.total_cputime || 0);
  }
  // Adaptive IG pacing state (src/pacer.js), kept in settings.
  pace(k = '') {
    this.metaUsage();
    let pace = JSON.parse(this.store.get('SELECT value FROM settings WHERE key=?', `pace:ig${k}`)?.value || 'null') || emptyPace();
    const saved = JSON.parse(this.store.get('SELECT value FROM settings WHERE key=?', `meta_usage${k}`)?.value || 'null');
    const pct = this.usagePct(saved);
    if (pct != null && saved.at !== pace.reading?.at) {
      pace = observe(pace, { at: saved.at, pct });
      this.savePace(pace, k);
    }
    return pace;
  }
  savePace(pace, k = '') { this.store.run('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', `pace:ig${k}`, JSON.stringify(pace)); }
  // When this app may send its next IG DM (its own pacer and its own rate-limit pause). null = no reading yet (first app: legacy pacing).
  senderFreeAt(k) {
    const pace = this.pace(k);
    const paused = k ? Number(this.store.get('SELECT value FROM settings WHERE key=?', `send_paused:ig${k}`)?.value || 0) : 0;
    if (!pace.reading) return k ? Math.max(Date.now(), paused) : null;
    return Math.max(nextSendAt(pace, Date.now()), paused);
  }
  dmsReady(channel) {
    return Boolean(this.store.get(`SELECT 1 AS x FROM outbox o JOIN sessions s ON s.id=o.session_id WHERE o.status='pending' AND s.channel=? AND o.kind!='comment_reply' AND o.due_at<=?
      AND (o.depends_on IS NULL OR EXISTS(SELECT 1 FROM outbox parent WHERE parent.id=o.depends_on AND parent.status='sent')) LIMIT 1`, channel, Date.now()));
  }
  laneFreeAt(channel, kind) {
    const last = Number(this.store.get('SELECT value FROM settings WHERE key=?', `last_send:${channel}:${kind}`)?.value || 0);
    const paused = Number(this.store.get('SELECT value FROM settings WHERE key=?', `send_paused:${channel}`)?.value || 0);
    const free = Math.max(last + (kind === 'message' ? this.settings.messageIntervalMs : this.settings.sendIntervalMs), paused);
    // Adaptive pacing (src/pacer.js): full speed while Meta's usage is low, then only as fast as the hourly budget allows.
    if (channel === 'ig') {
      // Public comment replies use the first app only; DMs go through whichever app is free first.
      const ats = (kind === 'comment_reply' ? [''] : this.senders().map(x => x.k)).map(k => this.senderFreeAt(k)).filter(t => t != null);
      if (ats.length) {
        const at = Math.max(free, Math.min(...ats));
        if (at > Date.now() && kind === 'comment_reply' && this.dmsReady(channel)) return Math.max(at, Date.now() + PACE.recheckMs);
        return at;
      }
    }
    if (!this.engine.draining(channel)) return free;
    // Slow drain after a rate-limit pause: one send per DRAIN_GAP_MS for the whole channel,
    // and DMs (private replies, messages) before public comment replies.
    const lastAny = Math.max(...['message', 'private_reply', 'comment_reply'].map(k => Number(this.store.get('SELECT value FROM settings WHERE key=?', `last_send:${channel}:${k}`)?.value || 0)));
    const drained = Math.max(free, lastAny + DRAIN_GAP_MS);
    if (kind === 'comment_reply' && this.store.get(`SELECT 1 AS x FROM outbox o JOIN sessions s ON s.id=o.session_id WHERE o.status='pending' AND s.channel=? AND o.kind!='comment_reply' AND o.due_at<=?
      AND (o.depends_on IS NULL OR EXISTS(SELECT 1 FROM outbox parent WHERE parent.id=o.depends_on AND parent.status='sent')) LIMIT 1`, channel, Date.now())) return Math.max(drained, Date.now() + DRAIN_GAP_MS);
    return drained;
  }
  async fetch(request) {
    return this.exclusive(async () => {
      const url = new URL(request.url), s = this.store;
      try {
        if (s.get("SELECT value FROM settings WHERE key='public_origin'")?.value !== url.origin) s.run("INSERT INTO settings VALUES ('public_origin',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", url.origin);
        if (/^\/r\/[a-f0-9]{48}$/.test(url.pathname) && ['GET', 'HEAD'].includes(request.method)) {
          const link = s.get('SELECT * FROM tracked_links WHERE token=?', url.pathname.slice(3));
          if (!link) return reply(404, 'Link not found');
          if (request.method === 'GET' && !/bot|crawler|spider|preview|facebookexternalhit|meta-externalagent/i.test(request.headers.get('user-agent') || '')) {
            s.run('UPDATE tracked_links SET opened_at=COALESCE(opened_at,?) WHERE token=?', Date.now(), link.token);
            const session = s.get('SELECT sender_id FROM sessions WHERE id=?', link.session_id);
            for (const tag of JSON.parse(link.tags)) s.run('INSERT OR IGNORE INTO contact_tags VALUES (?,?)', session.sender_id, tag);
          }
          return new Response(null, { status: 302, headers: { location: link.url, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' } });
        }
        if (url.pathname === '/auth/meta/start' && request.method === 'GET') {
          const app = /^[2-9]$/.test(url.searchParams.get('app') || '') ? Number(url.searchParams.get('app')) : 1, creds = this.metaApp(app);
          if (!creds.id || !creds.config) return reply(500, `Meta app ${app} ID / login configuration not set`);
          const state = randomBytes(24).toString('hex');
          s.run("INSERT INTO settings VALUES ('oauth_state',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify({ hash: createHash('sha256').update(state).digest('hex'), expires: Date.now() + 600000, app }));
          const dialog = new URL(`https://www.facebook.com/${this.settings.graphVersion}/dialog/oauth`);
          for (const [k, v] of Object.entries({ client_id: creds.id, config_id: creds.config, redirect_uri: `${url.origin}/auth/meta/callback`, response_type: 'code', override_default_response_type: 'true', state })) dialog.searchParams.set(k, v);
          return new Response(null, { status: 302, headers: { location: dialog.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
        }
        if (url.pathname === '/auth/meta/callback' && request.method === 'GET') {
          const saved = s.get("SELECT value FROM settings WHERE key='oauth_state'");
          const data = saved && JSON.parse(saved.value);
          const state = url.searchParams.get('state') || '';
          if (!data || data.expires < Date.now() || !equal(data.hash, createHash('sha256').update(state).digest('hex'))) return reply(401, 'Sign-in link expired; start again from the dashboard');
          s.run("DELETE FROM settings WHERE key='oauth_state'");
          const code = url.searchParams.get('code');
          if (!code) return reply(400, `Meta sign-in cancelled (${(url.searchParams.get('error_reason') || 'no code').slice(0, 60)})`);
          // Exchange the code server-side; the token goes straight into this Durable Object, never to the browser.
          const exchange = new URL(`https://graph.facebook.com/${this.settings.graphVersion}/oauth/access_token`);
          const app = Number.isInteger(data.app) && data.app >= 2 && data.app <= 9 ? data.app : 1, creds = this.metaApp(app);
          for (const [k, v] of Object.entries({ client_id: creds.id, client_secret: creds.secret, redirect_uri: `${url.origin}/auth/meta/callback`, code })) exchange.searchParams.set(k, v);
          const tokenResponse = await fetch(exchange, { signal: AbortSignal.timeout(10000) }).then(r => r.json()).catch(() => ({}));
          if (typeof tokenResponse.access_token !== 'string') return reply(502, `Meta did not return a token (code ${tokenResponse.error?.code ?? 'unknown'})`);
          const check = new MetaClient({ ...this.settings, accessToken: tokenResponse.access_token });
          let account, pages;
          try {
            account = await check.request(encodeURIComponent(this.settings.accountId), { query: { fields: 'id,username' } });
            pages = await check.request('me/accounts', { query: { fields: 'id,name' } }).catch(() => ({ data: [] }));
          } catch (error) { return reply(400, `The new token cannot read the Instagram account ${this.settings.accountId}; nothing was changed. (${error.message})`); }
          s.run('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', app > 1 ? `meta_access_token:${app}` : 'meta_access_token', tokenResponse.access_token);
          if (app > 1) this.extraApps.set(app, new MetaClient({ ...this.settings, accessToken: tokenResponse.access_token }));
          else this.settings.accessToken = tokenResponse.access_token;
          try { await this.savePageRoute(app); } catch {}
          const pageNames = (pages.data || []).map(p => p.name).join(', ') || 'none';
          return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font:16px system-ui;padding:24px"><h2>Connected (Meta app ${app})</h2><p>Instagram: @${String(account.username).replace(/[<>&"]/g, '')}</p><p>Facebook Pages shared: ${pageNames.replace(/[<>&"]/g, '')}</p><p>You can close this page.</p>`, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
        }
        if (url.pathname === '/admin/login-link' && request.method === 'POST') {
          const ticket = randomBytes(32).toString('hex');
          s.run("INSERT INTO settings VALUES ('signin_ticket',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify({ hash: createHash('sha256').update(ticket).digest('hex'), expires: Date.now() + 300000 }));
          return reply(200, { ticket });
        }
        if (url.pathname === '/auth/ticket' && request.method === 'POST') {
          if (request.headers.get('origin') !== url.origin) return reply(403, 'Invalid origin');
          const { ticket } = JSON.parse((await boundedBody(request)).toString('utf8'));
          if (typeof ticket !== 'string' || ticket.length !== 64) return reply(401, 'Invalid access link');
          const saved = s.get("SELECT value FROM settings WHERE key='signin_ticket'");
          const data = saved && JSON.parse(saved.value);
          if (!data || data.expires < Date.now() || !equal(data.hash, createHash('sha256').update(ticket).digest('hex'))) return reply(401, 'Access link expired');
          s.run("DELETE FROM settings WHERE key='signin_ticket'");
          return new Response('{"ok":true}', { headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': sessionCookie(this.env.CLOUD_ADMIN_TOKEN) } });
        }
        if (url.pathname === '/admin/media' && request.method === 'GET') return reply(200, await this.meta.media(url.searchParams.get('after')));
        if (url.pathname === '/admin/profile' && request.method === 'GET') return reply(200, await this.meta.profile());
        if (url.pathname === '/admin/fb-posts' && request.method === 'GET') return reply(200, await this.meta.fbPosts(url.searchParams.get('after')));
        if (url.pathname === '/admin/fb-subscribe' && request.method === 'POST') return reply(200, await this.meta.subscribePage());
        if (url.pathname === '/webhooks/instagram' && request.method === 'POST') {
          // The public Worker checked the raw-byte signature before forwarding.
          const body = await request.json();
          enqueueEvents(s, normalizeWebhook(body, this.settings.accountId, Date.now(), this.settings.pageId));
          await this.schedule();
          await this.ctx.storage.sync();
          return reply(200, 'EVENT_RECEIVED');
        }
        if (url.pathname === '/admin/campaigns' && request.method === 'GET') return reply(200, s.all('SELECT config FROM campaigns ORDER BY id').map(r => JSON.parse(r.config)));
        if (url.pathname === '/admin/campaigns' && request.method === 'PUT') {
          let campaign;
          try {
            const input = JSON.parse((await boundedBody(request)).toString('utf8'));
            if (input.target?.kind === 'next_video' && !input.target.bound_media_id) {
              const prior = s.get('SELECT config FROM campaigns WHERE id=?', input.id);
              const previous = prior && JSON.parse(prior.config);
              const keep = previous?.enabled && previous.target?.kind === 'next_video' && !previous.target.bound_media_id;
              input.target = keep ? previous.target : { kind: 'next_video', armed_at: new Date().toISOString(), baseline_ids: input.enabled ? (await this.meta.media()).items.map(m => m.id) : [] };
            }
            campaign = this.engine.saveCampaign(input);
          }
          catch (error) { return reply(400, error.message.slice(0, 250)); }
          if (!campaign.enabled) s.run(`UPDATE outbox SET status='cancelled',error='Campaign paused'
            WHERE status='pending' AND session_id IN (SELECT id FROM sessions WHERE json_extract(campaign,'$.id')=?)`, campaign.id);
          await this.schedule();
          return reply(200, { id: campaign.id, enabled: campaign.enabled });
        }
        if (url.pathname === '/admin/status' && request.method === 'GET') return reply(200, {
          inbox: s.all('SELECT status,COUNT(*) AS count FROM inbox GROUP BY status'),
          outbox: s.all('SELECT status,COUNT(*) AS count FROM outbox GROUP BY status'),
          sessions: s.all('SELECT state,COUNT(*) AS count FROM sessions GROUP BY state'),
          sendingEnabled: this.settings.sendingEnabled,
          facebook: { configured: Boolean(this.settings.pageId && this.settings.pageAccessToken), pageId: this.settings.pageId },
          build: 'remove-app-2',
          nextPostArmed: awaitingNextPost(s).length > 0,
          tokenSource: s.get("SELECT 1 AS x FROM settings WHERE key='meta_access_token'") ? 'meta-sign-in' : 'env',
          paused: Object.fromEntries(['ig', 'fb'].map(c => [c, Number(s.get('SELECT value FROM settings WHERE key=?', `send_paused:${c}`)?.value || 0)]).filter(([, t]) => t > Date.now())),
          metaUsage: (this.metaUsage(), JSON.parse(s.get("SELECT value FROM settings WHERE key='meta_usage'")?.value || 'null')),
          apps: Object.fromEntries(this.senders().map(x => { const p = this.pace(x.k); const saved = JSON.parse(s.get('SELECT value FROM settings WHERE key=?', `meta_usage${x.k}`)?.value || 'null'); return [`app${x.n}`, { usage: saved?.['x-app-usage'] || saved?.['x-business-use-case-usage'] || null, costPct: Math.round(p.cost * 100) / 100, sendsLastHour: p.sends.filter(t => t > Date.now() - 3600000).length, freeAt: (t => t == null ? null : new Date(t).toISOString())(this.senderFreeAt(x.k)) }]; })),
          pace: (() => { const p = this.pace(); return { costPct: Math.round(p.cost * 100) / 100, sendsLastHour: p.sends.filter(t => t > Date.now() - 3600000).length, nextSendAt: new Date(nextSendAt(p, Date.now())).toISOString() }; })(),
          sendTiming: (() => { const log = JSON.parse(s.get("SELECT value FROM settings WHERE key='send_log'")?.value || '[]').filter(e => e.at > Date.now() - 2 * 3600000); const out = {}; for (const f of ['button', 'button-direct', 'text', 'text-direct']) { const ms = log.filter(e => e.format === f && !e.error).map(e => e.ms).sort((a, b) => a - b); if (ms.length) out[f] = { n: ms.length, avgMs: Math.round(ms.reduce((a, b) => a + b, 0) / ms.length), medianMs: ms[ms.length >> 1] }; } out.errors = log.filter(e => e.error).slice(-8).map(e => ({ at: new Date(e.at).toISOString(), ms: e.ms, format: e.format, error: e.error })); return out; })(),
          draining: Object.fromEntries(['ig', 'fb'].map(c => [c, Number(s.get('SELECT value FROM settings WHERE key=?', `drain_until:${c}`)?.value || 0)]).filter(([, t]) => t > Date.now())),
          pending: s.all("SELECT s.channel,o.kind,COUNT(*) AS count FROM outbox o JOIN sessions s ON s.id=o.session_id WHERE o.status='pending' GROUP BY 1,2"),
        });
        if (url.pathname === '/admin/outbox' && request.method === 'GET') return reply(200, (url.searchParams.get('status') ? s.all('SELECT id,kind,body,status,message_id,error,due_at,expires_at FROM outbox WHERE status=? ORDER BY rowid DESC LIMIT 100', url.searchParams.get('status')) : s.all('SELECT id,kind,body,status,message_id,error,due_at,expires_at FROM outbox ORDER BY rowid DESC LIMIT 100')).map(r => ({ ...r, body: JSON.parse(r.body) })));
        if (url.pathname === '/admin/events' && request.method === 'GET') {
          if (url.searchParams.get('recent') === '1') return reply(200, s.all('SELECT id,status,error,attempts,created_at,event FROM inbox ORDER BY rowid DESC LIMIT 50').map(({ event, ...row }) => {
            const data = JSON.parse(event);
            return { ...row, type: data.type, media_id: data.mediaId || null, event_at: data.at };
          }));
          return reply(200, s.all("SELECT id,status,error,attempts FROM inbox WHERE status='failed' ORDER BY rowid DESC LIMIT 100"));
        }
        // Import contact tags (e.g. from another tool): [{ ig_id, tags: [...] }]. Adds only; never removes or sends anything.
        if (url.pathname === '/admin/contact-tags' && request.method === 'POST') {
          const rows = JSON.parse((await boundedBody(request)).toString('utf8'));
          if (!Array.isArray(rows) || rows.length > 5000) return reply(400, 'Send an array of up to 5000 { ig_id, tags }');
          let added = 0;
          s.transaction(() => {
            for (const r of rows) {
              if (!/^\d{5,25}$/.test(String(r.ig_id)) || !Array.isArray(r.tags) || r.tags.some(t => !/^[a-z0-9_-]{1,64}$/.test(t))) continue;
              s.run('INSERT OR IGNORE INTO contacts(id) VALUES (?)', String(r.ig_id));
              for (const t of r.tags) added += Number(s.run('INSERT OR IGNORE INTO contact_tags VALUES (?,?)', String(r.ig_id), t).changes);
            }
          });
          return reply(200, { contacts: rows.length, tagsAdded: added, totals: s.all('SELECT tag, COUNT(*) AS count FROM contact_tags GROUP BY tag') });
        }
        if (url.pathname === '/admin/pause' && request.method === 'POST') {
          // Manual rate-limit pause: { channel, minutes, drop_public }. Counts as the top strike, so a limit right after it pauses 60 min again.
          const { channel = 'ig', minutes = 60, drop_public = false } = JSON.parse((await boundedBody(request)).toString('utf8'));
          if (!['ig', 'fb'].includes(channel) || !Number.isFinite(minutes) || minutes < 1 || minutes > 360) return reply(400, 'channel ig|fb, minutes 1-360');
          const until = this.engine.ratePause(channel, 0, { pauseMs: minutes * 60000, strikes: RATE_STEPS.length });
          const dropped = drop_public ? Number(s.run(`UPDATE outbox SET status='cancelled',error='Public reply dropped (rate limit)'
            WHERE status='pending' AND kind='comment_reply' AND session_id IN (SELECT id FROM sessions WHERE COALESCE(channel,'ig')=?)`, channel).changes) : 0;
          await this.schedule(); return reply(200, { paused_until: new Date(until).toISOString(), drain_until: new Date(this.engine.drainUntil(channel)).toISOString(), dropped_public: dropped });
        }
        // Test: send ONE pending IG private reply through the Facebook Page route (POST /{page-id}/messages with the
        // Page token from app n's system-user token) and report which Meta rate-limit header comes back.
        if (url.pathname === '/admin/page-route-test' && request.method === 'POST') {
          const { app } = JSON.parse((await boundedBody(request)).toString('utf8'));
          const sender = this.senders().find(x => x.n === Number(app || 1));
          if (!sender) return reply(400, 'No such app');
          const pages = await sender.meta.request('me/accounts', { query: { fields: 'id,name,access_token,instagram_business_account' } });
          const page = (pages.data || []).find(p => p.instagram_business_account?.id === this.settings.accountId) || (pages.data || [])[0];
          if (!page?.access_token) return reply(400, { error: 'No Page shared with this app token', pages: (pages.data || []).map(p => p.name) });
          const row = s.get("SELECT o.id,o.body FROM outbox o JOIN sessions se ON se.id=o.session_id WHERE o.status='pending' AND o.kind='private_reply' AND se.channel='ig' ORDER BY o.due_at LIMIT 1");
          if (!row) return reply(400, 'No pending private reply');
          const t0 = Date.now();
          const res = await fetch(`https://graph.facebook.com/${this.settings.graphVersion}/${page.id}/messages`, { method: 'POST', headers: { Authorization: `Bearer ${page.access_token}`, 'Content-Type': 'application/json' }, body: row.body, signal: AbortSignal.timeout(15000) });
          const ms = Date.now() - t0, data = await res.json().catch(() => ({}));
          const headers = Object.fromEntries(['x-app-usage', 'x-business-use-case-usage', 'x-page-usage'].map(h => [h, res.headers.get(h)]).filter(([, v]) => v));
          if (data.message_id) s.run("UPDATE outbox SET status='sent',message_id=?,error=NULL WHERE id=?", data.message_id, row.id);
          if (data.message_id) await this.savePageRoute(sender.n);
          return reply(200, { page: page.name, status: res.status, ms, sent: Boolean(data.message_id), error: data.error ? { code: data.error.code, subcode: data.error.error_subcode, type: data.error.type } : null, headers });
        }
        // Disconnect extra Meta app n (2..9): drop its token, pacer and pause; the Page route is kept if it came from another app.
        if (url.pathname === '/admin/page-route-off' && request.method === 'POST') {
          // Stop sending IG DMs through the Facebook Page route (back to the app senders).
          s.run("DELETE FROM settings WHERE key IN ('page_route','meta_usage:page','pace:ig:page','send_paused:ig:page')");
          this.pageMeta = null;
          return reply(200, { pageRoute: 'off', senders: this.senders().map(x => x.n) });
        }
        if (url.pathname === '/admin/remove-app' && request.method === 'POST') {
          const n = Number(JSON.parse((await boundedBody(request)).toString('utf8')).app);
          if (!(n >= 2 && n <= 9)) return reply(400, 'Only apps 2..9 can be removed');
          for (const key of [`meta_access_token:${n}`, `meta_usage:${n}`, `pace:ig:${n}`, `send_paused:ig:${n}`]) s.run('DELETE FROM settings WHERE key=?', key);
          this.extraApps.delete(n);
          const route = JSON.parse(s.get("SELECT value FROM settings WHERE key='page_route'")?.value || 'null');
          if (route?.app === n) { s.run("DELETE FROM settings WHERE key='page_route'"); this.pageMeta = null; }
          return reply(200, { removed: n, pageRoute: route ? (route.app === n ? 'removed' : `kept (app ${route.app})`) : 'none', senders: this.senders().map(x => x.n) });
        }
        if (url.pathname === '/admin/convert-urls' && request.method === 'POST') {
          const { campaign, every } = JSON.parse((await boundedBody(request)).toString('utf8'));
          return reply(200, { converted: this.engine.convertQueuedToDirectUrls(String(campaign || ''), Math.max(1, Number(every) || 2)) });
        }
        if (url.pathname === '/admin/convert-text' && request.method === 'POST') {
          const { campaign, every } = JSON.parse((await boundedBody(request)).toString('utf8'));
          return reply(200, { converted: this.engine.convertQueuedToText(String(campaign || ''), Math.max(1, Number(every) || 2)) });
        }
        if (url.pathname === '/admin/convert-direct' && request.method === 'POST') {
          const { campaign } = JSON.parse((await boundedBody(request)).toString('utf8'));
          return reply(200, { converted: this.engine.convertQueuedToDirect(String(campaign || '')) });
        }
        if (url.pathname === '/admin/wake' && request.method === 'POST') { await this.schedule(); return reply(200, { ok: true }); }
        if (url.pathname === '/admin/resolve' && request.method === 'POST') {
          const input = JSON.parse((await boundedBody(request)).toString('utf8'));
          const row = s.get('SELECT status FROM outbox WHERE id=?', input.id);
          if (!row || !['failed', 'uncertain'].includes(row.status)) return reply(400, 'Only failed/uncertain sends can be resolved');
          if (input.action === 'sent' && typeof input.message_id === 'string' && input.message_id) s.run("UPDATE outbox SET status='sent',message_id=?,error=NULL WHERE id=?", input.message_id, input.id);
          else if (input.action === 'retry') s.run("UPDATE outbox SET status='pending',attempts=0,due_at=?,error=NULL WHERE id=?", Date.now(), input.id);
          else return reply(400, 'Invalid resolution');
          await this.schedule(); return reply(200, { ok: true });
        }
        if (url.pathname === '/admin/retry-event' && request.method === 'POST') {
          const { id, force } = JSON.parse((await boundedBody(request)).toString('utf8'));
          // force: also re-run a 'done' event (e.g. a comment that arrived before its campaign was put live).
          // Outbox ids are deterministic (INSERT OR IGNORE), so a message already sent is never sent twice.
          const status = s.get('SELECT status FROM inbox WHERE id=?', id)?.status;
          if (!(status === 'failed' || (force === true && status === 'done'))) return reply(400, 'Only failed events can be retried (done events need force)');
          s.run("UPDATE inbox SET status='pending',attempts=0,error=NULL,due_at=? WHERE id=?", Date.now(), id);
          await this.schedule(); return reply(200, { ok: true });
        }
        return reply(404, 'Not found');
      } catch (error) { return reply(error.status || 500, error.status === 413 ? 'Payload too large' : error instanceof MetaError ? error.message : 'Request failed'); }
    });
  }
  async alarm() {
    return this.exclusive(async () => {
      // Persist a watchdog first. A killed invocation will still wake again.
      await this.ctx.storage.setAlarm(Date.now() + 60000);
      this.recoverInterrupted();
      const s = this.store;
      const started = Date.now();
      // 1. Next-post binding: no periodic polling (it spent the first app's Meta budget); only when a comment
      //    arrives on a post no automation knows yet, at most once a minute.
      const awaiting = awaitingNextPost(s).length > 0;
      let bindFailed = false;
      if (awaiting) {
        const known = new Set(this.engine.campaigns().flatMap(c => [...(c.media_ids || []), ...(c.target?.baseline_ids || [])]));
        const pendingComments = s.all("SELECT event FROM inbox WHERE status='pending' AND due_at<=? AND json_extract(event,'$.type')='comment' AND COALESCE(json_extract(event,'$.channel'),'ig')='ig' LIMIT 200", Date.now());
        const unknown = pendingComments.some(r => !known.has(JSON.parse(r.event).mediaId));
        const poll = Number(s.get("SELECT value FROM settings WHERE key='next_video_check'")?.value || 0);
        if (unknown && Date.now() >= poll) {
          try { await bindNextVideos(s, this.meta); } catch { bindFailed = true; }
          s.run("INSERT INTO settings VALUES ('next_video_check',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(Date.now() + (bindFailed ? 30000 : 60000)));
        }
      }
      if (bindFailed) {
        // Hold back only fresh comments on posts no automation knows (they may belong to the new post).
        // Everything else, including sends, keeps flowing. After 15 minutes they are processed anyway.
        const known = new Set(this.engine.campaigns().flatMap(c => [...(c.media_ids || []), ...(c.target?.baseline_ids || [])]));
        for (const r of s.all("SELECT id,event FROM inbox WHERE status='pending' AND due_at<=? AND json_extract(event,'$.type')='comment' AND COALESCE(json_extract(event,'$.channel'),'ig')='ig' LIMIT 500", Date.now())) {
          const e = JSON.parse(r.event);
          if (!known.has(e.mediaId) && Date.now() - e.at < 900000) s.run('UPDATE inbox SET due_at=? WHERE id=?', Date.now() + 30000, r.id);
        }
      }
      s.run("UPDATE outbox SET status='cancelled',error='Messaging window expired' WHERE status='pending' AND expires_at<=?", Date.now());
      s.run("UPDATE outbox SET status='cancelled',error='Parent message cancelled' WHERE status='pending' AND depends_on IN (SELECT id FROM outbox WHERE status='cancelled')");
      // 2. Sends first, one per lane whose pace allows it, so a comment flood never starves sending.
      // Budget: every Meta call times out after 8 s and blockConcurrencyWhile resets at 30 s,
      // so no new network step starts after 12 s (sends) / 15 s (inbox).
      if (this.settings.sendingEnabled) for (const [channel, kind] of LANES) {
        for (let tries = 0; tries < 5 && Date.now() - started < 12000 && this.laneFreeAt(channel, kind) <= Date.now(); tries++) {
          // IG DMs: the sender whose pacer frees up first.
          let sender = this.senders()[0];
          if (channel === 'ig' && kind !== 'comment_reply' && this.senders().length > 1) {
            const rank = x => x.k === ':page' ? 0 : x.k ? 1 : 2; // ties: Page route, then extra apps, then the first app
            const ranked = this.senders().map(x => ({ ...x, at: this.senderFreeAt(x.k) ?? 0 })).sort((a, b) => a.at - b.at || rank(a) - rank(b));
            sender = ranked[0];
          }
          this.engine.meta = sender.meta;
          let result;
          try { result = await this.engine.dispatchOne([channel, kind]); } finally { this.engine.meta = this.meta; }
          // An Instagram block (2534001) hits every sender: keep the channel pause. Only an app limit is per app.
          if (result === 'paused' && sender.k && !/subcode 2534001/.test(sender.meta.lastSend?.error || '')) {
            // The second app hit its own limit: pause only that app, the first app keeps sending.
            const until = Number(s.get('SELECT value FROM settings WHERE key=?', `send_paused:${channel}`)?.value || 0);
            s.run('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', `send_paused:${channel}${sender.k}`, String(until));
            s.run('DELETE FROM settings WHERE key IN (?,?)', `send_paused:${channel}`, `drain_until:${channel}`);
            s.run("UPDATE outbox SET due_at=? WHERE status='pending' AND due_at=?", Date.now(), until);
          }
          if (result === 'sent' || result === 'failed') s.run('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', `last_send:${channel}:${kind}`, String(Date.now()));
          if (channel === 'ig' && (result === 'sent' || result === 'failed')) this.savePace(recordSend(this.pace(sender.k), Date.now()), sender.k);
          if (sender.meta.lastSend && Date.now() - sender.meta.lastSend.at < 20000) {
            const log = JSON.parse(s.get("SELECT value FROM settings WHERE key='send_log'")?.value || '[]').filter(e => e.at > Date.now() - 6 * 3600000);
            log.push({ ...sender.meta.lastSend, app: sender.n }); sender.meta.lastSend = null;
            s.run("INSERT INTO settings VALUES ('send_log',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify(log.slice(-500)));
          }
          if (result !== 'skipped') break;
        }
      }
      // 3. Inbound events in a bounded batch (taps/DMs before comments).
      const inboxStarted = Date.now();
      for (let i = 0; i < 40 && Date.now() - started < 15000 && (i < 3 || Date.now() - inboxStarted < 2000); i++) if (!await this.engine.processInbox()) break;
      // 4. Retention: drop handled events (they hold DM text) after 30 days, once an hour.
      const purge = Number(s.get("SELECT value FROM settings WHERE key='purge_at'")?.value || 0);
      if (Date.now() >= purge) {
        s.run("DELETE FROM inbox WHERE status IN ('done','failed') AND created_at<?", Date.now() - 30 * 86400000);
        s.run("INSERT INTO settings VALUES ('purge_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(Date.now() + 3600000));
      }
      this.metaUsage();
      await this.schedule(true);
    });
  }
}
