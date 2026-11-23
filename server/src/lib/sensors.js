// A device can have several sensors of one type (e.g. piezo Sensor-A, Sensor-B) but
// the ESP32 streams one piezo at a time: the device's active piezo
// (device.activePiezoSensorId, chosen in Admin → Sensor Calibration). Without an
// active piezo, prefer the active sensor that reported most recently.
export function primarySensor(sensors, sensorType, activeId = null) {
  const ofType = sensors.filter((s) => s.sensorType === sensorType);
  if (activeId) {
    const chosen = ofType.find((s) => s.id === activeId);
    if (chosen) return chosen;
  }
  const active = ofType.filter((s) => s.status !== 'inactive');
  const pool = active.length ? active : ofType;
  return pool.reduce((best, s) => ((s.lastReadingAt ?? '') > (best?.lastReadingAt ?? '') ? s : best), pool[0]);
}

// Piezo-A, Piezo-B, … Piezo-Z, Piezo-AA, … — the next code not used yet.
export function nextSensorCode(usedCodes, prefix = 'Piezo') {
  const used = new Set(usedCodes.filter(Boolean));
  for (let n = 0; ; n++) {
    let label = '';
    for (let k = n; k >= 0; k = Math.floor(k / 26) - 1) label = String.fromCharCode(65 + (k % 26)) + label;
    const code = `${prefix}-${label}`;
    if (!used.has(code)) return code;
  }
}

// Piezo codes are unique across a whole household (all its ESP32s), so one unit's piezo
// is Piezo-A and the other unit's is Piezo-B — never two "Piezo-A"s.
// Devices not yet linked to a house are counted on their own.
export async function nextPiezoCodeFor(db, C, device) {
  const pool = device.houseId
    ? await db.list(C.sensors, { where: [['houseId', '==', device.houseId]] })
    : await db.list(C.sensors, { where: [['deviceId', '==', device.id]] });
  return nextSensorCode(pool.filter((s) => s.sensorType === 'vibration').map((s) => s.sensorCode));
}

// "Sensor-A · Main line" (or just the code when the name is the code).
export const sensorLabel = (s) => (s.sensorCode && s.sensorLocation && s.sensorLocation !== s.sensorCode ? `${s.sensorCode} · ${s.sensorLocation}` : s.sensorCode || s.sensorLocation);
