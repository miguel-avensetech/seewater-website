// Endpoints called by the ESP32 gateway firmware (and the simulator script).
// Authentication: X-Device-Id / X-Device-Key headers, issued once at activation.

import crypto from 'node:crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { db, C } from '../db/index.js';
import { asyncHandler, badRequest, conflict, notFound, unauthorized } from '../lib/errors.js';
import { nowIso } from '../lib/time.js';
import { parse, z } from '../lib/validate.js';
import { hashKey, requireDevice, requireDeviceCached } from '../middleware/deviceAuth.js';
import { pushLiveReading } from '../services/live.js';
import { logDevice, logSystem } from '../services/activity.js';
import { ingestReadings, recordHeartbeat } from '../services/ingest.js';
import { shareIfUnassigned } from '../services/sharing.js';
import { acknowledgeValveCommand } from '../services/valves.js';
import { markCodeUsed, resolveActivationCode } from '../services/activationCodes.js';
import { deviceConfig } from '../services/deviceConfig.js';
import { activeFirmwareUpdate, setFirmwareStatus } from '../services/firmware.js';
import { config } from '../config.js';
import { adminAuth } from '../lib/firebaseAdmin.js';

const router = Router();

const activateLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });

const activateSchema = z.object({
  activationCode: z.string().trim().toUpperCase().regex(/^SW-[A-Z0-9]{4}-[A-Z0-9]{4}$/, 'Invalid activation code format'),
  macAddress: z.string().trim().toUpperCase().regex(/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/).optional(),
  firmwareVersion: z.string().trim().max(50).optional(),
});

// Codes being activated right now. A device on a slow link can time out and retry while
// its first request is still running; without this both requests pass the "pending"
// check and each issues a key, and the device ends up holding neither.
const activating = new Set();

router.post(
  '/activate',
  activateLimiter,
  asyncHandler(async (req, res) => {
    const data = parse(activateSchema, req.body);
    if (activating.has(data.activationCode)) throw conflict('Activation already in progress for this code. Wait a moment and try again.');
    activating.add(data.activationCode);
    try {
      await activate(data, res);
    } finally {
      activating.delete(data.activationCode);
    }
  }),
);

async function activate(data, res) {
    const { device, error } = await resolveActivationCode(data.activationCode, 'hardware');
    if (error || device.activationStatus !== 'pending') throw unauthorized(error === 'expired' ? 'Activation code has expired. Ask MCWD for a new one.' : 'Activation code is invalid or already used.');
    if (device.macAddress && data.macAddress && device.macAddress !== data.macAddress) {
      throw unauthorized('This code was issued for a different device.');
    }

    const deviceKey = crypto.randomBytes(32).toString('base64url');
    const activated = await db.update(C.devices, device.id, {
      activationStatus: 'activated',
      activatedAt: nowIso(),
      deviceKeyHash: hashKey(deviceKey),
      connectionStatus: 'never_connected',
      ...(data.macAddress && { macAddress: data.macAddress }),
      ...(data.firmwareVersion && { firmwareVersion: data.firmwareVersion }),
    });
    await markCodeUsed(data.activationCode, 'hardware');
    await shareIfUnassigned(activated);
    const [sensors, valves] = await Promise.all([
      db.list(C.sensors, { where: [['deviceId', '==', device.id]] }),
      db.list(C.valves, { where: [['deviceId', '==', device.id]] }),
    ]);
    await logDevice({ deviceId: device.id, eventType: 'activated', description: 'Device activated with activation code', status: 'success' });
    await logSystem({ category: 'connectivity', action: 'device_activated', description: `${device.deviceName} was activated`, status: 'success', deviceId: device.id, houseId: device.houseId });

    // The key is returned exactly once; only its hash is stored.
    res.status(201).json({
      deviceId: device.id,
      deviceKey,
      sensors: sensors.map((s) => ({ id: s.id, sensorType: s.sensorType, sensorLocation: s.sensorLocation, sensitivity: s.sensitivity, calibrationFactor: s.calibrationFactor })),
      valveId: valves[0]?.id ?? null,
    });
}

const liveSchema = z.object({
  sensorId: z.string().min(1).max(64).optional(), // which piezo the vibration value is from
  vibrationLevel: z.number().min(0).max(1023).optional(),
  flowRate: z.number().min(0).max(500).optional(),
});

// Live value every ~3 s → Realtime Database only (see pushLiveReading).
router.post(
  '/live',
  requireDeviceCached,
  asyncHandler(async (req, res) => {
    await pushLiveReading(req.device.id, parse(liveSchema, req.body), req.device.activePiezoSensorId);
    res.json({ ok: true });
  }),
);

router.use(requireDevice);

