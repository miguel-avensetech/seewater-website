import { Router } from 'express';
import { db, C } from '../db/index.js';
import { asyncHandler, badRequest, notFound } from '../lib/errors.js';
import { nowIso } from '../lib/time.js';
import { parse, z } from '../lib/validate.js';
import { requireRole } from '../middleware/auth.js';
import { logDevice, logSystem } from '../services/activity.js';
import { loadLookups } from '../services/lookups.js';
import { getSettings } from '../services/settings.js';
import { vibrationLimit } from '../services/thresholds.js';
import { readLiveDevice } from '../services/live.js';
import { primarySensor, sensorLabel } from '../lib/sensors.js';

const router = Router();

async function vibrationSensor(id) {
  const sensor = await db.get(C.sensors, id);
  if (!sensor || sensor.sensorType !== 'vibration') throw notFound('Vibration sensor');
  return sensor;
}

router.get(
  '/baselines',
  asyncHandler(async (_req, res) => {
    const [sensors, baselines, lk] = await Promise.all([
      db.list(C.sensors, { where: [['sensorType', '==', 'vibration']] }),
      db.list(C.vibrationBaselines),
      loadLookups(),
    ]);
    const byId = new Map(baselines.map((b) => [b.id, b]));
    const items = sensors.map((s) => {
      const baseline = byId.get(s.id) ?? null;
      return {
        sensorId: s.id,
        sensorCode: s.sensorCode ?? null,
        sensorLocation: sensorLabel(s), // "Sensor-A · Main line"
        deviceId: s.deviceId,
        deviceName: lk.deviceName(s.deviceId),
        isSimulated: Boolean(lk.deviceById.get(s.deviceId)?.isSimulated),
        ...lk.describeHouse(s.houseId),
        lastVibrationLevel: s.lastVibrationLevel ?? null,
        lastReadingAt: s.lastReadingAt ?? null,
        baseline,
        limit: vibrationLimit(baseline),
      };
    });
    res.json({ items, summary: { total: items.length, configured: items.filter((i) => i.baseline).length } });
  }),
);

router.get(
  '/sensors/:id',
  asyncHandler(async (req, res) => {
    const sensor = await vibrationSensor(req.params.id);
    const since = new Date(Date.now() - 24 * 3600000).toISOString();
    const [baseline, history, readings, lk, admins] = await Promise.all([
      db.get(C.vibrationBaselines, sensor.id),
      db.list(C.vibrationBaselineHistory, { where: [['sensorId', '==', sensor.id]] }),
      db.list(C.sensorReadings, { where: [['recordedAt', '>=', since]], orderBy: ['recordedAt', 'asc'] }),
      loadLookups(),
      db.list(C.admins),
    ]);
    const adminName = new Map(admins.map((a) => [a.id, a.fullName]));
    const own = readings.filter((r) => r.sensorId === sensor.id && r.vibrationLevel != null);
    res.json({
      sensor: { ...sensor, sensorLocation: sensorLabel(sensor), deviceName: lk.deviceName(sensor.deviceId), ...lk.describeHouse(sensor.houseId) },
      baseline,
      limit: vibrationLimit(baseline),
      history: history
        .map((h) => ({ ...h, recordedByName: adminName.get(h.recordedBy) ?? 'Unknown' }))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      readings: own.map((r) => ({ recordedAt: r.recordedAt, vibrationLevel: r.vibrationLevel, source: r.source })),
      sources: [...new Set(own.map((r) => r.source))],
    });
  }),
);

const measureSchema = z.object({
  minutes: z.coerce.number().int().min(5).max(1440).default(60),
  // Seconds to record the live value (Realtime Database; the ESP32 writes it every 10 s)
  // when there are not enough stored readings yet.
  // Kept under 30 s: the admin site proxies /api through Next.js, which times out at 30 s.
  liveSeconds: z.coerce.number().int().min(15).max(28).default(25),
});

const MIN_SAMPLES = 5;
// The ESP32 writes its live value every 10 s (LIVE_EVERY_MS), and the server's own mirror
// updates can briefly put an older time back, so "fresh" allows a few intervals.
const LIVE_FRESH_MS = 35000;
const MIN_RANGE = 5; // units (0–1023)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Samples /live/devices/{deviceId}/vibrationLevel for `seconds`, keeping one value per
// device update (the ESP32 pushes a new peak every ~3 s).
async function sampleLive(deviceId, sensorId, seconds) {
  const samples = [];
  let lastAt = null;
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const live = await readLiveDevice(deviceId);
    if (live?.vibrationSensorId === sensorId && live.vibrationReadingAt && live.vibrationReadingAt !== lastAt && live.vibrationLevel != null) {
      lastAt = live.vibrationReadingAt;
      samples.push({ at: lastAt, level: live.vibrationLevel, flowRate: live.flowReadingAt && Date.now() - Date.parse(live.flowReadingAt) < 60000 ? live.flowRate : null });
    }
    await sleep(1000);
  }
  return samples;
}

