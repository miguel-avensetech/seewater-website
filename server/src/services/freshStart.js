// Deleting a homeowner with a "fresh start" for their sensors.
//
// The homeowner's account, households and notifications are removed, and every device
// that was assigned to them is released back to MCWD as if it were new:
//   • unassigned from the household and unlinked from the app account
//   • its sensors and valve keep their ids and calibration (the ESP32 keeps streaming
//     to the same sensors, no re-flashing), but lose the household link and last values
//   • open alerts and pending valve commands are closed
//   • the device's activation code works again for the next homeowner's app link (same
//     code on the label); a device that has no code gets a new one
// Readings, usage summaries and audit logs are kept for the record, but they belong to
// the deleted household, so the next owner never sees them.

import { config } from '../config.js';
import { db, C } from '../db/index.js';
import { nowIso } from '../lib/time.js';
import { forgetDevice } from '../middleware/deviceAuth.js';
import { logDevice } from './activity.js';
import { issueActivationCode } from './activationCodes.js';

const CLEARED_SENSOR_VALUES = { houseId: null, lastFlowRate: null, lastVibrationLevel: null, lastReadingAt: null };

async function reopenAppLinkCode(device, admin) {
  const codes = await db.list(C.activationCodes, { where: [['deviceId', '==', device.id]] });
  const latest = codes.filter((c) => c.status !== 'revoked').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  const expiresAt = new Date(Date.now() + config.activationCodeDays * 86400000).toISOString();
  if (latest) {
    await db.update(C.activationCodes, latest.id, { status: 'active', homeownerLinkedAt: null, activatedBy: null, expiresAt, reopenedAt: nowIso() });
    return latest.id;
  }
  const fresh = await issueActivationCode(device.id, admin);
  // The ESP32 is already activated, so this code is only needed for the app link.
  if (device.activationStatus === 'activated') await db.update(C.activationCodes, fresh.id, { hardwareActivatedAt: nowIso() });
  return fresh.id;
}

export async function releaseDevice(device, { admin, reason }) {
  const [sensors, valves, alerts] = await Promise.all([
    db.list(C.sensors, { where: [['deviceId', '==', device.id]] }),
    db.list(C.valves, { where: [['deviceId', '==', device.id]] }),
    db.list(C.alerts, { where: [['deviceId', '==', device.id]] }),
  ]);
  for (const s of sensors) await db.update(C.sensors, s.id, CLEARED_SENSOR_VALUES);
  for (const v of valves) {
    await db.update(C.valves, v.id, { houseId: null, ...(v.commandStatus === 'pending' && { commandStatus: 'failed', failureReason: 'Cancelled: the homeowner was deleted', lastUpdated: nowIso() }) });
  }
  for (const a of alerts) {
    if (a.alertStatus !== 'resolved') {
      await db.update(C.alerts, a.id, { alertStatus: 'resolved', resolvedAt: nowIso(), resolvedBy: admin?.id ?? null, resolutionNote: reason });
    }
  }
  await db.update(C.devices, device.id, { houseId: null, linkedUserId: null, linkedAt: null, updatedAt: nowIso() });
  forgetDevice(device.id);
  const code = await reopenAppLinkCode(device, admin);
  await logDevice({ deviceId: device.id, eventType: 'released', description: `${reason}. Unassigned and ready for a new homeowner (code ${code}).`, status: 'info', source: 'system' });
  return { id: device.id, deviceName: device.deviceName, activationCode: code };
}

/** Removes a homeowner and gives their devices a fresh start. Returns what was released. */
export async function deleteHomeowner(user, admin) {
  const reason = `Homeowner ${user.fullName} was deleted`;
  const houses = await db.list(C.houses, { where: [['userId', '==', user.id]] });
  const houseIds = new Set(houses.map((h) => h.id));

  const byId = new Map();
  for (const h of houses) for (const d of await db.list(C.devices, { where: [['houseId', '==', h.id]] })) byId.set(d.id, d);
  for (const d of await db.list(C.devices, { where: [['linkedUserId', '==', user.id]] })) byId.set(d.id, d);

  const released = [];
  for (const d of byId.values()) released.push(await releaseDevice(d, { admin, reason }));

  // Alerts raised on the households without a device id (e.g. usage-limit alerts).
  for (const id of houseIds) {
    for (const a of await db.list(C.alerts, { where: [['houseId', '==', id]] })) {
      if (a.alertStatus !== 'resolved') await db.update(C.alerts, a.id, { alertStatus: 'resolved', resolvedAt: nowIso(), resolvedBy: admin?.id ?? null, resolutionNote: reason });
    }
  }
  for (const n of await db.list(C.notifications, { where: [['userId', '==', user.id]] })) await db.remove(C.notifications, n.id);
  for (const h of houses) await db.remove(C.houses, h.id);
  await db.remove(C.users, user.id);
  return { households: houses.map((h) => h.houseName), devices: released };
}
