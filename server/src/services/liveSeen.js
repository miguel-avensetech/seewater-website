// "Online" = talking to Firebase. Units write to the Realtime Database every 10 s on their
// own — activated ones to live/devices/{id} (liveAt), ones without an activation code to
// live/units/{MAC} (anonymous sign-in, liveAtMs) — so a unit counts as online while
// those writes are fresh, even if the SeeWater server never heard from it.
// The two nodes are read at most once per CACHE_MS and kept in memory, so connection
// status stays a cheap synchronous check (deviceStatus.connectionStatus).

import { config } from '../config.js';
import { adminDatabase } from '../lib/firebaseAdmin.js';

const CACHE_MS = 10000;
const enabled = () => config.dbDriver === 'firestore' && process.env.LIVE_SYNC !== 'false';

let deviceSeen = new Map(); // deviceId -> ms of the device's last own write
let units = {}; // MAC without colons -> live/units entry
let loadedAt = 0;
let loading = null;

export const macKey = (mac) => (mac ? String(mac).replace(/:/g, '').toUpperCase() : null);

/** Refreshes the cache if it is older than CACHE_MS. Never throws. */
export function refreshLiveSeen() {
  if (!enabled() || Date.now() - loadedAt < CACHE_MS) return Promise.resolve();
  loading ??= (async () => {
    try {
      const db = adminDatabase();
      const [devices, unitSnap] = await Promise.all([db.ref('live/devices').get(), db.ref('live/units').get()]);
      deviceSeen = new Map(Object.entries(devices.val() ?? {}).map(([id, d]) => [id, Date.parse(d?.liveAt ?? '') || 0]));
      units = unitSnap.val() ?? {};
      loadedAt = Date.now();
    } catch (err) {
      console.error('[live] could not read last-seen times', err.message);
    } finally {
      loading = null;
    }
  })();
  return loading;
}

/** Express middleware: fresh last-seen times for the request's status checks. */
export const withLiveSeen = (_req, _res, next) => refreshLiveSeen().then(() => next(), next);

/** The live/units entry of a device's board (matched by MAC), if it has reported. */
export function unitFor(device) {
  const key = macKey(device?.macAddress);
  return key ? units[key] ?? null : null;
}

/** Last time (ms) the device's board wrote to Firebase by itself; 0 if never. */
export function firebaseSeenAt(device) {
  return Math.max(deviceSeen.get(device.id) ?? 0, Number(unitFor(device)?.liveAtMs) || 0);
}
