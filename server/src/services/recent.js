// Recent documents kept in memory and topped up with only what is new.
//
// Home and Monitoring are polled every 15 s by every signed-in phone and need hours of
// readings. Re-reading them from Firestore on each poll costs hundreds of reads per
// request and exhausts the free plan (50k/day) within minutes, so they are loaded once
// and then only documents newer than the last one seen are fetched — at most once per
// REFRESH_MS, whatever the number of users.

import { db, C } from '../db/index.js';

const REFRESH_MS = process.env.NODE_ENV === 'test' ? 0 : 10000;
const OVERLAP_MS = 2 * 60000; // re-read a little, for documents written out of order
// Documents can be removed or reassigned elsewhere, so start over now and then.
const RELOAD_MS = 60 * 60000;

function recentCache(collection, timeField, initialLimit) {
  let docs = new Map();
  let from = null; // start of the window held (null = newest `initialLimit` docs)
  let loadedAt = 0;
  let checkedAt = 0;
  let queue = Promise.resolve();

  async function refresh(since) {
    const now = Date.now();
    const full = !loadedAt || now - loadedAt > RELOAD_MS || (since && from && since < from);
    if (!full && now - checkedAt < REFRESH_MS) return;
    if (full) {
      const rows = since
        ? await db.list(collection, { where: [[timeField, '>=', since]], orderBy: [timeField, 'asc'] })
        : await db.list(collection, { orderBy: [timeField, 'desc'], limit: initialLimit });
      docs = new Map(rows.map((r) => [r.id, r]));
      from = since ?? null;
      loadedAt = now;
    } else {
      let last = '';
      for (const d of docs.values()) if (d[timeField] > last) last = d[timeField];
      const start = last ? new Date(Math.min(Date.parse(last), checkedAt) - OVERLAP_MS).toISOString() : from ?? new Date(loadedAt - OVERLAP_MS).toISOString();
      for (const r of await db.list(collection, { where: [[timeField, '>=', start]], orderBy: [timeField, 'asc'] })) docs.set(r.id, r);
    }
    checkedAt = now;
    if (!since) {
      const newest = [...docs.values()].sort((a, b) => b[timeField].localeCompare(a[timeField])).slice(0, initialLimit);
      docs = new Map(newest.map((r) => [r.id, r]));
    } else if (docs.size > 20000) {
      loadedAt = 0; // far beyond normal use: reload just the requested window next time
    }
  }

  return async (since) => {
    const run = queue.then(() => refresh(since));
    queue = run.catch(() => {});
    await run;
    const rows = [...docs.values()].sort((a, b) => a[timeField].localeCompare(b[timeField]));
    return since ? rows.filter((r) => r[timeField] >= since) : rows;
  };
}

/** Sensor readings since an ISO time, oldest first. */
export const recentReadings = recentCache(C.sensorReadings, 'recordedAt');
/** The newest device log entries, newest first. */
const logs = recentCache(C.deviceLogs, 'loggedAt', 200);
export const recentDeviceLogs = async () => (await logs()).reverse();
