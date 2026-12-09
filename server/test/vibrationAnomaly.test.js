// Vibration anomaly: 10 seconds in the red -> one alert + a notification for each linked user.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { initDb, db, C } from '../src/db/index.js';
import { createLocalDriver } from '../src/db/localDriver.js';
import { observePiezo, resetVibrationWatch, ANOMALY_SECONDS } from '../src/services/vibrationWatch.js';

let device;
let sensorId;
let linked;
let other;

before(async () => {
  initDb(createLocalDriver({ file: ':memory:' }));
  device = await db.create(C.devices, { deviceName: 'Piezo-A', houseId: 'shared-household', activationStatus: 'activated', isSimulated: false });
  sensorId = (await db.create(C.sensors, { sensorType: 'vibration', sensorCode: 'Piezo-A', sensorLocation: 'Kitchen', deviceId: device.id, houseId: 'shared-household' })).id;
  await db.set(C.vibrationBaselines, sensorId, { sensorId, baselineValue: 50, acceptableRange: 50 }); // limit 100
  linked = await db.create(C.users, { fullName: 'Linked', status: 'active', passwordHash: 'x', linkedDeviceIds: [device.id] });
  other = await db.create(C.users, { fullName: 'Not linked', status: 'active', passwordHash: 'x', linkedDeviceIds: [] });
});

beforeEach(() => resetVibrationWatch());

const feed = async (levels, { start = 0, step = 2000 } = {}) => {
  const out = [];
  for (let i = 0; i < levels.length; i++) out.push(await observePiezo({ deviceId: device.id, sensorId, sensorCode: 'Piezo-A', level: levels[i], now: start + i * step }));
  return out.filter(Boolean);
};
const anomalies = async () => (await db.list(C.alerts)).filter((a) => a.alertType === 'vibration_anomaly');

test('red for less than 10 s, or broken by a normal level, raises nothing', async () => {
  assert.equal(ANOMALY_SECONDS, 10);
  assert.equal((await feed([150, 150, 150, 150, 150])).length, 0); // 0..8 s
  assert.equal((await feed([150, 150, 150, 60, 150, 150, 150], { start: 100000 })).length, 0);
  assert.equal((await anomalies()).length, 0);
});

test('a long silence between red levels starts the count again', async () => {
  assert.equal((await feed([150, 150, 150], { start: 200000, step: 9000 })).length, 0);
});

test('10 s in the red raises one alert, notifying only users linked to the unit', async () => {
  const raised = await feed([150, 150, 150, 150, 150, 150, 160, 170], { start: 300000 }); // 0..14 s
  assert.equal(raised.length, 1, 'one alert per red streak');
  const [a] = await anomalies();
  assert.equal(a.severityLevel, 'critical');
  assert.equal(a.userId, null);
  assert.equal(a.metrics.redSeconds, 10);
  const notes = await db.list(C.notifications);
  assert.deepEqual(notes.map((n) => n.userId), [linked.id]);
  assert.ok(!notes.some((n) => n.userId === other.id));
});

test('after the level drops back, a new red streak alerts again', async () => {
  const before = (await anomalies()).length;
  await feed([60], { start: 400000 });
  assert.equal((await feed([150, 150, 150, 150, 150, 150], { start: 402000 })).length, 1);
  assert.equal((await anomalies()).length, before + 1);
});
