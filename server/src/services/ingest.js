import { config } from '../config.js';
import { db, C } from '../db/index.js';
import { badRequest } from '../lib/errors.js';
import { dayKey, nowIso } from '../lib/time.js';
import { logDevice, logSystem } from './activity.js';
import { getSettings } from './settings.js';
import { primarySensor } from '../lib/sensors.js';
import { classifyFlow, getThresholdProfile, getVibrationBaseline, vibrationLimit } from './thresholds.js';
import { requestValveCommand } from './valves.js';
import { notifyHousehold, notifyUser } from './notify.js';
import { shareIfUnassigned } from './sharing.js';
import { checkDailyUsageLimit } from './usageLimit.js';
import { completeFirmwareFromHeartbeat } from './firmware.js';

// Readings are classified by origin on the server — never trusted from the payload.
const sourceOf = (device) => (device.isSimulated ? 'simulated' : 'device');

// The valve controller's own report (heartbeat): keeps the stored state true after a power
// cut or a manual switch, and shows the state before the first command. A command in
// progress is settled by its acknowledgement instead.
async function syncValveState(device, state) {
  const [valve] = await db.list(C.valves, { where: [['deviceId', '==', device.id]] });
  if (!valve || valve.commandStatus === 'pending' || valve.status === state) return;
  await db.update(C.valves, valve.id, { status: state, positionConfirmed: false, lastUpdated: nowIso() });
  await logDevice({ deviceId: device.id, eventType: 'valve_state_reported', description: `Valve controller reports the valve ${state} (was ${valve.status ?? 'unknown'})`, status: 'info', source: sourceOf(device) });
}

export async function recordHeartbeat(device, { firmwareVersion, signalStrength, batteryLevel, configVersion, controllerConnected, valveState }) {
  device = await shareIfUnassigned(device);
  const wasOnline = device.connectionStatus === 'online';
  const source = sourceOf(device);
  const patch = {
    lastOnline: nowIso(),
    connectionStatus: 'online',
    ...(firmwareVersion && { firmwareVersion }),
    ...(signalStrength != null && { signalStrength }),
    ...(batteryLevel != null && { batteryLevel }),
    // Arduino Uno (flow sensor + valve relay) answering on the serial link; null = not reported.
    ...(controllerConnected != null && { controllerConnected }),
    ...(configVersion && { appliedConfigVersion: configVersion, configAppliedAt: nowIso() }),
  };
  await db.update(C.devices, device.id, patch);
  await db.create(C.deviceStatusHistory, {
    deviceId: device.id,
    status: 'online',
    signalStrength: signalStrength ?? null,
    batteryLevel: batteryLevel ?? null,
    recordedAt: patch.lastOnline,
  });

  if (valveState) await syncValveState(device, valveState);
  if (firmwareVersion) await completeFirmwareFromHeartbeat(device, firmwareVersion);
  if (firmwareVersion && device.firmwareVersion && firmwareVersion !== device.firmwareVersion) {
    await logDevice({ deviceId: device.id, eventType: 'firmware_updated', description: `Firmware ${device.firmwareVersion} → ${firmwareVersion}`, status: 'success', source });
    await logSystem({ category: 'system_update', action: 'firmware_updated', description: `${device.deviceName} updated to firmware ${firmwareVersion}`, status: 'success', deviceId: device.id, houseId: device.houseId, source });
  }
  if (!wasOnline) {
    await logDevice({ deviceId: device.id, eventType: 'connected', description: `${device.deviceName} connected`, status: 'success', source });
    await logSystem({ category: 'connectivity', action: 'device_online', description: `${device.deviceName} is online`, status: 'success', deviceId: device.id, houseId: device.houseId, source });
    // A reconnect clears the device's outstanding offline alerts.
    const offline = await db.list(C.alerts, { where: [['deviceId', '==', device.id]] });
    for (const a of offline) {
      if (a.alertType === 'device_offline' && a.alertStatus !== 'resolved') {
        await db.update(C.alerts, a.id, { alertStatus: 'resolved', resolvedAt: patch.lastOnline, resolvedBy: null, resolutionNote: 'Device reconnected' });
      }
    }
  }
}

// Litres are kept per user: the device's active user gets their own daily total.
export const usageDocId = (houseId, day, source, userId) => `${houseId}_${day}_${source}${userId ? `_${userId}` : ''}`;

async function addToDailyUsage({ houseId, userId, sensorId, liters, flowRate, at, source }) {
  const id = usageDocId(houseId, dayKey(at), source, userId);
  const existing = await db.get(C.waterUsage, id);
  if (existing) {
    await db.update(C.waterUsage, id, {
      litersUsed: existing.litersUsed + liters,
      peakFlowRate: Math.max(existing.peakFlowRate, flowRate ?? 0),
      flowRateSum: existing.flowRateSum + (flowRate ?? 0),
      readingsCount: existing.readingsCount + 1,
      recordedAt: at,
    });
  } else {
    await db.create(
      C.waterUsage,
      { houseId, userId: userId ?? null, sensorId, date: dayKey(at), litersUsed: liters, peakFlowRate: flowRate ?? 0, flowRateSum: flowRate ?? 0, readingsCount: 1, source, recordedAt: at },
      id,
    );
  }
}

