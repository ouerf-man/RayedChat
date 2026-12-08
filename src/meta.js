export class MetaError extends Error {
  constructor(message, { retryable = false, uncertain = false, retryAfterMs = 0, rateLimited = false, blocked = false } = {}) {
    super(message); Object.assign(this, { retryable, uncertain, retryAfterMs, rateLimited, blocked });
  }
}

export class MetaClient {
  constructor(settings, fetcher = globalThis.fetch.bind(globalThis)) {
    this.settings = settings; this.fetcher = fetcher;
    const setup = settings.loginSetup || 'unified';
    if (!['unified', 'instagram'].includes(setup)) throw new Error('Unsupported Meta login setup');
    this.host = setup === 'unified' ? 'graph.facebook.com' : 'graph.instagram.com';
  }
  async request(path, { method = 'GET', body, query = {}, token = this.settings.accessToken, host = this.host, timeoutMs = 8000 } = {}) {
    const { graphVersion } = this.settings;
    const url = new URL(`https://${host}/${graphVersion}/${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    let response;
    const t0 = Date.now();
    try {
      response = await this.fetcher(url, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual',
      });
    } catch (error) {
      // A timed-out POST might already have sent a DM. Do not blindly resend it.
      const message = String(error?.message || '');
      // Classify runtime errors without returning their raw text or credentials.
      const category = /different request|I\/O.*context|global scope|context.*expired/i.test(message) ? 'Worker request context' : /redirect/i.test(message) ? 'redirect mode' : /illegal invocation|incorrect.*this/i.test(message) ? 'request binding' : /abort|timeout/i.test(message) ? 'timeout' : 'connection';
      throw new MetaError(`Meta network request failed (${category})`, { uncertain: method === 'POST', retryable: method === 'GET' });
    }
    // Meta's own usage figures (percent of the hourly app limit; BUC estimated_time_to_regain_access in minutes).
    const usage = {};
    for (const h of ['x-app-usage', 'x-business-use-case-usage']) { const v = response.headers?.get?.(h); if (v) try { usage[h] = JSON.parse(v); } catch {} }
    if (Object.keys(usage).length) this.lastUsage = { at: Date.now(), status: response.status, ...usage };
    this.lastMs = Date.now() - t0;
    if (response.status >= 300 && response.status < 400) throw new MetaError('Meta returned an unexpected redirect', { uncertain: method === 'POST' });
    let data;
    try { data = await response.json(); }
    catch { throw new MetaError('Meta returned a non-JSON response', { uncertain: method === 'POST', retryable: method === 'GET' }); }
    if (!response.ok || data.error) {
      const code = data.error?.code;
      const rateLimited = response.status === 429 || [4, 17, 32, 613, 80002, 80006].includes(code);
      // 100/2534001 on a send: Instagram's hidden anti-spam block on automated DMs (seen 2026-12-08, lifts after ~1-2 h).
      // Also returned for single unreachable threads, so the engine only pauses when several sends in a row get it.
      const blocked = method === 'POST' && code === 100 && data.error?.error_subcode === 2534001;
      // Log only codes, never raw Meta messages that may contain token-bearing URLs.
      throw new MetaError(`Meta rejected request: HTTP ${response.status}, code ${code ?? 'unknown'}, subcode ${data.error?.error_subcode ?? 'none'}`, {
        retryable: rateLimited || (method === 'GET' && response.status >= 500),
        uncertain: method === 'POST' && response.status >= 500,
        retryAfterMs: Math.max(0, Number(response.headers.get('retry-after') || 0) * 1000) || 0,
        rateLimited,
        blocked,
      });
    }
    return data;
  }
  get facebook() { return Boolean(this.settings.pageId && this.settings.pageAccessToken); }
  // Facebook Page messages (Messenger) always go through graph.facebook.com with the Page token.
  async send(body, channel = 'ig') {
    if (channel === 'fb' && !this.facebook) throw new MetaError('Facebook Page is not configured');
    // How long Meta took, by message format (also for failures): Meta's hourly app limit counts server time (total_time).
    const t0 = Date.now(), urls = JSON.stringify(body.message || {}).match(/https?:[^"\\]+/g) || [];
    const format = `${body.message?.attachment ? 'button' : 'text'}${urls.length && !urls.some(u => /\/r\/[a-f0-9]{48}/.test(u)) ? '-direct' : ''}`;
    let data;
    try {
      // IG DMs via the Facebook Page route (POST /{page-id}/messages, Page token): counted against the Page's
      // messaging business-use-case limit instead of the app's hourly platform limit.
      if (channel === 'ig' && this.settings.igViaPage) data = await this.request(`${encodeURIComponent(this.settings.igViaPage.pageId)}/messages`, { method: 'POST', body, token: this.settings.igViaPage.token, host: 'graph.facebook.com', timeoutMs: 14000 });
      else data = channel === 'fb'
        ? await this.request(`${encodeURIComponent(this.settings.pageId)}/messages`, { method: 'POST', body, token: this.settings.pageAccessToken, host: 'graph.facebook.com' })
        : await this.request(`${encodeURIComponent(this.settings.accountId)}/messages`, { method: 'POST', body, timeoutMs: 14000 });
    } catch (error) {
      this.lastSend = { at: Date.now(), ms: Date.now() - t0, format, channel, error: String(error.message || '').slice(0, 120) };
      throw error;
    }
    this.lastSend = { at: Date.now(), ms: Date.now() - t0, format, channel };
    if (!data.message_id) throw new MetaError('Meta response did not include a message id', { uncertain: true });
    return data;
  }
  async follows(senderId) {
    const profile = await this.request(encodeURIComponent(senderId), { query: { fields: 'is_user_follow_business' } });
    if (typeof profile.is_user_follow_business !== 'boolean') throw new MetaError('Meta did not return a follow status; access remains locked');
    return profile.is_user_follow_business;
  }
  subscribe() {
    return this.request(`${encodeURIComponent(this.settings.accountId)}/subscribed_apps`, {
      method: 'POST', body: { subscribed_fields: 'comments,messages,messaging_postbacks' },
    });
  }
  async media(after) {
    const query = { fields: 'id,caption,permalink,media_type,media_product_type,thumbnail_url,media_url,timestamp', limit: '50' };
    if (after) query.after = after;
    const result = await this.request(`${encodeURIComponent(this.settings.accountId)}/media`, { query });
    return { items: (result.data || []).filter(m => m.media_type === 'VIDEO' || m.media_type === 'CAROUSEL_ALBUM'), next: result.paging?.next ? result.paging?.cursors?.after || null : null };
  }
  // Public reply under a comment. Instagram: POST /{comment-id}/replies; Facebook: POST /{comment-id}/comments (Page token).
  async replyToComment(commentId, message, channel = 'ig') {
    const data = channel === 'fb'
      ? await this.request(`${encodeURIComponent(commentId)}/comments`, { method: 'POST', body: { message }, token: this.settings.pageAccessToken, host: 'graph.facebook.com' })
      : await this.request(`${encodeURIComponent(commentId)}/replies`, { method: 'POST', body: { message } });
    if (!data.id) throw new MetaError('Meta response did not include a comment id', { uncertain: true });
    return { message_id: data.id };
  }
  subscribePage() {
    if (!this.facebook) throw new MetaError('Facebook Page is not configured');
    return this.request(`${encodeURIComponent(this.settings.pageId)}/subscribed_apps`, {
      method: 'POST', token: this.settings.pageAccessToken, host: 'graph.facebook.com',
      query: { subscribed_fields: 'feed,messages,messaging_postbacks' },
    });
  }
  async fbPosts(after) {
    if (!this.facebook) return { available: false };
    const query = { fields: 'id,message,permalink_url,full_picture,created_time', limit: '25' };
    if (after) query.after = after;
    const result = await this.request(`${encodeURIComponent(this.settings.pageId)}/posts`, { query, token: this.settings.pageAccessToken, host: 'graph.facebook.com' });
    return { available: true, items: result.data || [], next: result.paging?.next ? result.paging?.cursors?.after || null : null };
  }
  profile() { return this.request(encodeURIComponent(this.settings.accountId), { query: { fields: 'id,username' } }); }
}

export class MockMeta {
  constructor() { this.sent = []; this.followers = new Set(); this.videos = []; this.facebook = false; this.fbItems = []; this.replies = []; }
  async send(body, channel = 'ig') { this.sent.push({ ...structuredClone(body), ...(channel === 'fb' ? { channel } : {}) }); return { message_id: `mock-${this.sent.length}` }; }
  async replyToComment(commentId, message, channel = 'ig') { this.replies.push({ commentId, message, channel }); return { message_id: `reply-${this.replies.length}` }; }
  async fbPosts() { return this.facebook ? { available: true, items: this.fbItems, next: null } : { available: false }; }
  async subscribePage() { return { success: true }; }
  async follows(senderId) { return this.followers.has(senderId); }
  async media() { return { items: this.videos.filter(v => !v._availableAt || v._availableAt <= Date.now()), next: null }; }
  async profile() { return { id: 'test-account', username: 'test_creator' }; }
}
