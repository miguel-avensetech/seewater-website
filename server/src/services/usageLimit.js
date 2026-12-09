import { db, C } from '../db/index.js';
import { dayKey } from '../lib/time.js';
import { ttlCache } from '../lib/ttlCache.js';
import { householdMembers, notifyUser } from './notify.js';
import { usageDocId } from './ingest.js';

// Who set a limit, per household. Checked on every reading, so not re-read each time
// (a new or changed limit takes effect within 5 minutes).
const limited = ttlCache(5 * 60000);

/**
 * Homeowner-set daily water usage threshold (Profile → Notification settings).
 * Notifies each homeowner of the household once per day when today's total
 * reaches their own limit. Readings for earlier days never trigger it.
 */
export async function checkDailyUsageLimit(houseId, at, userId = null) {
  const day = dayKey(at);
  if (day !== dayKey(new Date())) return null;
  const house = await db.get(C.houses, houseId);
  let ids = limited.get(houseId);
  if (!ids) ids = limited.set(houseId, (await householdMembers(house)).filter((u) => u.dailyUsageLimitLiters).map((u) => u.id));
  // A device with an active user records litres for that user only: only their limit counts.
  if (userId) ids = ids.includes(userId) ? [userId] : (await db.get(C.users, userId))?.dailyUsageLimitLiters ? [userId] : [];
  if (!ids.length) return null;

  const docs = await Promise.all(['device', 'simulated'].map((source) => db.get(C.waterUsage, usageDocId(houseId, day, source, userId))));
  const liters = docs.reduce((s, d) => s + (d?.litersUsed ?? 0), 0);
  const sent = [];
  for (const id of ids) {
    const user = await db.get(C.users, id);
    const limit = user?.dailyUsageLimitLiters;
    if (!limit || liters < limit || user.usageLimitNotices?.[houseId] === day) continue;
    await db.update(C.users, id, { usageLimitNotices: { ...user.usageLimitNotices, [houseId]: day } });
    sent.push(
      await notifyUser(id, {
        title: 'Daily water limit reached',
        message: `${house.houseName ?? 'Your home'} has used ${Math.round(liters).toLocaleString('en-PH')} L today, reaching your limit of ${limit.toLocaleString('en-PH')} L.`,
        notificationType: 'usage_threshold',
        data: { houseId, date: day, liters, limit },
      }),
    );
  }
  return sent;
}