/**
 * Measures the normal (background) vibration level of a piezo sensor.
 * Uses stored readings from the last `minutes`; if there are fewer than 5, records
 * the live value from the Realtime Database for `liveSeconds` instead. Samples taken
 * while water was flowing and one-off spikes (pipe or sensor bumped) are excluded, so
 * the baseline reflects environmental vibration only. Nothing is saved until the
 * admin applies the proposed values.
 */
router.post(
  '/sensors/:id/measure',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const sensor = await vibrationSensor(req.params.id);
    const { minutes, liveSeconds } = parse(measureSchema, req.body);
    const settings = await getSettings();
    const since = new Date(Date.now() - minutes * 60000).toISOString();
    // Flow can come from another ESP32 in the same house (the main unit), so use the
    // whole household's readings to tell "quiet" vibration from vibration during water use.
    const readings = (await db.list(C.sensorReadings, { where: [['recordedAt', '>=', since]] })).filter((r) => r.deviceId === sensor.deviceId || (sensor.houseId && r.houseId === sensor.houseId));

    const flowAt = readings.filter((r) => r.readingType === 'flow' && r.flowRate != null).map((r) => [Date.parse(r.recordedAt), r.flowRate]);
    const flowingNear = (t) => flowAt.some(([ft, f]) => Math.abs(ft - t) <= 60000 && f >= settings.leakMinFlowLpm);
    const vib = readings.filter((r) => r.sensorId === sensor.id && r.vibrationLevel != null);
    let quiet = vib.filter((r) => !flowingNear(Date.parse(r.recordedAt))).map((r) => r.vibrationLevel);
    let excludedWhileFlowing = vib.length - quiet.length;
    let source = 'stored';
    let windowLabel = { windowMinutes: minutes };

    if (quiet.length < MIN_SAMPLES) {
      // Not enough history: record live, but only if this piezo is the one the device
      // is reporting (the live value belongs to the device's reporting piezo).
      const [siblings, device] = await Promise.all([db.list(C.sensors, { where: [['deviceId', '==', sensor.deviceId]] }), db.get(C.devices, sensor.deviceId)]);
      const reporting = primarySensor(siblings, 'vibration', device?.activePiezoSensorId);
      const live = await readLiveDevice(sensor.deviceId);
      // Only live values tagged with THIS sensor's id count, so sensors never mix.
      const liveFresh = live?.vibrationSensorId === sensor.id && live?.vibrationReadingAt && Date.now() - Date.parse(live.vibrationReadingAt) < LIVE_FRESH_MS;
      if (reporting?.id !== sensor.id || !liveFresh) {
        const hint = reporting && reporting.id !== sensor.id
          ? ` ${sensorLabel(reporting)} is the active sensor. Click "Make active" on ${sensorLabel(sensor)}, wait ~15 s, then try again.`
          : ' The device is not sending live vibration data for this sensor yet (it sends one every 10 s, and needs about 20 s after power-up). Make sure it is powered and online, then try again.';
        throw badRequest(`No vibration data from ${sensorLabel(sensor)} yet.${hint}`);
      }
      // Water use is measured by the house's flow sensor (usually on the main unit).
      const houseFlow = sensor.houseId ? primarySensor((await db.list(C.sensors, { where: [['houseId', '==', sensor.houseId]] })).filter((x) => x.sensorType === 'flow'), 'flow') : null;
      if (houseFlow?.lastReadingAt && Date.now() - Date.parse(houseFlow.lastReadingAt) < 2 * 60000 && (houseFlow.lastFlowRate ?? 0) >= settings.leakMinFlowLpm) {
        throw badRequest(`Water is running (${houseFlow.lastFlowRate} L/min on ${sensorLabel(houseFlow)}). Turn off all taps, wait a minute, then try again.`);
      }
      const samples = await sampleLive(sensor.deviceId, sensor.id, liveSeconds);
      const noFlow = samples.filter((x) => !(x.flowRate != null && x.flowRate >= settings.leakMinFlowLpm));
      // Live values come only every 10 s, so the quiet stored readings of the window count too.
      const stored = quiet.length;
      quiet = [...quiet, ...noFlow.map((x) => x.level)];
      excludedWhileFlowing += samples.length - noFlow.length;
      source = 'live';
      windowLabel = { windowMinutes: Math.round((liveSeconds / 60) * 10) / 10, windowSeconds: liveSeconds };
      if (quiet.length < MIN_SAMPLES) {
        throw badRequest(`Only ${quiet.length} readings so far (${noFlow.length} live in ${liveSeconds} s + ${stored} stored; need ${MIN_SAMPLES}). The unit stores one reading a minute — keep it powered for a few minutes, then try again.`);
      }
    }

    // One-off spikes (someone bumping the pipe or the sensor) are not background
    // vibration. Drop values far above the upper quartile (3 × IQR fence) so a single
    // knock doesn't raise the baseline and hide real leaks.
    const sorted = [...quiet].sort((a, b) => a - b);
    const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
    const fence = q(0.75) + 3 * Math.max(q(0.75) - q(0.25), 1);
    const values = sorted.filter((v) => v <= fence);
    const spikesExcluded = sorted.length - values.length;

    const mean = values.reduce((s, v) => s + v, 0) / values.length;
    const std = Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length);
    const p95 = values[Math.min(values.length - 1, Math.floor(values.length * 0.95))];
    const round = (v) => Math.round(v * 10) / 10;

    res.json({
      sensorId: sensor.id,
      source,
      ...windowLabel,
      samples: values.length,
      excludedWhileFlowing,
      spikesExcluded,
      sources: source === 'live' ? ['device'] : [...new Set(vib.map((r) => r.source))],
      stats: { mean: round(mean), stdDev: round(std), min: values[0], max: values.at(-1), p95 },
      // The resting level of a piezo drifts by several units over minutes, which a short
      // window can't see, so the allowed range is never below MIN_RANGE (or 15 % of the level).
      proposed: { baselineValue: round(mean), acceptableRange: round(Math.max(3 * std, p95 - mean, MIN_RANGE, 0.15 * mean)) },
    });
  }),
);

