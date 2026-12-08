import { readFileSync } from 'node:fs';
import { config } from './config.js';
import { Store } from './store.js';
import { Engine } from './engine.js';
import { MetaClient, MockMeta } from './meta.js';

const help = `Usage: npm run cli -- <command>
  campaign put <file.json>   Validate and save a campaign
  campaign list              Show campaigns
  campaign pause <id>        Cancel pending messages and pause a campaign
  campaign resume <id>       Enable future enrollments (cancelled sends stay cancelled)
  status                     Counts for events, sessions and outgoing messages
  outbox                     Show delivery state and sanitized errors
  events                     Show failed events
  retry-event <event-id>      Reprocess a failed event after fixing the cause
  resolve <outbox-id> sent <meta-message-id>  Reconcile an uncertain/failed send
  resolve <outbox-id> retry   Retry only after confirming it did NOT send
  subscribe                  Subscribe the configured account to Meta webhooks (live)
  help`;
const settings = config();
const store = new Store(settings.dbPath, settings.mode, settings.accountId);
const meta = settings.mode === 'live' ? new MetaClient(settings) : new MockMeta();
const engine = new Engine(store, meta);
const [cmd, sub, arg, extra] = process.argv.slice(2);
try {
  if (!cmd || cmd === 'help') console.log(help);
  else if (cmd === 'campaign' && sub === 'put' && arg) {
    const c = engine.saveCampaign(JSON.parse(readFileSync(arg, 'utf8')));
    console.log(`Saved ${c.id} (${c.enabled ? 'enabled' : 'paused'}, ${settings.mode})`);
  } else if (cmd === 'campaign' && sub === 'list') {
    console.log(JSON.stringify(store.all('SELECT config FROM campaigns').map(r => JSON.parse(r.config)), null, 2));
  } else if (cmd === 'campaign' && ['pause', 'resume'].includes(sub) && arg) {
    const row = store.get('SELECT config FROM campaigns WHERE id=?', arg);
    if (!row) throw new Error('Campaign not found');
    const campaign = JSON.parse(row.config);
    store.transaction(() => {
      engine.saveCampaign({ ...campaign, enabled: sub === 'resume' });
      if (sub === 'pause') store.run(`UPDATE outbox SET status='cancelled',error='Campaign paused'
        WHERE status='pending' AND session_id IN (SELECT id FROM sessions WHERE json_extract(campaign,'$.id')=?)`, arg);
    });
    console.log(`${arg}: ${sub === 'pause' ? 'paused; pending messages cancelled' : 'enabled'}`);
  } else if (cmd === 'status') {
    for (const table of ['inbox', 'outbox']) console.log(table, store.all(`SELECT status,COUNT(*) AS count FROM ${table} GROUP BY status`));
    console.log('sessions', store.all('SELECT state,COUNT(*) AS count FROM sessions GROUP BY state'));
  } else if (cmd === 'outbox') console.log(JSON.stringify(store.all('SELECT id,kind,status,message_id,error,attempts,due_at,expires_at FROM outbox ORDER BY rowid DESC LIMIT 100'), null, 2));
  else if (cmd === 'events') console.log(JSON.stringify(store.all("SELECT id,status,error,attempts FROM inbox WHERE status='failed' ORDER BY rowid DESC LIMIT 100"), null, 2));
  else if (cmd === 'retry-event' && sub) {
    const row = store.get('SELECT status FROM inbox WHERE id=?', sub);
    if (row?.status !== 'failed') throw new Error('Only failed events can be retried');
    store.run("UPDATE inbox SET status='pending',attempts=0,error=NULL,due_at=? WHERE id=?", Date.now(), sub);
    console.log(`Queued ${sub}`);
  }
  else if (cmd === 'resolve' && sub && ['sent', 'retry'].includes(arg)) {
    const row = store.get('SELECT * FROM outbox WHERE id=?', sub);
    if (!row || !['uncertain', 'failed'].includes(row.status)) throw new Error('Only uncertain/failed messages can be reconciled');
    if (arg === 'sent') {
      if (!extra) throw new Error('Supply the actual Meta message id');
      store.run("UPDATE outbox SET status='sent',message_id=?,error=NULL WHERE id=?", extra, sub);
    } else store.run("UPDATE outbox SET status='pending',attempts=0,due_at=?,error=NULL WHERE id=?", Date.now(), sub);
    console.log(`Resolved ${sub}: ${arg}`);
  } else if (cmd === 'subscribe') {
    if (settings.mode !== 'live') throw new Error('subscribe requires MODE=live and Meta credentials');
    console.log(await meta.subscribe());
  } else throw new Error(help);
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { store.close(); }
