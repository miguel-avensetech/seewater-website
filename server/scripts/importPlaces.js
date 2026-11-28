// Loads the Philippine address lists (PSA's PSGC: provinces, cities/municipalities and
// barangays for Luzon, Visayas and Mindanao) into Firestore for the address dropdowns.
//
//   npm run import-places                      download from https://psgc.gitlab.io/api
//   npm run import-places -- --dir <folder>    use downloaded provinces.json, … files
//   npm run import-places -- --dry-run         check the data, write nothing
//
// Writes ~1,700 documents (one per province and per city, not one per barangay) so it
// fits easily in the Firebase free plan's 20,000 writes/day. Safe to re-run after PSA
// updates the PSGC: every document is overwritten with the new data.
//
// Clean-up applied:
// • "City of Mandaue" → "Mandaue City" (names people use).
// • Metro Manila has no province in the PSGC: it becomes one "province" (Metro Manila).
// • Isabela City and Cotabato City are independent cities without a province: they
//   are listed under Basilan and Maguindanao, where they are.
// • City of Manila barangays get their district, e.g. "Barangay 1 (Tondo I/II)".

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { initDb, db, C } from '../src/db/index.js';

const { values } = parseArgs({ options: { dir: { type: 'string' }, 'dry-run': { type: 'boolean', default: false } } });
const API = 'https://psgc.gitlab.io/api';

async function load(name) {
  if (values.dir) return JSON.parse(await readFile(path.join(values.dir, `${name}.json`), 'utf8'));
  const res = await fetch(`${API}/${name}.json`);
  if (!res.ok) throw new Error(`${API}/${name}.json → HTTP ${res.status}`);
  return res.json();
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const byName = (a, b) => collator.compare(a.name, b.name);
// The PSGC files capitalise connectors ("Davao Del Sur", "Cagayan De Oro"); official
// usage is lowercase. Roman numerals are upper case ("Tondo I/ii" → "Tondo I/II").
const tidy = (name) => name.replace(/ (De La|Del|De) /g, (m) => m.toLowerCase());
const cityName = (c) => tidy(/^City of /.test(c.name) ? `${c.name.slice(8)} City` : c.name);

console.log(values.dir ? `Reading PSGC files from ${values.dir}` : `Downloading PSGC data from ${API} …`);
const [provinces, cities, barangays, subMunicipalities] = await Promise.all([
  load('provinces'),
  load('cities-municipalities'),
  load('barangays'),
  load('sub-municipalities').catch(() => []),
]);

const NCR = { code: '130000000', name: 'Metro Manila', islandGroupCode: 'luzon' };
const provinceByName = new Map(provinces.map((p) => [p.name, p]));
const homeProvince = (c) => {
  if (c.provinceCode) return c.provinceCode;
  if (c.regionCode === NCR.code) return NCR.code;
  if (/Isabela/.test(c.name)) return provinceByName.get('Basilan')?.code;
  if (/Cotabato/.test(c.name)) return provinceByName.get('Maguindanao')?.code ?? provinceByName.get('Maguindanao del Norte')?.code;
  return null;
};

const provinceDocs = new Map([...provinces, NCR].map((p) => [p.code, { code: p.code, name: tidy(p.name), islandGroup: p.islandGroupCode, cities: [] }]));
const cityDocs = new Map();
for (const c of cities) {
  const prov = provinceDocs.get(homeProvince(c));
  if (!prov) throw new Error(`No province found for ${c.name} (${c.code})`);
  const name = cityName(c);
  prov.cities.push({ code: c.code, name, type: c.isCity ? 'city' : 'municipality' });
  cityDocs.set(c.code, { code: c.code, name, type: c.isCity ? 'city' : 'municipality', provinceCode: prov.code, provinceName: prov.name, barangays: [] });
}

const subName = new Map(subMunicipalities.map((s) => [s.code, s.name.replace(/\/([ivx]+)$/i, (m) => m.toUpperCase())]));
for (const b of barangays) {
  const city = cityDocs.get(b.cityCode || b.municipalityCode);
  if (!city) throw new Error(`No city found for barangay ${b.name} (${b.code})`);
  const district = b.subMunicipalityCode && subName.get(b.subMunicipalityCode);
  city.barangays.push({ code: b.code, name: district ? `${b.name} (${district})` : b.name });
}
for (const p of provinceDocs.values()) p.cities.sort(byName);
for (const c of cityDocs.values()) c.barangays.sort(byName);

const index = [...provinceDocs.values()].map(({ code, name, islandGroup }) => ({ code, name, islandGroup })).sort(byName);
const counts = { provinces: index.length, cities: cityDocs.size, barangays: barangays.length };
const byGroup = Object.groupBy ? Object.groupBy(index, (p) => p.islandGroup) : {};
console.log(`Provinces ${counts.provinces} (incl. Metro Manila) · cities/municipalities ${counts.cities} · barangays ${counts.barangays}`);
console.log(`By island group: ${Object.entries(byGroup).map(([k, v]) => `${k} ${v.length}`).join(', ')}`);
const empty = [...cityDocs.values()].filter((c) => !c.barangays.length);
if (empty.length) console.warn(`Warning: ${empty.length} cities without barangays: ${empty.map((c) => c.name).join(', ')}`);
const biggest = [...cityDocs.values()].sort((a, b) => b.barangays.length - a.barangays.length)[0];
console.log(`Largest list: ${biggest.name} (${biggest.barangays.length} barangays, ${Math.round(JSON.stringify(biggest).length / 1024)} KB)`);

if (values['dry-run']) process.exit(0);

initDb();
const importedAt = new Date().toISOString();
const jobs = [
  ...[...provinceDocs.values()].map((p) => () => db.set(C.placeProvinces, p.code, { ...p, importedAt })),
  ...[...cityDocs.values()].map((c) => () => db.set(C.placeCities, c.code, { ...c, importedAt })),
];
let done = 0;
async function worker() {
  while (jobs.length) {
    await jobs.shift()();
    if (++done % 200 === 0) console.log(`  ${done} documents written…`);
  }
}
await Promise.all(Array.from({ length: 16 }, worker));
// Written last, so the dropdowns only appear once every list is in place.
await db.set(C.places, 'provinces', { provinces: index, counts, source: 'PSA PSGC via psgc.gitlab.io', importedAt });
console.log(`Done: ${done + 1} documents written to Firestore.`);
process.exit(0);
