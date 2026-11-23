// Gives every piezo that has no code one (Sensor-A, Sensor-B, … per device, in install
// order) and, for devices without an active piezo, makes the most recently reporting
// one active. Only adds fields; nothing is deleted.   npm run assign-sensor-codes
import { initDb, db, C } from '../src/db/index.js';
import { nextSensorCode, primarySensor, sensorLabel } from '../src/lib/sensors.js';
import { flushLive, syncLiveDevice } from '../src/services/live.js';

initDb();
const [devices, sensors] = await Promise.all([db.list(C.devices), db.list(C.sensors, { where: [['sensorType', '==', 'vibration']] })]);
for (const device of devices) {
  const piezos = sensors.filter((s) => s.deviceId === device.id).sort((a, b) => (a.installedAt ?? '').localeCompare(b.installedAt ?? ''));
  if (!piezos.length) continue;
  for (const s of piezos) {
    if (s.sensorCode) continue;
    s.sensorCode = nextSensorCode(piezos.map((p) => p.sensorCode));
    await db.update(C.sensors, s.id, { sensorCode: s.sensorCode });
  }
  if (!device.activePiezoSensorId || !piezos.some((p) => p.id === device.activePiezoSensorId)) {
    const active = primarySensor(piezos, 'vibration');
    await db.update(C.devices, device.id, { activePiezoSensorId: active.id });
    device.activePiezoSensorId = active.id;
  }
  await syncLiveDevice(device.id);
  console.log(`${device.deviceName}: ${piezos.map((p) => `${sensorLabel(p)}${p.id === device.activePiezoSensorId ? ' (active)' : ''}`).join(', ')}`);
}
await flushLive();
process.exit(0);
