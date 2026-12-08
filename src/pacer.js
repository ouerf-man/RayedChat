// Adaptive Instagram send pacing from Meta's X-App-Usage (highest of call_count / total_time / total_cputime, in %).
// Meta throttles the app (error code 4) when usage of its rolling one-hour budget reaches 100%.
//
// Model: usage(t) ~= base + cost * (our sends in the hour before t), where base is everything else the app does
// (reading comments, follower checks) and cost is the % one send adds. Both are re-estimated from every reading.
// Rule: send now if one more send keeps the estimate at or under TARGET, else wait until enough of our own sends
// are older than an hour. So a quiet account sends at once, a viral post sends in a burst up to the budget and
// then one send each time an old one ages out. The queue stays oldest first.
export const HOUR = 3600000;
export const PACE = { target: 80, defaultCost: 1.5, minCost: 0.2, maxCost: 10, recheckMs: 60000 };

export const emptyPace = () => ({ sends: [], cost: PACE.defaultCost, reading: null });

// A new reading { at, pct } arrives with each Meta response. Learn the per-send cost from the change since the last one.
export function observe(pace, reading) {
  const prev = pace.reading;
  let cost = pace.cost;
  if (prev && reading.at > prev.at) {
    const added = pace.sends.filter(s => s > prev.at && s <= reading.at).length;
    const aged = pace.sends.filter(s => s > prev.at - HOUR && s <= reading.at - HOUR).length;
    if (added >= 1) {
      const sample = (reading.pct - prev.pct + aged * cost) / added;
      cost = Math.min(PACE.maxCost, Math.max(PACE.minCost, 0.7 * cost + 0.3 * sample));
    }
  }
  return { ...pace, cost, reading };
}

export function recordSend(pace, at) {
  return { ...pace, sends: [...pace.sends.filter(s => s > at - HOUR), at] };
}

// Earliest time the next send keeps estimated usage <= target.
export function nextSendAt(pace, now) {
  if (!pace.reading) return now;
  const live = pace.sends.filter(s => s > now - HOUR).sort((a, b) => a - b);
  const ownAtReading = pace.sends.filter(s => s > pace.reading.at - HOUR && s <= pace.reading.at).length;
  const base = Math.max(0, pace.reading.pct - ownAtReading * pace.cost);
  const over = base + (live.length + 1) * pace.cost - PACE.target;
  if (over <= 0) return now;
  // Over target. Other traffic (base) also ages out, but only a fresh reading shows it, and readings come with
  // sends. So send again after a short check interval that grows with usage, or sooner if our own sends age out.
  const k = Math.ceil(over / pace.cost);
  const agedOut = k <= live.length ? live[k - 1] + HOUR + 1000 : Infinity;
  const pct = pace.reading.pct;
  // Steady pace that holds usage level: one send per (hour * cost / target). Never faster than that once over target.
  const steady = HOUR * pace.cost / PACE.target;
  // Near the limit: wait for our own sends to age out; only probe if nothing has given a reading for 20 min.
  const check = pct + pace.cost >= 90 ? 1200000 : Math.max(steady * (pct >= 85 ? 2 : 1), pct >= 85 ? 120000 : 60000);
  return Math.max(now, Math.min(agedOut, pace.reading.at + check));
}
