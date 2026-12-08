import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyPace, observe, recordSend, nextSendAt, PACE, HOUR } from '../src/pacer.js';

// Simulated Meta: each of our sends adds `cost`% for one hour, on top of `base`% from other traffic.
function simulate({ cost, base = 10, comments, spreadMin, hours = 8 }) {
  const arrivals = Array.from({ length: comments }, (_, i) => Math.floor(i * spreadMin * 60000 / comments));
  let pace = emptyPace(), peak = 0, next = 0; const sends = [], waits = [];
  const usage = t => base + sends.filter(s => t - s < HOUR).length * cost;
  pace = observe(pace, { at: 0, pct: usage(0) });
  for (let t = 1000; t < hours * HOUR && next < comments; t += 1000) {
    if (arrivals[next] <= t && t >= nextSendAt(pace, t)) {
      sends.push(t); pace = recordSend(pace, t);
      peak = Math.max(peak, usage(t));
      pace = observe(pace, { at: t, pct: usage(t) });
      waits.push(t - arrivals[next]); next++;
    }
  }
  return { peak, served: next, waits };
}

test('quiet traffic sends at once', () => {
  const pace = observe(emptyPace(), { at: 0, pct: 20 });
  assert.equal(nextSendAt(pace, 1000), 1000);
});

test('a viral burst stays under the limit; early commenters are served at once', () => {
  for (const cost of [0.3, 1, 1.5, 3]) {
    const r = simulate({ cost, comments: 400, spreadMin: 30 });
    assert.ok(r.peak < 95, `cost ${cost}: peak ${r.peak}`);
    assert.ok(r.waits.slice(0, 10).every(w => w <= 2000), `cost ${cost}: first waits ${r.waits.slice(0, 10)}`);
    const capacity = Math.floor((PACE.target - 10) / cost);
    assert.ok(r.served >= Math.min(400, capacity * 7), `cost ${cost}: served ${r.served}, capacity ${capacity}/h`);
  }
});

test('the per-send cost is learned from readings', () => {
  let pace = observe(emptyPace(), { at: 0, pct: 10 });
  for (let i = 1; i <= 20; i++) { pace = recordSend(pace, i * 1000); pace = observe(pace, { at: i * 1000, pct: 10 + i * 3 }); }
  assert.ok(Math.abs(pace.cost - 3) < 0.2, `cost ${pace.cost}`);
});

test('over target, the wait is a short check that grows with usage, never an hour', () => {
  for (const [pct, wait] of [[82, 67500], [87, 135000], [92, 1200000]]) {
    const pace = { cost: 1.5, sends: [1, 2, 3], reading: { at: 10, pct } };
    assert.equal(nextSendAt(pace, 20), 10 + wait, `${pct}%`);
  }
  const low = observe(emptyPace(), { at: 0, pct: 50 });
  assert.equal(nextSendAt(low, 5), 5, 'under target: no wait');
});
