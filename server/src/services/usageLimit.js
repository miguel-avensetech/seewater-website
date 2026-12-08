import { db, C } from '../db/index.js';
import { dayKey } from '../lib/time.js';
import { ttlCache } from '../lib/ttlCache.js';
import { householdMembers, notifyUser } from './notify.js';

// Who set a limit, per household. Checked on every reading, so not re-read each time
// (a new or changed limit takes effect within 5 minutes).
const limited = ttlCache(5 * 60000);

/**
 * Homeowner-set daily water usage threshold (Profile → Notification settings).
 * Notifies each homeowner of the household once per day when today's total
 * reaches their own limit. Readings for earlier days never trigger it.
 */
export async function checkDailyUsageLimit(houseId, at) {
  const day = dayKey(at);
  if (day !== dayKey(new Date())) return null;
  const house = await db.get(C.houses, houseId);
  let ids = limited.get(houseId);
  if (!ids) ids = limited.set(houseId, (await householdMembers(house)).filter((u) => u.dailyUsageLimitLiters).map((u) => u.id));
  if (!ids.length) return null;

  const docs = await Promise.all(['device', 'simulated'].map((source) => db.get(C.waterUsage, `${houseId}_${day}_${source}`)));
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
