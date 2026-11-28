// Vercel entry point: the whole Express API as one serverless function
// (vercel.json routes every path here).
import { waitUntil } from '@vercel/functions';
import { initDb } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { flushLive } from '../src/services/live.js';
import { housekeepingIfDue, runHousekeeping } from '../src/housekeeping.js';

initDb();
const app = createApp({
  // Before the routes: background work must finish even though the response is sent.
  before(expressApp) {
    expressApp.use((req, res, next) => {
      res.on('finish', () => {
        // Realtime Database mirror of what this request changed (normally coalesced over 150 ms).
        waitUntil(flushLive().catch((err) => console.error('[live] flush failed', err)));
        const job = housekeepingIfDue();
        if (job) waitUntil(job);
      });
      next();
    });
    // Daily Vercel cron (vercel.json) — also callable by an external scheduler.
    expressApp.get('/api/cron/housekeeping', async (req, res) => {
      if (!process.env.CRON_SECRET || req.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: { message: 'Unauthorized' } });
      await runHousekeeping();
      res.json({ ok: true, at: new Date().toISOString(), env: config.env });
    });
  },
});

export default app;
