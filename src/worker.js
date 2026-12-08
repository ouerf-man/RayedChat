import { setTimeout as sleep } from 'node:timers/promises';
import { config } from './config.js';
import { Store } from './store.js';
import { Engine, WorkerLease } from './engine.js';
import { MetaClient, MockMeta } from './meta.js';

const settings = config();
const store = new Store(settings.dbPath, settings.mode, settings.accountId);
const meta = settings.mode === 'live' ? new MetaClient(settings) : new MockMeta();
const engine = new Engine(store, meta);
const lease = new WorkerLease(store);
let stopped = false;
process.on('SIGINT', () => { stopped = true; });
process.on('SIGTERM', () => { stopped = true; });
try {
  lease.acquire();
  console.log(`Worker running in ${settings.mode} mode. ${settings.mode === 'mock' ? 'No messages will reach Instagram.' : 'Matching campaigns send automatically through Meta.'}`);
  while (!stopped) {
    lease.acquire();
    // Drain a bounded batch of inbound events (including STOP) before sending.
    for (let i = 0; i < 25 && !stopped; i++) {
      lease.acquire();
      if (!await engine.processInbox()) break;
    }
    lease.acquire();
    if (!stopped) await engine.dispatchOne();
    if (!stopped) await sleep(settings.sendIntervalMs);
  }
} finally { lease.release(); store.close(); }