// ---------- Continuous flow: "Are you using water?" ----------
// Water running without a break for CONTINUOUS_FLOW_MINUTES makes the app ask the household
// whether someone is using water. "Yes" closes the question (asked again after another
// REASK_MINUTES of the same run); "No" turns it into a possible-leak alert.
export const CONTINUOUS_FLOW_MINUTES = Number(process.env.CONTINUOUS_FLOW_MINUTES || 30);
const REASK_MINUTES = 60;

async function checkContinuousFlow({ sensor, device, flowRate, at, settings }) {
  const flowing = flowRate >= (settings.leakMinFlowLpm ?? 0.3);
  const runStart = flowing ? sensor.flowRunStartedAt ?? at : null;
  if (runStart !== (sensor.flowRunStartedAt ?? null)) {
    await db.update(C.sensors, sensor.id, { flowRunStartedAt: runStart });
    sensor.flowRunStartedAt = runStart;
  }
  if (!runStart) return null;
  const minutes = (Date.parse(at) - Date.parse(runStart)) / 60000;
  if (minutes < CONTINUOUS_FLOW_MINUTES) return null;
  // Already asked during this run: wait for the answer, or REASK_MINUTES after a "yes".
  const lastAsk = sensor.flowQuestionAt && sensor.flowQuestionAt >= runStart ? sensor.flowQuestionAt : null;
  if (lastAsk) {
    const open = (await db.list(C.alerts, { where: [['sensorId', '==', sensor.id]] })).some((a) => a.alertType === 'continuous_flow' && a.alertStatus === 'open');
    if (open || Date.now() - Date.parse(lastAsk) < REASK_MINUTES * 60000) return null;
  }
  await db.update(C.sensors, sensor.id, { flowQuestionAt: nowIso() });
  sensor.flowQuestionAt = nowIso();
  const mins = Math.round(minutes);
  return raiseAlert({
    sensor,
    device,
    alertType: 'continuous_flow',
    severityLevel: 'warning',
    description: `Water has been flowing without a break for ${mins} minutes (now ${flowRate.toFixed(1)} L/min). Is someone using water right now?`,
    category: 'high_flow',
    metrics: { flowRate, continuousMinutes: mins, flowStartedAt: runStart },
  });
}

/** The household's answer to a continuous-flow question. "No" raises a possible leak. */
export async function answerContinuousFlow(alert, usingWater, user) {
  const at = nowIso();
  const answer = usingWater ? 'using_water' : 'not_using_water';
  await db.update(C.alerts, alert.id, { alertStatus: 'resolved', resolvedAt: at, homeownerAnswer: answer, answeredBy: user.id, answeredAt: at });
  await logSystem({ category: 'high_flow', action: `continuous_flow_${answer}`, description: `${user.fullName}: ${usingWater ? 'someone is using water' : 'no one is using water'} (continuous flow alert)`, status: 'info', deviceId: alert.deviceId, houseId: alert.houseId });
  if (usingWater) return { leakAlert: null };

  const [sensor, device, settings] = await Promise.all([db.get(C.sensors, alert.sensorId), db.get(C.devices, alert.deviceId), getSettings()]);
  const m = alert.metrics ?? {};
  const leak = await raiseAlert({
    sensor,
    device,
    alertType: 'possible_leak',
    severityLevel: 'critical',
    description: `Possible leak: water has been flowing for ${m.continuousMinutes ?? CONTINUOUS_FLOW_MINUTES}+ minutes${m.flowRate != null ? ` (${Number(m.flowRate).toFixed(1)} L/min)` : ''} and the household says no one is using water.`,
    category: 'possible_leak',
    metrics: { flowRate: m.flowRate ?? null, continuousMinutes: m.continuousMinutes ?? null, leakMinFlowRate: settings.leakMinFlowLpm, reportedByHomeowner: true },
  });
  if (settings.autoShutoffOnCriticalLeak) {
    const valve = (await db.list(C.valves, { where: [['deviceId', '==', device.id]] }))[0] ?? (await db.list(C.valves, { where: [['houseId', '==', device.houseId]] }))[0];
    if (valve && valve.commandStatus !== 'pending' && valve.status !== 'closed') {
      await requestValveCommand({ valveId: valve.id, action: 'close', reason: `Automatic shutoff: alert ${leak.id}`, actorType: 'automatic', emergency: true });
    }
  }
  return { leakAlert: leak };
}

