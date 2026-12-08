// Shared devices (Admin → Settings → "Share unassigned devices with every homeowner").
//
// SeeWater has one physical set of sensors, so every homeowner account can use it: the
// activated units that MCWD has not assigned to a private household belong to one shared
// household (houses/shared-household, shared: true). ownedScope() adds that household to
// every homeowner's scope, so monitoring, usage, alerts, the leak rule and valve control
// work exactly as for a private household. A unit an admin assigns to a specific
// homeowner stays private to them. Sample (simulated) devices are never shared.

import { db, C } from '../db/index.js';
import { nowIso } from '../lib/time.js';
import { forgetDevice } from '../middleware/deviceAuth.js';
import { logDevice } from './activity.js';
import { getSettings } from './settings.js';

export const SHARED_HOUSE_ID = 'shared-household';

/** The shared household, or null while sharing is off / nothing has been shared yet. */
export async function activeSharedHouse() {
  const house = await db.get(C.houses, SHARED_HOUSE_ID);
  return house?.shared ? house : null;
}

async function ensureSharedHouse() {
  const house = await db.get(C.houses, SHARED_HOUSE_ID);
  if (house?.shared) return house;
  if (house) return db.update(C.houses, house.id, { shared: true, updatedAt: nowIso() });
  // No owner and no real address: area advisories still match each homeowner's own address.
  return db.create(
    C.houses,
    { userId: null, shared: true, houseName: 'Shared SeeWater unit', address: 'Shared by all homeowners', installationDate: nowIso().slice(0, 10), houseStatus: 'monitored', createdAt: nowIso() },
    SHARED_HOUSE_ID,
  );
}

/** Moves a device (with its sensors and valve) into the shared household. */
export async function assignToSharedHouse(device) {
  if (device.houseId === SHARED_HOUSE_ID) return device;
  const house = await ensureSharedHouse();
  const [sensors, valves] = await Promise.all([
    db.list(C.sensors, { where: [['deviceId', '==', device.id]] }),
    db.list(C.valves, { where: [['deviceId', '==', device.id]] }),
  ]);
  for (const s of sensors) await db.update(C.sensors, s.id, { houseId: house.id });
  for (const v of valves) await db.update(C.valves, v.id, { houseId: house.id });
  const updated = await db.update(C.devices, device.id, { houseId: house.id, linkedUserId: null, linkedAt: null, updatedAt: nowIso() });
  forgetDevice(device.id);
  await logDevice({ deviceId: device.id, eventType: 'household_assigned', description: 'Shared with every homeowner', status: 'info', source: 'system' });
  return updated;
}

/** Called whenever a device talks to the server: shares it if it has no household yet. */
export async function shareIfUnassigned(device) {
  if (device.houseId || device.isSimulated || device.activationStatus !== 'activated') return device;
  if (!(await getSettings()).sharedDevicesEnabled) return device;
  return assignToSharedHouse(device);
}

/** Applies the admin's on/off switch. Off only hides the shared household from homeowners. */
export async function applySharing(enabled) {
  if (!enabled) {
    const house = await activeSharedHouse();
    if (house) await db.update(C.houses, house.id, { shared: false, updatedAt: nowIso() });
    return;
  }
  await ensureSharedHouse();
  for (const d of await db.list(C.devices)) await shareIfUnassigned(d);
}
