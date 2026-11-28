// Philippine places for address dropdowns: province → city/municipality → barangay.
// Data: PSA's Philippine Standard Geographic Code (PSGC), loaded into Firestore by
// `npm run import-places` (scripts/importPlaces.js). Read-only and rarely changing, so
// each list is cached in memory after its first read (one Firestore read per list).

import { db, C } from '../db/index.js';
import { badRequest } from '../lib/errors.js';
import { parse, z } from '../lib/validate.js';

const cache = new Map();
async function cached(key, load) {
  if (!cache.has(key)) {
    const p = load().catch((err) => {
      cache.delete(key);
      throw err;
    });
    cache.set(key, p);
  }
  return cache.get(key);
}
export const clearPlacesCache = () => cache.clear();

export const getProvinces = () => cached('provinces', async () => (await db.get(C.places, 'provinces'))?.provinces ?? []);
export const getProvince = (code) => cached(`p:${code}`, () => db.get(C.placeProvinces, code));
export const getCity = (code) => cached(`c:${code}`, () => db.get(C.placeCities, code));

const psgc = (label) => z.string({ required_error: `Choose your ${label}` }).trim().regex(/^\d{9,10}$/, `Choose your ${label}`);

// Flat fields so the forms can show each error under its own dropdown.
export const addressFields = {
  provinceCode: psgc('province'),
  cityCode: psgc('city or municipality'),
  barangayCode: psgc('barangay'),
  street: z.string().trim().max(120).optional().default(''),
  blockLot: z.string().trim().max(60).optional().default(''),
};
export const ADDRESS_KEYS = Object.keys(addressFields);
export const hasAddressFields = (body) => Boolean(body?.provinceCode || body?.cityCode || body?.barangayCode);

const brgyLabel = (name) => (/^(barangay|brgy\.?)\s/i.test(name) ? name : `Brgy. ${name}`);

export function formatAddress(p) {
  return [p.blockLot, p.street, p.barangayName && brgyLabel(p.barangayName), p.cityName, p.provinceName].filter(Boolean).join(', ');
}

/**
 * Checks that the barangay is in the city and the city in the province, and returns
 * { address, addressParts } with names taken from the database (never from the client).
 */
export async function resolveAddress({ provinceCode, cityCode, barangayCode, street = '', blockLot = '' }) {
  const invalid = (fields) => badRequest('Please correct the highlighted fields.', { fields });
  const city = await getCity(cityCode);
  if (!city) throw invalid({ cityCode: 'Choose your city or municipality' });
  if (city.provinceCode !== provinceCode) throw invalid({ cityCode: 'This city is not in the selected province' });
  const brgy = city.barangays.find((b) => b.code === barangayCode);
  if (!brgy) throw invalid({ barangayCode: 'This barangay is not in the selected city' });
  const addressParts = {
    provinceCode,
    provinceName: city.provinceName,
    cityCode,
    cityName: city.name,
    barangayCode,
    barangayName: brgy.name,
    street: street.trim(),
    blockLot: blockLot.trim(),
  };
  return { address: formatAddress(addressParts), addressParts };
}

/**
 * Address from a request body (provinceCode, cityCode, barangayCode, street, blockLot).
 * Returns { address, addressParts }, or null when the fields are absent and not required.
 */
export async function addressFromBody(body, { required }) {
  if (!required && !hasAddressFields(body)) return null;
  return resolveAddress(parse(z.object(addressFields), body ?? {}));
}
