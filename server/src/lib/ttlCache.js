// Tiny in-memory cache with expiry, for hot paths polled every few seconds (live
// readings) where re-reading Firestore each time would exhaust the free-tier quota.
export function ttlCache(ttlMs, maxEntries = 1000) {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return undefined;
      if (hit.expires < Date.now()) {
        map.delete(key);
        return undefined;
      }
      return hit.value;
    },
    set(key, value) {
      if (map.size >= maxEntries) map.delete(map.keys().next().value);
      map.set(key, { value, expires: Date.now() + ttlMs });
      return value;
    },
    delete(key) {
      map.delete(key);
    },
  };
}