async function hasRecentOpenAlert({ sensorId, alertType, cooldownMinutes }) {
  const since = new Date(Date.now() - cooldownMinutes * 60000).toISOString();
  const open = await db.list(C.alerts, { where: [['sensorId', '==', sensorId]] });
  return open.some((a) => a.alertType === alertType && a.alertStatus !== 'resolved' && a.createdAt >= since);
}

async function raiseAlert({ sensor, device, alertType, severityLevel, description, possibleLeakArea = null, category, metrics = null }) {
  const source = sourceOf(device);
  const alert = await db.create(C.alerts, {
    sensorId: sensor.id,
    deviceId: device.id,
    houseId: device.houseId,
    userId: device.activeUserId ?? null, // only the active user sees and is told about it
    alertType,
    possibleLeakArea,
    severityLevel,
    description,
    alertStatus: 'open',
    metrics,
    source,
    createdAt: nowIso(),
  });
  await logSystem({ category, action: `${alertType}_detected`, description, status: severityLevel, deviceId: device.id, houseId: device.houseId, source });

  const notice = {
    alertId: alert.id,
    title: alertType === 'possible_leak' ? 'Possible leak detected' : alertType === 'continuous_flow' ? 'Water running for 30+ minutes — are you using water?' : 'High water flow detected',
    message: description,
    notificationType: alertType,
  };
  if (device.activeUserId) await notifyUser(device.activeUserId, notice);
  else await notifyHousehold(device.houseId, notice);
  return alert;
}

/**
 * Stores a batch of readings from one device and evaluates them against the
 * sensor's threshold profile and vibration baseline.
 *
 * Leak rule (manuscript ch. 2–3): a possible leak requires BOTH vibration above
 * the baseline limit AND continuous water flow. Vibration without flow is
 * treated as environmental noise and only logged as a sensor event.
 */