// Firebase credentials for the device's direct Realtime Database link. The ESP32 swaps
// the custom token for an ID token (Identity Toolkit, with apiKey) and then writes its
// live values to live/devices/{deviceId} and reads live/devices/{deviceId}/control.
// database.rules.json limits that token to this one device's live fields.
router.post(
  '/rtdb-token',
  asyncHandler(async (req, res) => {
    if (!config.firebase.webApiKey || !config.firebase.databaseURL) {
      return res.status(503).json({ error: { message: 'Direct Realtime Database access is not configured (FIREBASE_WEB_API_KEY / FIREBASE_DATABASE_URL).' } });
    }
    const customToken = await adminAuth().createCustomToken(`device_${req.device.id}`, { role: 'device', deviceId: req.device.id });
    res.json({ customToken, apiKey: config.firebase.webApiKey, databaseURL: config.firebase.databaseURL.replace(/\/$/, ''), path: `live/devices/${req.device.id}` });
  }),
);

const heartbeatSchema = z.object({
  firmwareVersion: z.string().trim().max(50).optional(),
  signalStrength: z.number().min(-120).max(0).optional(),
  batteryLevel: z.number().min(0).max(100).optional(),
  // Units with a flow sensor/valve: is the Arduino Uno answering, and its valve state.
  controllerConnected: z.boolean().optional(),
  valveState: z.enum(['open', 'closed']).optional(),
  // config.version from GET /commands, once the device has applied it.
  configVersion: z.string().trim().max(40).optional(),
});

router.post(
  '/heartbeat',
  asyncHandler(async (req, res) => {
    await recordHeartbeat(req.device, parse(heartbeatSchema, req.body));
    res.json({ ok: true, serverTime: nowIso() });
  }),
);

const readingsSchema = z.object({
  readings: z
    .array(
      z.object({
        sensorId: z.string().min(1),
        flowRate: z.number().min(0).max(500).optional(), // L/min
        waterUsage: z.number().min(0).max(100000).optional(), // liters since previous reading
        vibrationLevel: z.number().min(0).max(1023).optional(),
        recordedAt: z.string().datetime({ offset: true }).optional(),
      }),
    )
    .min(1)
    .max(100),
});

router.post(
  '/readings',
  asyncHandler(async (req, res) => {
    const { readings } = parse(readingsSchema, req.body);
    const now = Date.now();
    for (const r of readings) {
      if (r.recordedAt && Date.parse(r.recordedAt) > now + 5 * 60000) throw badRequest('recordedAt is in the future — check the device clock.');
    }
    res.status(201).json(await ingestReadings(req.device, readings));
  }),
);

const logSchema = z.object({
  eventType: z.string().trim().min(1).max(50),
  description: z.string().trim().min(1).max(500),
  status: z.enum(['info', 'success', 'warning', 'error']).default('info'),
});

router.post(
  '/logs',
  asyncHandler(async (req, res) => {
    const data = parse(logSchema, req.body);
    const log = await logDevice({ deviceId: req.device.id, ...data, source: req.device.isSimulated ? 'simulated' : 'device' });
    res.status(201).json({ id: log.id });
  }),
);

router.get(
  '/commands',
  asyncHandler(async (req, res) => {
    const valves = await db.list(C.valves, { where: [['deviceId', '==', req.device.id]] });
    const commands = valves
      .filter((v) => v.commandStatus === 'pending')
      .map((v) => ({ type: 'valve', valveId: v.id, commandId: v.commandId, state: v.requestedState, requestedAt: v.requestedAt }));
    // Repeated until the job finishes, so a device that rebooted mid-update can resume.
    const fw = await activeFirmwareUpdate(req.device.id);
    if (fw) commands.push({ type: 'firmware', updateId: fw.id, version: fw.targetVersion, url: fw.url, sha256: fw.sha256, status: fw.status, requestedAt: fw.requestedAt });
    // Current sensor calibration; apply it when config.version differs from the
    // one the device last applied, then report that version in the heartbeat.
    res.json({ commands, config: await deviceConfig(req.device.id), valveId: valves[0]?.id ?? null });
  }),
);

const ackSchema = z.object({
  valveId: z.string().min(1),
  commandId: z.string().min(1),
  state: z.enum(['open', 'closed']),
  success: z.boolean(),
  message: z.string().max(300).optional(),
  // Only true when the hardware verified the valve position (e.g. a reed/limit switch).
  positionConfirmed: z.boolean().optional().default(false),
});

router.post(
  '/valve-ack',
  asyncHandler(async (req, res) => {
    const data = parse(ackSchema, req.body);
    const valve = await db.get(C.valves, data.valveId);
    if (!valve || valve.deviceId !== req.device.id) throw notFound('Valve');
    res.json(await acknowledgeValveCommand({ valve, ...data }));
  }),
);

const firmwareStatusSchema = z.object({
  updateId: z.string().min(1),
  status: z.enum(['downloading', 'installing', 'installed', 'failed']),
  message: z.string().trim().max(300).optional().default(''),
});

router.post(
  '/firmware-status',
  asyncHandler(async (req, res) => {
    const data = parse(firmwareStatusSchema, req.body);
    const job = await db.get(C.firmwareUpdates, data.updateId);
    if (!job || job.deviceId !== req.device.id) throw notFound('Firmware update');
    if (!['pending', 'downloading', 'installing'].includes(job.status)) throw badRequest(`This update is already ${job.status}.`);
    const updated = await setFirmwareStatus(job, req.device, data);
    res.json({ id: updated.id, status: updated.status });
  }),
);

export default router;
