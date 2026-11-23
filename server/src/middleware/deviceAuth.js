import crypto from 'node:crypto';
import { db, C } from '../db/index.js';
import { unauthorized, asyncHandler } from '../lib/errors.js';
import { ttlCache } from '../lib/ttlCache.js';

export const hashKey = (key) => crypto.createHash('sha256').update(key).digest('hex');

// Authenticates an ESP32 gateway using the device key issued at activation.
// Headers: X-Device-Id, X-Device-Key
const deviceCache = ttlCache(60000);
// Call after changing a device record that the live path depends on (e.g. active piezo).
export const forgetDevice = (id) => deviceCache.delete(id);

function makeRequireDevice({ cached }) {
  return asyncHandler(async (req, _res, next) => {
  const id = req.get('x-device-id');
  const key = req.get('x-device-key');
  if (!id || !key) throw unauthorized('Device credentials required');

  let device = cached ? deviceCache.get(id) : undefined;
  // A cached record never causes a rejection: if it doesn't match, re-read it first
  // (the firmware deletes its key on 401, so a stale cache must not produce one).
  if (device && !(device.activationStatus === 'activated' && device.deviceKeyHash === hashKey(key))) device = undefined;
  if (!device) device = await db.get(C.devices, id);
  if (!device || device.activationStatus !== 'activated' || !device.deviceKeyHash) {
    throw unauthorized('Device is not activated');
  }

  const expected = Buffer.from(device.deviceKeyHash, 'hex');
  const actual = Buffer.from(hashKey(key), 'hex');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    throw unauthorized('Invalid device credentials');
  }

  deviceCache.set(id, device);
  req.device = device;
  next();
  });
}

export const requireDevice = makeRequireDevice({ cached: false });
// For the 3-second live endpoint: the device record is re-read at most once a minute,
// so a deactivation takes effect within 60 s there (immediately everywhere else).
export const requireDeviceCached = makeRequireDevice({ cached: true });
