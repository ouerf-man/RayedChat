import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export function validSignature(raw, signature, secret) {
  if (!secret || typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}
function timestamp(value, now) {
  let time = typeof value === 'number' ? value : Date.parse(value);
  if (time < 1e12) time *= 1000;
  if (!Number.isFinite(time) || time <= 0 || time > now + 300000) return null;
  return Math.min(time, now);
}
const id = value => typeof value === 'string' && value.length > 0 && value.length < 256;

function messagingEvents(entry, ownId, channel, now, events) {
  // Conversation routing: when another app (e.g. another comment-to-DM tool) owns the thread, Meta sends copies under entry.standby.
  const list = [...(Array.isArray(entry.messaging) ? entry.messaging : []), ...(Array.isArray(entry.standby) ? entry.standby : [])];
  for (const message of list) {
    const at = timestamp(message?.timestamp, now);
    if (!at || message?.recipient?.id !== ownId || !id(message?.sender?.id) || message.sender.id === ownId || message.message?.is_echo || message.message?.is_deleted || message.message?.is_self) continue;
    const payload = message.postback?.payload ?? message.message?.quick_reply?.payload;
    const text = message.message?.text;
    if (typeof payload !== 'string' && typeof text !== 'string') continue;
    const mid = message.message?.mid ?? message.postback?.mid;
    const hash = createHash('sha256').update(JSON.stringify(message)).digest('hex');
    // A text reply to one of the account's stories carries message.reply_to.story.
    const source = channel === 'ig' && message.message?.reply_to?.story ? 'story_reply' : 'dm';
    events.push({
      id: `interaction:${channel === 'fb' ? 'fb:' : ''}${id(mid) ? mid : hash}`, type: 'interaction', channel, source,
      senderId: channel === 'fb' ? `fb:${message.sender.id}` : message.sender.id,
      text: typeof text === 'string' ? text : '', payload: typeof payload === 'string' ? payload : null, at,
    });
  }
}

// Instagram (object "instagram") and, when a Page is configured, Facebook Page (object "page") events.
// Facebook senders are stored as "fb:<PSID>" so they never collide with Instagram-scoped ids.
export function normalizeWebhook(body, accountId, now = Date.now(), pageId = null) {
  const events = [];
  for (const envelope of Array.isArray(body) ? body : [body]) {
    if (!Array.isArray(envelope?.entry)) continue;
    if (envelope.object === 'instagram') {
      for (const entry of envelope.entry) {
        if (entry?.id !== accountId) continue;
        const changes = Array.isArray(entry.changes) ? entry.changes : entry.field && entry.value ? [entry] : [];
        for (const change of changes) {
          const v = change?.value;
          const at = timestamp(v?.created_time ?? entry.time, now);
          if (change?.field !== 'comments' || !at || !id(v?.id) || !id(v?.from?.id) || !id(v?.media?.id) || typeof v?.text !== 'string') continue;
          if (v.from.id === accountId || v.media.media_product_type === 'LIVE' || v.media.product_type === 'LIVE') continue;
          events.push({ id: `comment:${v.id}`, type: 'comment', channel: 'ig', senderId: v.from.id, commentId: v.id, mediaId: v.media.id, text: v.text, at });
        }
        messagingEvents(entry, accountId, 'ig', now, events);
      }
    } else if (envelope.object === 'page' && pageId) {
      for (const entry of envelope.entry) {
        if (entry?.id !== pageId) continue;
        for (const change of Array.isArray(entry.changes) ? entry.changes : []) {
          const v = change?.value;
          if (change?.field !== 'feed' || v?.item !== 'comment' || v?.verb !== 'add') continue;
          const at = timestamp(v.created_time ?? entry.time, now);
          if (!at || !id(v.comment_id) || !id(v.post_id) || !id(v.from?.id) || v.from.id === pageId || typeof v.message !== 'string') continue;
          events.push({ id: `fbcomment:${v.comment_id}`, type: 'comment', channel: 'fb', senderId: `fb:${v.from.id}`, commentId: v.comment_id, mediaId: v.post_id, text: v.message, at });
        }
        messagingEvents(entry, pageId, 'fb', now, events);
      }
    }
  }
  return events;
}

export function enqueueEvents(store, events, now = Date.now()) {
  return store.transaction(() => {
    let added = 0;
    for (const event of events) added += Number(store.run(
      'INSERT OR IGNORE INTO inbox (id,event,created_at,due_at) VALUES (?,?,?,?)',
      event.id, JSON.stringify(event), now, now,
    ).changes);
    return added;
  });
}
