import { createHash } from 'node:crypto';
import { db, C } from '../db/index.js';

// Sensor settings the ESP32 applies locally: piezo sensitivity, the flow sensor's
// pulses per L/min, and which piezo it is streaming (activeVibrationSensorId, set by
// the admin). `version` changes whenever a value changes; the device echoes it back
// in its heartbeat (configVersion) once applied, which is how the dashboard knows a
// calibration has reached the hardware.
export function buildDeviceConfig(sensors, device = null) {
  const list = sensors
    .map((s) => ({ id: s.id, sensorType: s.sensorType, sensorCode: s.sensorCode ?? null, sensorLocation: s.sensorLocation, status: s.status ?? 'active', sensitivity: s.sensitivity ?? 1, calibrationFactor: s.calibrationFactor ?? 1 }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const activeVibrationSensorId = device?.activePiezoSensorId ?? null;
  const version = createHash('sha1').update(JSON.stringify({ list, activeVibrationSensorId })).digest('hex').slice(0, 12);
  return { version, activeVibrationSensorId, sensors: list };
}

export async function deviceConfig(deviceId) {
  const [sensors, device] = await Promise.all([db.list(C.sensors, { where: [['deviceId', '==', deviceId]] }), db.get(C.devices, deviceId)]);
  return buildDeviceConfig(sensors, device);
}
