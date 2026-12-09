// Vibration anomaly: a piezo whose live level stays in the red (above its limit) for
// ANOMALY_SECONDS without a break raises one "vibration_anomaly" alert, notifies every user
// linked to that unit (in-app + push), and is written to live/devices/{id}/anomaly so the
// app's 2 s live poll can pop it up at once.
//
// The units write their live piezo level to the Realtime Database about every 2 s; readings
// reach the server only in batches, so the 10-second rule runs on the live feed. It needs a
// long-running server (the local API): it is not started in serverless deployments.

import { config } from '../config.js';
import { db, C } from '../db/index.js';
import { adminDatabase } from '../lib/firebaseAdmin.js';
import { nowIso } from '../lib/time.js';
import { logSystem } from './activity.js';
import { notifyUser } from './notify.js';
import { getVibrationBaseline, vibrationLimit } from './thresholds.js';

export const ANOMALY_SECONDS = 10;
const MAX_GAP_MS = 8000; // a longer silence between red levels starts the count again
const LIMIT_CACHE_MS = 30000;

const episodes = new Map(); // sensorId -> { redSince, lastRedAt, alerted }
const limits = new Map(); // sensorId -> { limit, at }

async function limitFor(sensorId) {
  const hit = limits.get(sensorId);
  if (hit && Date.now() - hit.at < LIMIT_CACHE_MS) return hit.limit;
  const limit = vibrationLimit(await getVibrationBaseline(sensorId));
  limits.set(sensorId, { limit, at: Date.now() });
  return limit;
}

/** Users who linked this unit with its activation code. */
async function linkedUsers(device) {
  const users = (await db.list(C.users, { where: [['status', '==', 'active']] })).filter((u) => u.passwordHash);
  return users.filter((u) => (u.linkedDeviceIds ?? []).includes(device.id) || (device.houseId && u.id === device.linkedUserId));
}

async function raiseAnomaly({ device, sensorId, sensorCode, level, limit, seconds }) {
  const sensor = await db.get(C.sensors, sensorId);
  const name = sensorCode ?? sensor?.sensorCode ?? 'Piezo';
  const description = `${name} vibration has stayed in the red for ${seconds} seconds (level ${level}, limit ${limit}). Check the pipes near ${sensor?.sensorLocation ?? name}.`;
  const alert = await db.create(C.alerts, {
    sensorId,
    deviceId: device.id,
    houseId: device.houseId ?? null,
    userId: null, // about the unit: every user linked to it sees it
    alertType: 'vibration_anomaly',
    possibleLeakArea: sensor?.sensorLocation ?? null,
    severityLevel: 'critical',
    description,
    alertStatus: 'open',
    metrics: { vibrationLevel: level, vibrationLimit: limit, redSeconds: seconds },
    source: 'device',
    createdAt: nowIso(),
  });
  await logSystem({ category: 'possible_leak', action: 'vibration_anomaly_detected', description, status: 'critical', deviceId: device.id, houseId: device.houseId, source: 'device' });
  const notice = { alertId: alert.id, title: `Vibration anomaly — ${name}`, message: description, notificationType: 'vibration_anomaly' };
  await Promise.all((await linkedUsers(device)).map((u) => notifyUser(u.id, notice)));
  return alert;
}

/**
 * One live piezo level. Returns the alert when this level completes a red streak of
 * ANOMALY_SECONDS, else null. `now` is the server's clock (unit clocks may be off).
 */
export async function observePiezo({ deviceId, sensorId, sensorCode, level, now = Date.now() }) {
  if (!sensorId || level == null) return null;
  const limit = await limitFor(sensorId);
  const red = limit != null && level > limit;
  let ep = episodes.get(sensorId);
  if (!red) {
    episodes.delete(sensorId);
    return null;
  }
  if (!ep || now - ep.lastRedAt > MAX_GAP_MS) ep = { redSince: now, lastRedAt: now, alerted: false };
  ep.lastRedAt = now;
  episodes.set(sensorId, ep);
  const seconds = Math.floor((now - ep.redSince) / 1000);
  if (ep.alerted || seconds < ANOMALY_SECONDS) return null;
  ep.alerted = true; // one alert per red streak
  const device = await db.get(C.devices, deviceId);
  if (!device || device.activationStatus === 'deactivated') return null;
  const alert = await raiseAnomaly({ device, sensorId, sensorCode, level, limit, seconds });
  if (enabled()) {
    try {
      await adminDatabase().ref(`live/devices/${deviceId}/anomaly`).set({ alertId: alert.id, sensorId, sensorCode: sensorCode ?? null, level, limit, seconds, at: alert.createdAt });
    } catch (err) {
      console.error('[vibration] could not publish anomaly', err.message); // the alert and notifications stand
    }
  }
  return alert;
}

/** Test hook. */
export function resetVibrationWatch() {
  episodes.clear();
  limits.clear();
}

const enabled = () => config.dbDriver === 'firestore' && process.env.LIVE_SYNC !== 'false';

/** Listens to live/devices and feeds every piezo level to observePiezo. */
export function startVibrationWatch() {
  if (!enabled()) return () => {};
  const ref = adminDatabase().ref('live/devices');
  const onDevice = (snap) => {
    const d = snap.val() ?? {};
    const piezos = d.piezos ? Object.values(d.piezos) : d.vibrationSensorId ? [{ sensorId: d.vibrationSensorId, level: d.vibrationLevel }] : [];
    for (const p of piezos) {
      if (p?.active === false) continue;
      observePiezo({ deviceId: snap.key, sensorId: p.sensorId, sensorCode: p.sensorCode, level: p.level }).catch((err) => console.error('[vibration] check failed', err.message));
    }
  };
  ref.on('child_added', onDevice);
  ref.on('child_changed', onDevice);
  console.log(`[vibration] watching live piezo levels (anomaly after ${ANOMALY_SECONDS} s in the red)`);
  return () => ref.off();
}
