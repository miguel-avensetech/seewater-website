import { config } from './config.js';
import { initDb } from './db/index.js';
import { createApp } from './app.js';
import { runHousekeeping } from './housekeeping.js';
import { checkMailOnStartup } from './services/mailer.js';
import { startVibrationWatch } from './services/vibrationWatch.js';

const driver = initDb();
const app = createApp();

const server = app.listen(config.port, () => {
  console.log(`SeeWater API listening on http://localhost:${config.port} (db: ${driver.name})`);
  checkMailOnStartup();
});
const stopVibrationWatch = startVibrationWatch();

// Background housekeeping: offline detection and scheduled announcements.
const sweep = setInterval(() => runHousekeeping().catch((err) => console.error('[housekeeping] failed', err)), 60_000);

async function shutdown() {
  clearInterval(sweep);
  stopVibrationWatch();
  server.close();
  await driver.close?.();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
