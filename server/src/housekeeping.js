// Periodic jobs: mark silent devices offline (alerts + notifications) and publish
// scheduled announcements. A long-running server (npm run dev / start) runs them every
// 60 s; on Vercel they run at most once a minute after requests (devices report every
// 60 s, so that's continuous while any unit is online) and from the daily Vercel cron.
import { sweepOfflineDevices } from './services/deviceStatus.js';
import { refreshLiveSeen } from './services/liveSeen.js';
import { promoteScheduled } from './routes/announcements.js';

let lastRun = 0;
let running = null;

export async function runHousekeeping() {
  lastRun = Date.now();
  await refreshLiveSeen();
  await sweepOfflineDevices();
  await promoteScheduled();
}

/** Runs housekeeping if it hasn't run in the last minute (in this instance). */
export function housekeepingIfDue() {
  if (running || Date.now() - lastRun < 60_000) return null;
  running = runHousekeeping()
    .catch((err) => console.error('[housekeeping] failed', err))
    .finally(() => {
      running = null;
    });
  return running;
}
