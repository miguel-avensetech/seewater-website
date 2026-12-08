import { config } from '../config.js';
import { db, C } from '../db/index.js';
import { logDevice, logSystem } from './activity.js';
import { getSettings } from './settings.js';
import { notifyHousehold } from './notify.js';
import { nowIso } from '../lib/time.js';
import { firebaseSeenAt } from './liveSeen.js';

// Derived from the last contact so the UI never shows a stale "online". Contact is either
// the server (lastOnline) or the board writing to Firebase by itself (services/liveSeen.js)
// — the latter also counts for a unit that has no activation code yet.
export function connectionStatus(device, now = Date.now()) {
  if (device.activationStatus === 'deactivated') return 'not_activated';
  const seen = Math.max(device.activationStatus === 'activated' ? Date.parse(device.lastOnline ?? '') || 0 : 0, firebaseSeenAt(device));
  const online = seen > 0 && (now - seen) / 60000 <= config.deviceOnlineWindowMinutes;
  if (device.activationStatus !== 'activated') return online ? 'online' : 'not_activated';
  if (!seen) return 'never_connected';
  return online ? 'online' : 'offline';
}

/** Last contact through the server or Firebase, as ISO (null if never). */
export function lastSeenIso(device) {
  const seen = Math.max(Date.parse(device.lastOnline ?? '') || 0, firebaseSeenAt(device));
  return seen ? new Date(seen).toISOString() : null;
}

export function withStatus(device) {
  const { deviceKeyHash, ...safe } = device;
  return { ...safe, connectionStatus: connectionStatus(device), lastOnline: lastSeenIso(device) };
}

// Periodic sweep: records a connectivity event when an online device stops reporting.
export async function sweepOfflineDevices() {
  const devices = await db.list(C.devices, { where: [['connectionStatus', '==', 'online']] });
  const settings = await getSettings();
  for (const device of devices) {
    if (connectionStatus(device) !== 'offline') continue;
    await db.update(C.devices, device.id, { connectionStatus: 'offline' });
    await db.create(C.deviceStatusHistory, { deviceId: device.id, status: 'offline', recordedAt: nowIso() });
    const source = device.isSimulated ? 'simulated' : 'device';
    await logDevice({ deviceId: device.id, eventType: 'disconnected', description: `${device.deviceName} stopped reporting`, status: 'warning', source });
    await logSystem({ category: 'connectivity', action: 'device_offline', description: `${device.deviceName} went offline`, status: 'warning', deviceId: device.id, houseId: device.houseId, source });
    if (settings.deviceOfflineAlertsEnabled) {
      await notifyHousehold(device.houseId, {
        title: 'SeeWater device offline',
        message: `${device.deviceName} has stopped reporting. Water monitoring and leak detection are paused until it reconnects. Check its power and Wi-Fi.`,
        notificationType: 'device_offline',
      });
      await db.create(C.alerts, {
        sensorId: null,
        deviceId: device.id,
        houseId: device.houseId,
        alertType: 'device_offline',
        possibleLeakArea: null,
        severityLevel: 'warning',
        description: `${device.deviceName} has not reported for over ${config.deviceOnlineWindowMinutes} minutes.`,
        alertStatus: 'open',
        source,
        createdAt: nowIso(),
      });
    }
  }
}
