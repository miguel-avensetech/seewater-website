// Live state in Firebase Realtime Database.
//
//   /live/devices/{deviceId}  current status, latest readings and valve state
//   /live/alerts/{alertId}    alerts that are open or acknowledged (removed on resolve)
//
// Firestore stays the system of record (history, relationships, audit); this is a
// small, always-current mirror written only by the API (Admin SDK) after it has
// validated the device and the payload. Browsers and apps can only read it, as
// allowed by firebase/database.rules.json. Mirroring is best-effort: a Realtime
// Database outage never blocks ingestion or admin actions.

import { config } from '../config.js';
// C from collections.js directly: db/index.js imports this module (cycle-safe).
import { C } from '../db/collections.js';
import { db } from '../db/index.js';
import { adminDatabase } from '../lib/firebaseAdmin.js';
import { connectionStatus } from './deviceStatus.js';
import { primarySensor } from '../lib/sensors.js';
import { buildDeviceConfig } from './deviceConfig.js';
import { macKey, refreshLiveSeen } from './liveSeen.js';

const enabled = () => config.dbDriver === 'firestore' && process.env.LIVE_SYNC !== 'false';

// RTDB key of a piezo's live entry: its code (Piezo-A) — Firebase keys can't contain . # $ [ ] /
const piezoKey = (s) => String(s.sensorCode || s.id).replace(/[.#$[\]/]/g, '_');
const piezoKeys = new Map(); // sensorId -> key, filled by syncLiveDevice / first lookup
async function keyForSensor(sensorId) {
  if (!piezoKeys.has(sensorId)) {
    const s = await db.get(C.sensors, sensorId);
    piezoKeys.set(sensorId, s ? piezoKey(s) : sensorId);
  }
  return piezoKeys.get(sensorId);
}

async function write(path, value) {
  if (!enabled()) return;
  try {
    const ref = adminDatabase().ref(path);
    if (value === null) await ref.remove();
    else await ref.set(value);
  } catch (err) {
    console.error('[live] write failed', path, err.message);
  }
}

// Rebuilds /live/devices/{id} from Firestore (device, sensors, valve, owner).
export async function syncLiveDevice(deviceId) {
  if (!enabled() || !deviceId) return;
  const device = await db.get(C.devices, deviceId);
  if (!device) return write(`live/devices/${deviceId}`, null);

  const [sensors, valves, house] = await Promise.all([
    db.list(C.sensors, { where: [['deviceId', '==', deviceId]] }),
    db.list(C.valves, { where: [['deviceId', '==', deviceId]] }),
    device.houseId ? db.get(C.houses, device.houseId) : null,
  ]);
  const flow = primarySensor(sensors, 'flow');
  const vib = primarySensor(sensors, 'vibration', device.activePiezoSensorId);
  // One entry per piezo, keyed by its code (live/devices/{id}/piezos/Piezo-A), so each
  // piezo has its own storage and sensors never share a value.
  const piezos = Object.fromEntries(
    sensors
      .filter((s) => s.sensorType === 'vibration')
      .map((s) => [piezoKey(s), { sensorId: s.id, sensorCode: s.sensorCode ?? null, location: s.sensorLocation, active: s.id === vib?.id, level: s.lastVibrationLevel ?? null, readingAt: s.lastReadingAt ?? null }]),
  );
  for (const s of sensors) if (s.sensorType === 'vibration') piezoKeys.set(s.id, piezoKey(s));
  const valve = valves[0];

  // Missing values are null (never 0): "no data yet" is not "no flow".
  await write(`live/devices/${deviceId}`, {
    deviceName: device.deviceName,
    macKey: macKey(device.macAddress),
    houseId: device.houseId ?? null,
    ownerId: house?.userId ?? null,
    connectionStatus: connectionStatus(device),
    lastOnline: device.lastOnline ?? null,
    signalStrength: device.signalStrength ?? null,
    isSimulated: Boolean(device.isSimulated),
    flowRate: flow?.lastFlowRate ?? null,
    flowReadingAt: flow?.lastReadingAt ?? null,
    vibrationSensorId: vib?.id ?? null,
    piezos,
    vibrationLevel: vib?.lastVibrationLevel ?? null,
    vibrationReadingAt: vib?.lastReadingAt ?? null,
    valve: valve
      ? {
          id: valve.id,
          status: valve.status ?? 'unknown',
          commandStatus: valve.commandStatus ?? 'none',
          requestedState: valve.requestedState ?? null,
          positionConfirmed: Boolean(valve.positionConfirmed),
          updatedAt: valve.lastUpdated ?? null,
        }
      : null,
    // Read by the device itself (direct RTDB link): when configVersion or the valve
    // command changes, the ESP32 fetches GET /api/device-api/commands right away.
    control: {
      configVersion: buildDeviceConfig(sensors, device).version,
      valveCommand: valve?.commandStatus === 'pending' && valve.commandId ? { valveId: valve.id, commandId: valve.commandId, state: valve.requestedState ?? null } : null,
      active: device.activationStatus === 'activated',
    },
    updatedAt: new Date().toISOString(),
  });
}

// Fast path (every ~3 s from the ESP32): updates only the live fields in the Realtime
// Database. Nothing is written to Firestore here; the device still sends its regular
// /readings every 15 s for history, calibration and alerts.
export async function pushLiveReading(deviceId, { sensorId, vibrationLevel, flowRate }, activePiezoSensorId = null) {
  if (!enabled()) return;
  // Live vibration for a piezo that isn't the active one is ignored (sensors never mix).
  if (activePiezoSensorId && sensorId && sensorId !== activePiezoSensorId) vibrationLevel = null;
  const at = new Date().toISOString();
  const patch = { liveAt: at, updatedAt: at };
  if (vibrationLevel != null) {
    Object.assign(patch, { vibrationLevel, vibrationReadingAt: at, ...(sensorId && { vibrationSensorId: sensorId }) });
    if (sensorId) {
      const key = await keyForSensor(sensorId);
      Object.assign(patch, { [`piezos/${key}/level`]: vibrationLevel, [`piezos/${key}/readingAt`]: at, [`piezos/${key}/sensorId`]: sensorId });
    }
  }
  if (flowRate != null) Object.assign(patch, { flowRate, flowReadingAt: at });
  try {
    await adminDatabase().ref(`live/devices/${deviceId}`).update(patch);
  } catch (err) {
    console.error('[live] push failed', deviceId, err.message);
  }
}

// A board without an activation code reports to live/units/{MAC} instead: its newer
// values are merged in, and connectionStatus is worked out fresh from the last write.
export async function readLiveDevice(deviceId) {
  if (!enabled()) return null;
  const d = (await adminDatabase().ref(`live/devices/${deviceId}`).get()).val();
  if (!d) return null;
  const unit = d.macKey ? (await adminDatabase().ref(`live/units/${d.macKey}`).get()).val() : null;
  const unitAt = Number(unit?.liveAtMs) || 0;
  const out = { ...d };
  if (unit && unitAt > (Date.parse(d.vibrationReadingAt ?? '') || 0) && unit.vibrationLevel != null) {
    out.vibrationLevel = unit.vibrationLevel;
    out.vibrationReadingAt = new Date(unitAt).toISOString();
  }
  if (unit && unitAt > (Date.parse(d.flowReadingAt ?? '') || 0) && unit.flowRate != null) {
    out.flowRate = unit.flowRate;
    out.flowReadingAt = new Date(unitAt).toISOString();
  }
  // Before activation the board reports the relay state the Uno confirmed.
  if (unit?.valveState && out.valve && !(Date.parse(out.valve.updatedAt ?? '') > unitAt)) {
    out.valve = { ...out.valve, status: unit.valveState, updatedAt: new Date(unitAt).toISOString() };
  }
  const seen = Math.max(Date.parse(d.liveAt ?? '') || 0, Date.parse(d.lastOnline ?? '') || 0, unitAt);
  if (seen && Date.now() - seen <= config.deviceOnlineWindowMinutes * 60000) out.connectionStatus = 'online';
  return out;
}

export async function syncLiveAlert(alertId) {
  if (!enabled() || !alertId) return;
  const alert = await db.get(C.alerts, alertId);
  if (!alert || alert.alertStatus === 'resolved') return write(`live/alerts/${alertId}`, null);
  const house = alert.houseId ? await db.get(C.houses, alert.houseId) : null;
  await write(`live/alerts/${alertId}`, {
    alertType: alert.alertType,
    severityLevel: alert.severityLevel,
    alertStatus: alert.alertStatus,
    deviceId: alert.deviceId ?? null,
    houseId: alert.houseId ?? null,
    ownerId: house?.userId ?? null,
    createdAt: alert.createdAt,
    source: alert.source ?? 'device',
  });
}

// Full rebuild (npm run sync-live) — e.g. after restoring data.
export async function rebuildLive() {
  if (!enabled()) throw new Error('Live sync requires DB_DRIVER=firestore.');
  await refreshLiveSeen();
  await adminDatabase().ref('live/devices').remove();
  await adminDatabase().ref('live/alerts').remove();
  const [devices, alerts] = await Promise.all([db.list(C.devices), db.list(C.alerts, { where: [['alertStatus', 'in', ['open', 'acknowledged']]] })]);
  for (const d of devices) await syncLiveDevice(d.id);
  for (const a of alerts) await syncLiveAlert(a.id);
  return { devices: devices.length, alerts: alerts.length };
}

// ── Write hooks ─────────────────────────────────────────────────────────────
// The database layer calls noteWrite() after every write; affected live nodes are
// re-synced once per burst (coalesced over 150 ms).
const pendingDevices = new Set();
const pendingAlerts = new Set();
let timer = null;

export function noteWrite(collection, doc) {
  if (!enabled() || !doc) return;
  if (collection === C.devices) pendingDevices.add(doc.id);
  else if ((collection === C.sensors || collection === C.valves) && doc.deviceId) pendingDevices.add(doc.deviceId);
  else if (collection === C.alerts) pendingAlerts.add(doc.id);
  else return;
  timer ??= setTimeout(flushLive, 150);
}

export async function flushLive() {
  clearTimeout(timer);
  timer = null;
  const devices = [...pendingDevices];
  const alerts = [...pendingAlerts];
  pendingDevices.clear();
  pendingAlerts.clear();
  await Promise.all([...devices.map(syncLiveDevice), ...alerts.map(syncLiveAlert)]);
}

const WATCHED = new Set([C.devices, C.sensors, C.valves, C.alerts]);

// Wraps a database driver so writes to watched collections update the live mirror.
export function withLiveSync(driver) {
  return {
    ...driver,
    async create(collection, doc, id) {
      const out = await driver.create(collection, doc, id);
      if (WATCHED.has(collection)) noteWrite(collection, out);
      return out;
    },
    async set(collection, id, doc) {
      const out = await driver.set(collection, id, doc);
      if (WATCHED.has(collection)) noteWrite(collection, out);
      return out;
    },
    async update(collection, id, patch) {
      const out = await driver.update(collection, id, patch);
      if (WATCHED.has(collection)) noteWrite(collection, out);
      return out;
    },
    async updateIf(collection, id, ok, patch) {
      const out = await driver.updateIf(collection, id, ok, patch);
      if (out && WATCHED.has(collection)) noteWrite(collection, out);
      return out;
    },
    async remove(collection, id) {
      const before = WATCHED.has(collection) ? await driver.get(collection, id) : null;
      const out = await driver.remove(collection, id);
      if (before) noteWrite(collection, before);
      return out;
    },
  };
}
