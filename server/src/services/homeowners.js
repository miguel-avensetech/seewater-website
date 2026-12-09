import { config } from '../config.js';
import { db, C } from '../db/index.js';
import { dayKey } from '../lib/time.js';
import { NOTIFICATION_PREF_DEFAULTS } from './notify.js';
import { activeSharedHouse } from './sharing.js';

// Fields that must never leave the server for a homeowner record.
const PRIVATE_FIELDS = ['passwordHash', 'pendingPasswordHash', 'verification', 'expoPushTokens', 'tokenVersion', 'usageLimitNotices'];

export function publicUser(user) {
  if (!user) return null;
  const out = { ...user };
  for (const f of PRIVATE_FIELDS) delete out[f];
  out.hasAppAccount = Boolean(user.passwordHash);
  out.notificationPreferences = { ...NOTIFICATION_PREF_DEFAULTS, ...user.notificationPreferences };
  out.dailyUsageLimitLiters = user.dailyUsageLimitLiters ?? null;
  return out;
}

/**
 * Ownership scope for a homeowner, always derived on the server from the
 * authenticated user — never from IDs sent by the app. It covers the homeowner's own
 * households plus, while sharing is on, the shared household (`ownHouses` excludes it).
 */
export async function ownedScope(userId) {
  const [ownHouses, shared, user] = await Promise.all([db.list(C.houses, { where: [['userId', '==', userId]] }), activeSharedHouse(), db.get(C.users, userId)]);
  // Shared units are not given to everyone: a user sees one only after linking it with its
  // activation code (users.linkedDeviceIds), so a new account starts with no device.
  const linked = new Set(user?.linkedDeviceIds ?? []);
  let houses = shared && linked.size ? [...ownHouses, shared] : ownHouses;
  if (config.demoShareAllDevices) {
    // Demo: add the households of every real unit, whoever it is assigned to.
    const all = await db.list(C.devices);
    const extra = [...new Set(all.filter((d) => d.houseId && !d.isSimulated && d.activationStatus !== 'deactivated').map((d) => d.houseId))].filter((id) => !houses.some((h) => h.id === id));
    const found = (await Promise.all(extra.map((id) => db.get(C.houses, id)))).filter(Boolean);
    houses = [...houses, ...found];
  }
  const houseIds = new Set(houses.map((h) => h.id));
  const devices = houseIds.size ? (await db.list(C.devices)).filter((d) => houseIds.has(d.houseId) && (!shared || d.houseId !== shared.id || linked.has(d.id))) : [];
  const deviceIds = new Set(devices.map((d) => d.id));
  const ownHouseIds = new Set(ownHouses.map((h) => h.id));
  // Stored data (readings, litres, alerts) is individual: a record belongs to the user
  // who was the device's active user when it was recorded (its userId). An unstamped record only counts for the active user if it was recorded after they
  // pressed "Use", so a new user of a shared unit starts with fresh data instead of
  // inheriting everyone's history. A daily summary has no per-reading times, so it counts
  // only when they were already the active user when that day began.
  const activeOn = new Map(devices.map((d) => [d.id, d.activeUserId ?? null]));
  const activeSinceOn = new Map(devices.map((d) => [d.id, d.activeSince ?? '']));
  const activeSinceIn = new Map();
  for (const d of devices.filter((x) => x.activeUserId === userId)) {
    const since = d.activeSince ?? '';
    if (!activeSinceIn.has(d.houseId) || since > activeSinceIn.get(d.houseId)) activeSinceIn.set(d.houseId, since);
  }
  const recordedAfter = (r, since) => {
    if (!since) return true;
    if (r.date) return dayKey(since) < r.date; // active before that day began
    const at = r.recordedAt ?? r.createdAt;
    return Boolean(at) && at >= since;
  };
  const ownsRecord = (r) => {
    if (!r || !houseIds.has(r.houseId)) return false;
    if (r.userId) return r.userId === userId;
    if (r.deviceId && activeOn.has(r.deviceId)) {
      const active = activeOn.get(r.deviceId);
      if (active) return active === userId && recordedAfter(r, activeSinceOn.get(r.deviceId));
    } else if (activeSinceIn.has(r.houseId)) {
      return recordedAfter(r, activeSinceIn.get(r.houseId));
    } else if (devices.some((d) => d.houseId === r.houseId && d.activeUserId)) {
      return false; // someone else is the active user of this household's units
    }
    return ownHouseIds.has(r.houseId);
  };
  return {
    userId,
    ownHouses,
    houses,
    houseIds,
    devices,
    deviceIds,
    ownsHouse: (id) => houseIds.has(id),
    ownsDevice: (id) => deviceIds.has(id),
    ownsRecord,
    // "Device offline" is about the unit, not anyone's data: every user of the unit sees it.
    // Unit alerts (offline, vibration anomaly) go to every user of the unit, from the
    // user's account creation on.
    ownsAlert: (a) =>
      Boolean(a) && (['device_offline', 'vibration_anomaly'].includes(a.alertType) ? houseIds.has(a.houseId) && (!a.deviceId || deviceIds.has(a.deviceId)) && (!user?.createdAt || (a.createdAt ?? '') >= user.createdAt) : ownsRecord(a)),
  };
}
