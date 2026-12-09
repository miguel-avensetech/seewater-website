// Shared devices: one set of hardware, every homeowner account. Uses the in-memory driver
// and the real API routes, so it runs without the Firebase emulators: npm run test:local
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { initDb, db, C } from '../src/db/index.js';
import { createLocalDriver } from '../src/db/localDriver.js';
import { createApp } from '../src/app.js';
import { signHomeownerToken } from '../src/middleware/homeownerAuth.js';
import { issueActivationCode } from '../src/services/activationCodes.js';
import { saveSettings } from '../src/services/settings.js';
import { SHARED_HOUSE_ID, applySharing } from '../src/services/sharing.js';
import { deleteHomeowner } from '../src/services/freshStart.js';
import { usageDocId } from '../src/services/ingest.js';
import { dayKey } from '../src/lib/time.js';

let app;
let ana;
let ben;
let main;
let piezo;
let reads = 0;

const as = (u) => ({
  get: (p) => request(app).get(`/api/mobile${p}`).set('authorization', `Bearer ${u.token}`),
  post: (p, b = {}) => request(app).post(`/api/mobile${p}`).set('authorization', `Bearer ${u.token}`).send(b),
});
const dev = (u) => ({
  get: (p) => request(app).get(`/api/device-api${p}`).set('x-device-id', u.deviceId).set('x-device-key', u.deviceKey),
  post: (p, b = {}) => request(app).post(`/api/device-api${p}`).set('x-device-id', u.deviceId).set('x-device-key', u.deviceKey).send(b),
});

async function addUser(fullName) {
  const user = await db.create(C.users, { fullName, email: `${fullName.toLowerCase()}@example.com`, address: 'Lahug, Cebu City', status: 'active', passwordHash: bcrypt.hashSync('Water12345', 4), tokenVersion: 0, createdAt: new Date().toISOString() });
  return { ...user, token: signHomeownerToken(user) };
}
async function link(u, d) {
  const res = await as(u).post('/devices/link', { activationCode: d.code });
  assert.equal(res.status, 201, JSON.stringify(res.body));
}
async function register(deviceName, sensors, withValve) {
  const d = await db.create(C.devices, { deviceName, deviceType: 'esp32_gateway', houseId: null, activationStatus: 'pending', connectionStatus: 'not_activated', lastOnline: null, isSimulated: false, registeredAt: new Date().toISOString() });
  for (const sensorType of sensors) await db.create(C.sensors, { sensorType, sensorLocation: 'Main line', deviceId: d.id, houseId: null, status: 'active', calibrationFactor: 7.5, installedAt: new Date().toISOString() });
  if (withValve) await db.create(C.valves, { deviceId: d.id, houseId: null, status: 'unknown', commandStatus: 'none', controlType: 'manual', lastUpdated: new Date().toISOString() });
  return { ...d, code: (await issueActivationCode(d.id, null)).id };
}
async function activate(d) {
  const res = await request(app).post('/api/device-api/activate').send({ activationCode: d.code });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { ...d, ...res.body };
}

before(async () => {
  const local = createLocalDriver({ file: ':memory:' });
  initDb({ ...local, async list(...a) { const r = await local.list(...a); reads += r.length; return r; } });
  app = createApp();
  await saveSettings({ sharedDevicesEnabled: true, deviceOfflineAlertsEnabled: true });
  ana = await addUser('Ana');
  ben = await addUser('Ben');
  main = await activate(await register('Main unit', ['flow'], true));
  piezo = await activate(await register('Piezo-A', ['vibration'], false));
  for (const u of [ana, ben]) for (const d of [main, piezo]) await link(u, d);
});

test('a new user has no unit until they link one with its activation code', async () => {
  const fay = await addUser('Fay');
  assert.equal((await as(fay).get('/devices')).body.items.length, 0);
  assert.equal((await as(fay).get('/home')).body.hasDevice, false);
  await link(fay, main);
  assert.deepEqual((await as(fay).get('/devices')).body.items.map((d) => d.deviceName), ['Main unit']);
  await db.update(C.users, fay.id, { linkedDeviceIds: [] }); // keep the rest of the file to Ana and Ben
  await db.update(C.devices, main.id, { activeUserId: ana.id });
  for (const u of [ana, ben]) {
    const { body } = await as(u).get('/devices');
    assert.deepEqual(body.items.map((d) => d.deviceName).sort(), ['Main unit', 'Piezo-A']);
    assert.ok(body.items.every((d) => d.house.shared));
  }
});

test('a unit nobody activated is not shown', async () => {
  await register('Spare', ['flow'], true);
  assert.equal((await as(ana).get('/devices')).body.items.length, 2);
});

test('heartbeat: online, valve state known before any command, controller link reported', async () => {
  await dev(main).post('/heartbeat', { signalStrength: -50, controllerConnected: true, valveState: 'open' });
  await dev(piezo).post('/heartbeat', { signalStrength: -50 });
  const { body } = await as(ben).get('/valves');
  assert.equal(body.items[0].status, 'open');
  assert.equal(body.items[0].device.connectionStatus, 'online');
});

