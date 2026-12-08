import { readFileSync } from 'node:fs';
import { Store } from './store.js';
import { MockMeta } from './meta.js';
import { Engine } from './engine.js';
import { enqueueEvents, normalizeWebhook } from './webhook.js';

// In-memory only: no credentials, no external requests, no persistent demo recipients.
const store = new Store();
const meta = new MockMeta();
let clock = Date.now();
const engine = new Engine(store, meta, { now: () => clock });
const campaign = JSON.parse(readFileSync(new URL('../campaigns/guide.example.json', import.meta.url), 'utf8'));
engine.saveCampaign({ ...campaign, enabled: true, media_ids: ['demo-post'] });
const receive = async entry => {
  enqueueEvents(store, normalizeWebhook({ object: 'instagram', entry: [{ id: 'demo-account', time: clock, ...entry }] }, 'demo-account', clock), clock);
  while (await engine.processInbox()) { /* drain durable inbox */ }
  while (await engine.dispatchOne()) { /* drain ready sends */ }
};
try {
  console.log('1. A viewer comments GUIDE on the configured post.');
  await receive({ changes: [{ field: 'comments', value: { id: 'demo-comment', from: { id: 'viewer' }, media: { id: 'demo-post' }, text: 'GUIDE please!' } }] });
  const session = store.get('SELECT * FROM sessions');
  const interaction = (mid, options) => ({ messaging: [{ sender: { id: 'viewer' }, recipient: { id: 'demo-account' }, timestamp: clock, ...options, ...(options.message ? { message: { mid, ...options.message } } : { postback: { mid, ...options.postback } }) }] });
  console.log('2. They reply START. They do not follow yet, so links stay locked.');
  await receive(interaction('start', { message: { text: 'START' } }));
  console.log('3. They follow, then tap “I’m following”. Meta confirms the follow.');
  meta.followers.add('viewer');
  await receive(interaction('check', { postback: { payload: `flow:${session.id}:check` } }));
  console.log('4. They tap “Get the templates”; the templates link is sent.');
  await receive(interaction('choice', { postback: { payload: `flow:${session.id}:link:templates` } }));
  console.log('5. Thirty seconds later, the templates-specific follow-up is sent.');
  clock += 30000;
  while (await engine.dispatchOne()) { /* deliver scheduled follow-up */ }
  for (const [index, send] of meta.sent.entries()) console.log(`\nDM ${index + 1}:`, JSON.stringify(send, null, 2));
  console.log('\nAll messages above used MockMeta; nothing was sent to Instagram.');
} finally { store.close(); }
