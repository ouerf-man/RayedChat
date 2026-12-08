const text = (value, name, max = 1000) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`Invalid ${name} (1–${max} characters required)`);
  if (Buffer.byteLength(value, 'utf8') > 1000) throw new Error(`${name} exceeds Meta's 1000-byte text limit`);
};
export function validateCampaign(input) {
  const c = structuredClone(input);
  if (!c || typeof c !== 'object') throw new Error('Campaign must be an object');
  if (!/^[a-z0-9_-]{1,64}$/.test(c.id || '')) throw new Error('Campaign id must use lowercase letters, numbers, _ or -');
  c.flow_type ??= 'choices';
  if (!['quick', 'choices', 'direct', 'gate'].includes(c.flow_type)) throw new Error('Invalid flow type');
  // gate (follow gate): follower → link at once; others → ask to follow + button → check → link or retry.
  if (c.flow_type === 'gate') c.require_follow = true;
  // direct: the first DM (private reply) already carries the link(s); nobody has to reply, so no follow check is possible.
  if (c.flow_type === 'direct' && c.require_follow) throw new Error('A direct-link automation cannot require a follow (it never gets a reply to check)');
  if (c.name != null) text(c.name, 'name', 120);
  if (c.target?.kind === 'next_video') c.media_ids = c.target.bound_media_id ? [c.target.bound_media_id] : ['__next_video__'];
  else if (c.target && c.target.kind !== 'specific') throw new Error('Invalid video target');
  if (typeof c.enabled !== 'boolean' || typeof c.require_follow !== 'boolean') throw new Error('enabled and require_follow must be booleans');
  const t = c.triggers ?? {};
  if (typeof t !== 'object' || Array.isArray(t)) throw new Error('triggers must be an object');
  c.triggers = { comments: t.comments ?? true, dm: t.dm ?? false, story_reply: t.story_reply ?? false };
  if (Object.values(c.triggers).some(v => typeof v !== 'boolean')) throw new Error('triggers values must be booleans');
  c.media_ids ??= [];
  c.keywords ??= [];
  c.facebook_post_ids ??= [];
  for (const field of ['media_ids', 'keywords', 'facebook_post_ids']) {
    if (!Array.isArray(c[field]) || c[field].length > 50) throw new Error(`${field} must be an array (max 50)`);
    c[field].forEach(value => text(value, field, 100));
  }
  if (!c.triggers.comments) c.media_ids = [];
  for (const field of ['media_ids', 'facebook_post_ids']) if (c[field].includes('*') && c[field].length !== 1) throw new Error('Use ["*"] alone for every post');
  if (c.facebook_post_ids.some(id => id !== '*' && !/^\d{1,40}_\d{1,40}$/.test(id))) throw new Error('Facebook post ids look like <pageId>_<postId>');
  const commentsOn = c.media_ids.length > 0 || c.facebook_post_ids.length > 0;
  if (!commentsOn && !c.triggers.dm && !c.triggers.story_reply) throw new Error('Turn on at least one trigger (comments, DM, story reply or Facebook)');
  if (commentsOn && c.any_comment !== true && !c.keywords.length) throw new Error('keywords must be a nonempty array (or allow any comment)');
  if ((c.triggers.dm || c.triggers.story_reply) && !c.keywords.length) throw new Error('DM and story-reply triggers need at least one keyword');
  c.match ??= 'word';
  if (!['word', 'exact'].includes(c.match)) throw new Error('match must be word or exact');
  c.dm_match ??= 'exact';
  if (!['word', 'exact'].includes(c.dm_match)) throw new Error('dm_match must be word or exact');
  if (c.flow_type === 'gate') {
    if (!c.gate || typeof c.gate !== 'object') throw new Error('A follow-gate automation needs gate texts');
    for (const field of ['follower_message', 'ask_message', 'thanks_message', 'retry_message']) text(c.gate[field], `gate ${field}`, 640);
    text(c.gate.ask_button, 'gate ask_button', 20);
  } else {
    text(c.opening_message, 'opening_message', 800);
    if (c.flow_type !== 'direct') for (const field of ['follow_message', 'menu_message']) text(c[field], field, 640);
    if (c.opening_button) text(c.opening_button, 'opening button', 20);
    if (c.opening_mode && !['reply', 'choices'].includes(c.opening_mode)) throw new Error('Invalid opening mode');
    if (c.flow_type !== 'direct' && !c.opening_button && c.opening_mode !== 'choices' && !c.opening_message.includes('{start_code}')) throw new Error('opening_message must include {start_code} so overlapping campaigns can be distinguished');
    text(c.opening_message.replaceAll('{start_code}', 'START 0123456789abcdef'), 'rendered opening_message', c.opening_button || c.opening_mode === 'choices' ? 640 : 1000);
  }
  // if_tagged: people who already carry one of these tags get this card as the first DM instead (e.g. already interested in the course).
  if (c.public_replies != null) {
    if (!Array.isArray(c.public_replies) || c.public_replies.length > 10) throw new Error('public_replies: up to 10 texts, or [] for none');
    c.public_replies.forEach(r => text(r, 'public reply', 300));
  }
  if (c.if_tagged) {
    validateTags(c.if_tagged.tags);
    if (!c.if_tagged.tags?.length) throw new Error('if_tagged needs tags');
    text(c.if_tagged.message, 'if_tagged message', 640);
    validateButtons(c.if_tagged.buttons, 'if_tagged', 1);
  }
  if (!Array.isArray(c.links) || c.links.length < 1 || c.links.length > 3) throw new Error('Provide 1–3 links (Meta button template limit)');
  const seen = new Set();
  for (const link of c.links) {
    if (!/^[a-z0-9_-]{1,32}$/.test(link.id || '') || seen.has(link.id)) throw new Error('Link ids must be unique lowercase identifiers');
    seen.add(link.id);
    text(link.title, 'link title', 20);
    if (!['gate', 'direct'].includes(c.flow_type)) text(link.message, 'link message', 640);
    if (link.extra_buttons) validateButtons(link.extra_buttons, 'extra', 0, 2);
    if (link.delivery_title) text(link.delivery_title, 'delivery button', 20);
    const url = new URL(link.url);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Link URLs must use HTTPS without credentials');
    if (link.follow_up) {
      text(link.follow_up.text, 'follow-up text');
      if (!Number.isInteger(link.follow_up.delay_seconds) || link.follow_up.delay_seconds < 0 || link.follow_up.delay_seconds > 82800) throw new Error('Follow-up delay must be 0–82800 seconds');
      if (link.follow_up.url) validateUrl(link.follow_up.url);
      if (link.follow_up.title) text(link.follow_up.title, 'follow-up button', 20);
    }
    for (const field of ['add_tags', 'on_click_tags']) validateTags(link[field]);
    validateTags(link.follow_up?.required_tags);
    validateTags(link.follow_up?.skip_if_tags);
    validateTags(link.follow_up?.on_click_tags);
    if (link.after) {
      text(link.after.message, 'shared resource message', 640);
      text(link.after.title, 'shared resource button', 20);
      validateUrl(link.after.url);
    }
  }
  if (c.delivery_message) text(c.delivery_message, 'delivery message', 640);
  if (c.flow_type === 'direct') text(c.delivery_message || c.opening_message.replaceAll('{start_code}', '').trim(), 'direct-link card text', 640);
  return c;
}
function validateButtons(buttons, name, min = 1, max = 3) {
  if (!Array.isArray(buttons) || buttons.length < min || buttons.length > max) throw new Error(`${name} buttons: ${min}–${max} required`);
  for (const b of buttons) { text(b.title, `${name} button title`, 20); validateUrl(b.url); validateTags(b.on_click_tags); }
}
function validateUrl(url) {
  const value = new URL(url);
  if (value.protocol !== 'https:' || value.username || value.password) throw new Error('Links require HTTPS');
}
function validateTags(tags) {
  if (tags == null) return;
  if (!Array.isArray(tags) || tags.length > 12 || tags.some(t => typeof t !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(t))) throw new Error('Invalid tags');
}
const normalize = s => String(s).normalize('NFKC').toLocaleLowerCase().trim();
// Exact DM matching ignores surrounding spaces, punctuation and emoji ("Guide!", "guide 🙏").
const bare = s => normalize(s).replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '');
function keywordHit(keywords, value, mode) {
  const content = mode === 'exact' ? bare(value) : normalize(value);
  return keywords.some(keyword => {
    if (mode === 'exact') return content === bare(keyword);
    const needle = normalize(keyword);
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`, 'u').test(content);
  });
}
export const triggersOf = c => ({ comments: true, dm: false, story_reply: false, ...(c.triggers || {}) });
// event.type 'comment' (Instagram media or Facebook post) or 'interaction' with event.source 'dm' | 'story_reply'.
export function matches(c, event) {
  if (!c.enabled) return false;
  if (event.type === 'comment') {
    const ids = (event.channel || 'ig') === 'fb' ? (c.facebook_post_ids || []) : (triggersOf(c).comments ? c.media_ids || [] : []);
    if (!ids.includes('*') && !ids.includes(event.mediaId)) return false;
    if (c.any_comment === true) return true;
    return keywordHit(c.keywords || [], event.text, c.match || 'word');
  }
  const t = triggersOf(c);
  if (!(event.source === 'story_reply' ? t.story_reply : t.dm) || !c.keywords?.length || !event.text) return false;
  return keywordHit(c.keywords, event.text, c.dm_match || 'exact');
}