test('stored data is individual: only the active user gets litres, history and alerts', async () => {
  const flow = main.sensors[0].id;
  const use = await as(ana).post(`/devices/${main.id}/use`);
  assert.equal(use.status, 200, JSON.stringify(use.body));
  assert.equal(use.body.device.activeForMe, true);
  const r = await dev(main).post('/readings', { readings: [{ sensorId: flow, flowRate: 30, waterUsage: 12 }] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const a = (await as(ana).get('/home')).body;
  assert.equal(a.current.flowRate, 30);
  assert.equal(a.usage.todayLiters, 12);
  assert.equal(a.activeAlerts[0].alertType, 'high_flow');
  assert.equal(a.unreadCount, 1);
  const b = (await as(ben).get('/home')).body;
  assert.equal(b.current.flowRate, 30, 'live flow is still visible to everyone');
  assert.equal(b.usage.todayLiters, 0);
  assert.equal(b.activeAlerts.length, 0);
  assert.equal(b.unreadCount, 0);
  assert.equal(b.devices.find((d) => d.id === main.id).activeUserName, 'Ana');
  assert.equal((await as(ana).get('/monitoring')).body.readings.length, 1);
  assert.equal((await as(ben).get('/monitoring')).body.readings.length, 0);
});

test('taking over a unit: new data goes to the new user, old data stays with the old one', async () => {
  const flow = main.sensors[0].id;
  await as(ben).post(`/devices/${main.id}/use`);
  await dev(main).post('/readings', { readings: [{ sensorId: flow, flowRate: 3, waterUsage: 5 }] });
  assert.equal((await as(ana).get('/home')).body.usage.todayLiters, 12);
  assert.equal((await as(ben).get('/home')).body.usage.todayLiters, 5);
  assert.equal((await as(ben).get('/insights')).body.totals.liters, 5);
  assert.equal((await as(ana).get('/alerts')).body.total, 1);
  assert.equal((await as(ben).get('/alerts')).body.total, 0);
});

test('a user added later sees the units live, but none of the others\' data', async () => {
  const cai = await addUser('Cai');
  assert.equal((await as(cai).get('/devices')).body.items.length, 0);
  await link(cai, main);
  await link(cai, piezo);
  const home = (await as(cai).get('/home')).body;
  assert.equal(home.current.flowRate, 3);
  assert.equal(home.usage.todayLiters, 0);
  assert.equal((await as(cai).get('/alerts')).body.total, 0);
});

test('leak rule works across units (piezo unit + flow on the main unit)', async () => {
  const id = piezo.sensors[0].id;
  await as(ben).post(`/devices/${piezo.id}/use`);
  await dev(main).post('/readings', { readings: [{ sensorId: main.sensors[0].id, flowRate: 3, waterUsage: 0.1 }] });
  await db.set(C.vibrationBaselines, id, { sensorId: id, baselineValue: 20, acceptableRange: 10, status: 'active' });
  const r = await dev(piezo).post('/readings', { readings: [{ sensorId: id, vibrationLevel: 900 }] });
  assert.equal(r.body.alerts.length, 1, JSON.stringify(r.body));
  assert.ok((await as(ben).get('/home')).body.activeAlerts.some((a) => a.alertType === 'possible_leak'));
  assert.ok(!(await as(ana).get('/home')).body.activeAlerts.some((a) => a.alertType === 'possible_leak'));
});

test('any user controls the valve; only one command waits at a time', async () => {
  const valve = (await as(ana).get('/valves')).body.items[0];
  const [a, b] = await Promise.all([as(ana).post(`/valves/${valve.id}/command`, { action: 'close' }), as(ben).post(`/valves/${valve.id}/command`, { action: 'open' })]);
  assert.deepEqual([a.status, b.status].sort(), [202, 409]);
  // A heartbeat meanwhile does not overwrite the command in progress.
  await dev(main).post('/heartbeat', { valveState: 'open' });
  const { body } = await dev(main).get('/commands');
  const cmd = body.commands[0];
  const ack = await dev(main).post('/valve-ack', { valveId: cmd.valveId, commandId: cmd.commandId, state: cmd.state, success: true });
  assert.equal(ack.status, 200);
  const winner = a.status === 202 ? ana : ben;
  for (const u of [ana, ben]) {
    const v = (await as(u).get('/valves')).body.items[0];
    assert.equal(v.status, cmd.state);
    assert.equal(v.commands.length, 1);
    assert.equal(v.commands[0].status, 'acknowledged');
    assert.equal(v.commands[0].mine, u === winner);
  }
  const again = await as(ben).post(`/valves/${valve.id}/command`, { action: 'open' });
  assert.equal(again.status, 202);
  assert.equal((await as(ana).post(`/valves/${valve.id}/cancel`)).status, 200);
});

test('a silent Uno is "no data", not a current flow', async () => {
  await dev(main).post('/heartbeat', { controllerConnected: false });
  const d = (await as(ana).get('/devices')).body.items.find((x) => x.deviceName === 'Main unit');
  assert.equal(d.flow.flowRate, null);
  assert.equal(d.controllerConnected, false);
  await dev(main).post('/heartbeat', { controllerConnected: true });
});

test('every user may enter the activation code; it is never used up', async () => {
  for (const u of [ana, ben]) {
    const res = await as(u).post('/devices/link', { activationCode: main.code });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  }
  assert.equal((await as(ana).post('/devices/link', { activationCode: 'SW-AAAA-BBBB' })).status, 400);
  assert.equal((await db.get(C.devices, main.id)).houseId, SHARED_HOUSE_ID);
});

test('polling cost does not grow with stored history', async () => {
  const flow = main.sensors[0].id;
  for (let i = 0; i < 300; i++) await db.create(C.sensorReadings, { sensorId: flow, deviceId: main.id, houseId: SHARED_HOUSE_ID, readingType: 'flow', flowRate: 1, waterUsage: 0.1, recordedAt: new Date(Date.now() - (300 - i) * 30000).toISOString(), source: 'device' });
  const { recentReadings } = await import('../src/services/recent.js');
  await recentReadings(new Date(Date.now() - 86400000).toISOString()); // picks the backdated rows up
  reads = 0;
  for (let i = 0; i < 5; i++) await as(ana).get('/home');
  console.log(`  documents listed per /home poll: ${reads / 5}`);
  assert.ok(reads / 5 < 60, `${reads / 5} documents per poll`);
});

test('deleting a homeowner leaves the shared devices alone', async () => {
  await deleteHomeowner(await db.get(C.users, ben.id), null);
  assert.equal((await as(ana).get('/devices')).body.items.length, 2);
  assert.equal((await as(ben).get('/devices')).status, 401);
});

test('a private unit stays private, and the switch turns sharing off and on', async () => {
  const house = await db.create(C.houses, { userId: ana.id, houseName: 'Ana Residence', address: 'Lahug, Cebu City' });
  await db.update(C.devices, piezo.id, { houseId: house.id });
  const dan = await addUser('Dan');
  await link(dan, main);
  assert.deepEqual((await as(dan).get('/devices')).body.items.map((d) => d.deviceName), ['Main unit']);
  await saveSettings({ sharedDevicesEnabled: false });
  await applySharing(false);
  assert.equal((await as(dan).get('/devices')).body.items.length, 0);
  assert.equal((await as(ana).get('/devices')).body.items.length, 1);
  const valve = (await db.list(C.valves)).find((v) => v.deviceId === main.id);
  assert.equal((await as(dan).post(`/valves/${valve.id}/command`, { action: 'close' })).status, 404);
  await saveSettings({ sharedDevicesEnabled: true });
  await applySharing(true);
  assert.equal((await as(dan).get('/devices')).body.items.length, 1);
});

test('unstamped data (from a server that does not stamp the user) never moves to a new user', async () => {
  // What an older server writes: no userId on the reading, the daily total or the alert.
  const flow = main.sensors[0].id;
  const before = new Date(Date.now() - 60000).toISOString();
  await db.create(C.waterUsage, { houseId: SHARED_HOUSE_ID, sensorId: flow, date: dayKey(new Date()), source: 'device', litersUsed: 40, flowRateSum: 0, peakFlowRate: 0, readingsCount: 1, recordedAt: before }, usageDocId(SHARED_HOUSE_ID, dayKey(new Date()), 'device'));
  await db.create(C.sensorReadings, { sensorId: flow, deviceId: main.id, houseId: SHARED_HOUSE_ID, readingType: 'flow', flowRate: 4, waterUsage: 40, recordedAt: before, source: 'device' });
  await db.create(C.alerts, { sensorId: flow, deviceId: main.id, houseId: SHARED_HOUSE_ID, alertType: 'high_flow', severityLevel: 'warning', alertStatus: 'open', source: 'device', createdAt: before });

  const eve = await addUser('Eve');
  await link(eve, main);
  await as(eve).post(`/devices/${main.id}/use`);
  let home = (await as(eve).get('/home')).body;
  assert.equal(home.usage.todayLiters, 0, 'a new user starts with fresh data');
  assert.equal((await as(eve).get('/alerts')).body.total, 0);

  // Water used after Eve took over counts for her, even when not stamped.
  await db.create(C.sensorReadings, { sensorId: flow, deviceId: main.id, houseId: SHARED_HOUSE_ID, readingType: 'flow', flowRate: 2, waterUsage: 1.5, recordedAt: new Date(Date.now() + 1000).toISOString(), source: 'device' });
  home = (await as(eve).get('/home')).body;
  assert.equal(home.usage.todayLiters, 1.5);
});
