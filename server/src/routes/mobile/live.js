// GET /api/mobile/live — latest live values for the homeowner's devices, read from the
// Realtime Database mirror. The app polls this every 3 s, so it must not read Firestore
// on every call: the signed-in user and their device list are cached briefly.
import { Router } from 'express';
import { asyncHandler } from '../../lib/errors.js';
import { ttlCache } from '../../lib/ttlCache.js';
import { requireHomeowner } from '../../middleware/homeownerAuth.js';
import { ownedScope } from '../../services/homeowners.js';
import { readLiveDevice } from '../../services/live.js';

const router = Router();
const users = ttlCache(30000); // bearer token -> user (sign-out/deactivation applies within 30 s here)
const scopes = ttlCache(60000); // user id -> owned device ids

const cachedHomeowner = (req, res, next) => {
  const token = req.get('authorization') || '';
  const user = users.get(token);
  if (user) {
    req.user = user;
    return next();
  }
  return requireHomeowner(req, res, (err) => {
    if (!err) users.set(token, req.user);
    next(err);
  });
};

router.get(
  '/live',
  cachedHomeowner,
  asyncHandler(async (req, res) => {
    let deviceIds = scopes.get(req.user.id);
    if (!deviceIds) deviceIds = scopes.set(req.user.id, [...(await ownedScope(req.user.id)).deviceIds]);
    const devices = await Promise.all(
      deviceIds.map(async (id) => {
        const d = (await readLiveDevice(id)) ?? {};
        return {
          id,
          connectionStatus: d.connectionStatus ?? null,
          vibrationSensorId: d.vibrationSensorId ?? null,
          vibrationLevel: d.vibrationLevel ?? null,
          vibrationReadingAt: d.vibrationReadingAt ?? null,
          flowRate: d.flowRate ?? null,
          flowReadingAt: d.flowReadingAt ?? null,
          // Latest vibration anomaly (the app pops up new ones); none from before the account existed.
          anomaly: d.anomaly && d.anomaly.at >= (req.user.createdAt ?? '') ? d.anomaly : null,
        };
      }),
    );
    res.json({ devices, serverTime: new Date().toISOString() });
  }),
);

export default router;
