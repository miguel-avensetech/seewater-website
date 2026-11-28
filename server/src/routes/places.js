// Public (no sign-in: used on the registration screen) address lists.
//   GET /api/places/provinces
//   GET /api/places/provinces/:code/cities
//   GET /api/places/cities/:code/barangays
import { Router } from 'express';
import { asyncHandler, notFound } from '../lib/errors.js';
import { getCity, getProvince, getProvinces } from '../services/places.js';

const router = Router();

// Lists change only when PSA updates the PSGC: let phones and browsers cache for a day.
router.use((_req, res, next) => {
  res.set('Cache-Control', 'public, max-age=86400');
  next();
});

router.get(
  '/provinces',
  asyncHandler(async (_req, res) => {
    const items = await getProvinces();
    if (!items.length) res.set('Cache-Control', 'no-store'); // not imported yet
    res.json({ items });
  }),
);

router.get(
  '/provinces/:code/cities',
  asyncHandler(async (req, res) => {
    const province = await getProvince(req.params.code);
    if (!province) throw notFound('Province');
    res.json({ province: { code: province.code, name: province.name }, items: province.cities });
  }),
);

router.get(
  '/cities/:code/barangays',
  asyncHandler(async (req, res) => {
    const city = await getCity(req.params.code);
    if (!city) throw notFound('City or municipality');
    res.json({ city: { code: city.code, name: city.name, provinceCode: city.provinceCode }, items: city.barangays });
  }),
);

export default router;
