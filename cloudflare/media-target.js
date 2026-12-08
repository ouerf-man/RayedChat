// Next-post targeting: armed automations queue up in arming order. The first armed one takes the first
// new post, the next one the post after it; a post never gets two next-post automations.
const POSTABLE = new Set(['VIDEO', 'CAROUSEL_ALBUM']); // photos never take a prepared reel automation
export const awaitingNextPost = store => store.all("SELECT id,config FROM campaigns WHERE json_extract(config,'$.enabled')=1 AND json_extract(config,'$.target.kind')='next_video' AND json_extract(config,'$.target.bound_media_id') IS NULL");
export async function bindNextVideos(store, meta, now = Date.now()) {
  const pending = awaitingNextPost(store).map(r => JSON.parse(r.config))
    .filter(c => Number.isFinite(Date.parse(c.target.armed_at)))
    .sort((a, b) => Date.parse(a.target.armed_at) - Date.parse(b.target.armed_at) || a.id.localeCompare(b.id));
  if (!pending.length) return;
  const { items } = await meta.media();
  const taken = new Set(store.all("SELECT json_extract(config,'$.target.bound_media_id') AS id FROM campaigns WHERE json_extract(config,'$.target.bound_media_id') IS NOT NULL").map(r => r.id));
  for (const c of pending) {
    const after = Date.parse(c.target.armed_at);
    const baseline = new Set(c.target.baseline_ids || []);
    const first = items.filter(m => POSTABLE.has(m.media_type) && !baseline.has(m.id) && !taken.has(m.id) && Date.parse(m.timestamp) >= Math.floor(after / 1000) * 1000 && Date.parse(m.timestamp) <= now).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))[0];
    if (!first) break; // keep the queue order: a later automation never jumps ahead
    taken.add(first.id);
    c.target.bound_media_id = first.id;
    c.target.bound_permalink = first.permalink;
    c.media_ids = [first.id];
    store.run('UPDATE campaigns SET config=? WHERE id=?', JSON.stringify(c), c.id);
  }
}