export async function ingestReadings(device, allReadings) {
  device = await shareIfUnassigned(device);
  // Readings are stored even before a homeowner links the device (houseId null), so a
  // powered unit reaches the database right away. Water usage, alerts and automatic
  // shutoff need a household and start once the device is linked.
  const housed = Boolean(device.houseId);
  // Each piezo keeps its own data: vibration for a piezo that isn't the device's active
  // one (e.g. sent in the seconds before the ESP32 picks up a sensor switch) is dropped.
  const activePiezo = device.activePiezoSensorId ?? null;
  const readings = allReadings.filter((r) => !(activePiezo && r.vibrationLevel != null && r.flowRate == null && r.sensorId !== activePiezo));
  const ignored = allReadings.length - readings.length;
  if (!readings.length) return { stored: 0, alerts: [], ignored };
  const settings = await getSettings();
  const source = sourceOf(device);
  const sensors = await db.list(C.sensors, { where: [['deviceId', '==', device.id]] });
  const byId = new Map(sensors.map((s) => [s.id, s]));

  const unknown = readings.filter((r) => !byId.has(r.sensorId));
  if (unknown.length) throw badRequest(`Unknown sensor for this device: ${unknown[0].sensorId}`);

  // Flow measured in this batch, used to corroborate vibration readings.
  let batchFlow = null;
  for (const r of readings) {
    if (byId.get(r.sensorId).sensorType === 'flow' && r.flowRate != null) batchFlow = Math.max(batchFlow ?? 0, r.flowRate);
  }
  // The flow sensor can be on another ESP32 in the same house (main unit = flow + valve,
  // piezo units = vibration only), so look for flow across the whole household.
  const flowSensor =
    sensors.find((s) => s.sensorType === 'flow') ??
    (housed ? primarySensor((await db.list(C.sensors, { where: [['houseId', '==', device.houseId]] })).filter((s) => s.sensorType === 'flow'), 'flow') : null);
  const recentFlow =
    batchFlow ??
    (flowSensor?.lastReadingAt && Date.now() - Date.parse(flowSensor.lastReadingAt) < 2 * 60000 ? flowSensor.lastFlowRate : null);

  const stored = [];
  const alerts = [];

  for (const r of readings) {
    const sensor = byId.get(r.sensorId);
    const recordedAt = r.recordedAt ? new Date(r.recordedAt).toISOString() : nowIso();
    const { expireAt, ...doc } = await db.create(C.sensorReadings, {
      sensorId: sensor.id,
      sensorCode: sensor.sensorCode ?? null, // e.g. "Piezo-A" — each piezo's readings are labelled
      deviceId: device.id,
      houseId: device.houseId ?? null,
      userId: device.activeUserId ?? null, // stored data is individual: the active user's
      readingType: sensor.sensorType,
      flowRate: r.flowRate ?? null,
      vibrationLevel: r.vibrationLevel ?? null,
      waterUsage: r.waterUsage ?? null,
      recordedAt,
      source,
      // Raw readings expire via a Firestore TTL policy; daily totals live in waterUsage.
      expireAt: new Date(Date.parse(recordedAt) + config.readingRetentionDays * 86400000),
    });
    stored.push(doc);

    await db.update(C.sensors, sensor.id, {
      lastReadingAt: recordedAt,
      ...(r.flowRate != null && { lastFlowRate: r.flowRate }),
      ...(r.vibrationLevel != null && { lastVibrationLevel: r.vibrationLevel }),
    });

    if (!housed) continue; // stored only; usage/alerts start once the device is linked

    if (sensor.sensorType === 'flow') {
      if (r.flowRate != null) {
        const asked = await checkContinuousFlow({ sensor, device, flowRate: r.flowRate, at: recordedAt, settings });
        if (asked) alerts.push(asked);
      }
      if (r.waterUsage != null) {
        await addToDailyUsage({ houseId: device.houseId, userId: device.activeUserId ?? null, sensorId: sensor.id, liters: r.waterUsage, flowRate: r.flowRate, at: recordedAt, source });
        await checkDailyUsageLimit(device.houseId, recordedAt, device.activeUserId ?? null);
      }
      const profile = await getThresholdProfile(sensor, settings);
      const level = classifyFlow(r.flowRate, profile);
      if (settings.highFlowAlertsEnabled && (level === 'high' || level === 'critical')) {
        const cooldownMinutes = settings.alertCooldownMinutes;
        if (!(await hasRecentOpenAlert({ sensorId: sensor.id, alertType: 'high_flow', cooldownMinutes }))) {
          alerts.push(
            await raiseAlert({
              sensor,
              device,
              alertType: 'high_flow',
              severityLevel: level === 'critical' ? 'critical' : 'warning',
              description: `Flow of ${r.flowRate.toFixed(1)} L/min at ${sensor.sensorLocation} exceeds the ${level === 'critical' ? 'critical' : 'warning'} level (${level === 'critical' ? profile.criticalLevel : profile.warningLevel} L/min).`,
              category: 'high_flow',
              metrics: { flowRate: r.flowRate, expectedMaxFlowRate: level === 'critical' ? profile.criticalLevel : profile.warningLevel, warningLevel: profile.warningLevel, criticalLevel: profile.criticalLevel },
            }),
          );
        }
      }
    }

    if (sensor.sensorType === 'vibration' && r.vibrationLevel != null) {
      const baseline = await getVibrationBaseline(sensor.id);
      const limit = vibrationLimit(baseline);
      if (limit != null && r.vibrationLevel > limit) {
        const flowing = recentFlow != null && recentFlow >= settings.leakMinFlowLpm;
        if (!flowing) {
          await logDevice({ deviceId: device.id, eventType: 'vibration_ignored', description: `Vibration ${r.vibrationLevel} above limit ${limit} with no water flow — treated as environmental noise.`, status: 'info', source });
        } else if (settings.leakAlertsEnabled) {
          const cooldownMinutes = settings.alertCooldownMinutes;
          if (!(await hasRecentOpenAlert({ sensorId: sensor.id, alertType: 'possible_leak', cooldownMinutes }))) {
            const critical = r.vibrationLevel > limit * 1.5;
            const alert = await raiseAlert({
              sensor,
              device,
              alertType: 'possible_leak',
              severityLevel: critical ? 'critical' : 'warning',
              possibleLeakArea: sensor.sensorLocation,
              description: `Abnormal pipe vibration (${r.vibrationLevel} vs limit ${limit}) with continuous flow of ${recentFlow.toFixed(1)} L/min near ${sensor.sensorLocation}.`,
              category: 'possible_leak',
              metrics: { vibrationLevel: r.vibrationLevel, vibrationLimit: limit, baselineValue: baseline.baselineValue, flowRate: recentFlow, leakMinFlowRate: settings.leakMinFlowLpm },
            });
            alerts.push(alert);
            if (critical && settings.autoShutoffOnCriticalLeak) {
              // The valve can be on another unit of the same house (main unit).
              const valve = (await db.list(C.valves, { where: [['deviceId', '==', device.id]] }))[0] ?? (await db.list(C.valves, { where: [['houseId', '==', device.houseId]] }))[0];
              if (valve && valve.commandStatus !== 'pending' && valve.status !== 'closed') {
                await requestValveCommand({ valveId: valve.id, action: 'close', reason: `Automatic shutoff: alert ${alert.id}`, actorType: 'automatic', emergency: true });
              }
            }
          }
        }
      }
    }
  }

  if (device.connectionStatus !== 'online') await recordHeartbeat(device, {});
  else await db.update(C.devices, device.id, { lastOnline: nowIso() });
  return { stored: stored.length, alerts: alerts.map((a) => a.id), ignored };
}