const baselineSchema = z.object({
  baselineValue: z.coerce.number().min(0, 'Must be 0 or more').max(1023, 'Sensor range is 0–1023'),
  acceptableRange: z.coerce.number().positive('Must be greater than 0').max(1023),
  detectionThreshold: z.coerce.number().positive().max(1023).nullable().optional().default(null),
  environment: z.enum(['quiet', 'moderate', 'high_traffic']),
  remarks: z.string().trim().max(500).optional().default(''),
  measurement: z
    .object({ samples: z.number().int(), windowMinutes: z.number().int(), mean: z.number(), stdDev: z.number(), max: z.number() })
    .nullable()
    .optional()
    .default(null),
});

router.put(
  '/sensors/:id/baseline',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const sensor = await vibrationSensor(req.params.id);
    const data = parse(baselineSchema, req.body);
    if (data.detectionThreshold != null && data.detectionThreshold <= data.baselineValue) {
      throw badRequest('Please correct the highlighted fields.', { fields: { detectionThreshold: 'Must be above the baseline value' } });
    }
    const previous = await db.get(C.vibrationBaselines, sensor.id);
    const at = nowIso();
    const { remarks, measurement, ...values } = data;

    const baseline = await db.set(C.vibrationBaselines, sensor.id, {
      sensorId: sensor.id,
      deviceId: sensor.deviceId,
      ...values,
      recordedBy: req.admin.id,
      createdAt: previous?.createdAt ?? at,
      updatedAt: at,
    });
    await db.create(C.vibrationBaselineHistory, {
      sensorId: sensor.id,
      deviceId: sensor.deviceId,
      previous: previous ? { baselineValue: previous.baselineValue, acceptableRange: previous.acceptableRange, detectionThreshold: previous.detectionThreshold ?? null } : null,
      ...values,
      measurement,
      remarks,
      recordedBy: req.admin.id,
      createdAt: at,
    });
    await db.create(C.calibrations, {
      sensorId: sensor.id,
      deviceId: sensor.deviceId,
      calibrationType: 'vibration_baseline',
      oldValue: previous?.baselineValue ?? null,
      newValue: values.baselineValue,
      performedBy: req.admin.id,
      calibrationDate: at,
      remarks,
    });
    await db.update(C.sensors, sensor.id, { lastCalibratedAt: at, calibrationStatus: 'calibrated' });
    await logDevice({ deviceId: sensor.deviceId, eventType: 'baseline_updated', description: `Vibration baseline ${previous?.baselineValue ?? '—'} → ${values.baselineValue} (±${values.acceptableRange})`, status: 'success', source: 'system' });
    await logSystem({ category: 'sensor_event', action: 'vibration_baseline_updated', description: `Vibration baseline updated for sensor at ${sensor.sensorLocation}`, status: 'success', actor: req.admin, deviceId: sensor.deviceId, houseId: sensor.houseId });
    res.json({ baseline, limit: vibrationLimit(baseline) });
  }),
);

export default router;
