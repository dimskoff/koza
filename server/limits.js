// SPDX-License-Identifier: MPL-2.0
"use strict";

// Keys are ordered by expiry: one fixed duration per request category and
// rolling counters move to the back on each hit. Never clear live entries
// to make room for a new one; reject only the new key at capacity.
function createLimits({ now = Date.now, maxKeys = 100_000 } = {}) {
  const windows = new Map();
  const bursts = new Map();
  let activeKeys = 0;

  function expireFirst(map, time, budget) {
    for (const [key, value] of map) {
      if (value.expires > time) break;
      map.delete(key);
      if (map !== bursts) activeKeys--;
      if (--budget === 0) return true;
    }
    return false;
  }

  function allow(key, maximum, duration) {
    const time = now();
    let map = windows.get(duration);
    if (!map) {
      map = new Map();
      windows.set(duration, map);
    }
    expireFirst(map, time, 16);
    const old = map.get(key);
    if (old && old.expires > time) {
      if (old.count >= maximum) return false;
      old.count++;
    } else {
      if (!old && activeKeys >= maxKeys) return false;
      if (old) map.delete(key);
      else activeKeys++;
      map.set(key, { count: 1, expires: time + duration });
    }
    return true;
  }

  // Bucket by whole seconds, not requests. A busy link/IP retains at most
  // 60 counts and the current total, not a growing array per visitor.
  function hit(key) {
    const time = now();
    const second = Math.floor(time / 1000);
    expireFirst(bursts, time, 16);
    let entry = bursts.get(key);
    if (!entry) {
      if (bursts.size >= maxKeys) return null;
      entry = { buckets: [], count: 0 };
    }
    const buckets = entry.buckets;
    while (buckets.length && buckets[0].second <= second - 60) {
      entry.count -= buckets.shift().count;
    }
    const current = buckets.at(-1);
    if (current?.second === second) current.count++;
    else buckets.push({ second, count: 1 });
    entry.expires = (second + 60) * 1000;
    entry.count++;
    bursts.delete(key);
    bursts.set(key, entry);
    return entry.count;
  }

  function sweep() {
    const time = now();
    let more = expireFirst(bursts, time, 1024);
    for (const map of windows.values()) more = expireFirst(map, time, 1024) || more;
    return more;
  }

  return { allow, hit, sweep };
}

// scrypt competes with filesystem I/O on libuv's worker pool. Hold the slot
// across await and transfer it directly to the oldest queued request.
function createWorkQueue({ concurrency = 2, backlog = 24, busy }) {
  const waiters = [];
  let running = 0;
  return async function run(task) {
    if (running < concurrency) running++;
    else {
      if (waiters.length >= backlog) throw busy();
      await new Promise((resolve) => waiters.push(resolve));
    }
    try {
      return await task();
    } finally {
      if (waiters.length) waiters.shift()();
      else running--;
    }
  };
}

module.exports = { createLimits, createWorkQueue };
