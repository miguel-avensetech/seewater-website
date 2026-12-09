// Continuous flow for 30+ minutes asks the household "are you using water?".
// In-memory driver, real API routes: npm run test:local (or node --test this file).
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

let app;
let ana;
let main;
let flowId;

const as = (u) => ({
  get: (p) => request(app).get(`/api/mobile${p}`).set('authorization', `Bearer ${u.token}`),
  post: (p, b = {}) => request(app).post(`/api/mobile${p}`).set('authorization', `Bearer ${u.token}`).send(b),
});
const send = (minutesAgo, flowRate) =>
  request(app)
    .post('/api/device-api/readings')
    .set('x-device-id', main.deviceId)
    .set('x-device-key', main.deviceKey)
    .send({ readings: [{ sensorId: flowId, flowRate, waterUsage: flowRate / 2, recordedAt: new Date(Date.now() - minutesAgo * 60000).toISOString() }] });

async function openQuestions() {
  return (await db.list(C.alerts)).filter((a) => a.alertType === 'continuous_flow' && a.alertStatus === 'open');
}

before(async () => {
  initDb(createLocalDriver({ file: ':memory:' }));
  app = createApp();
  await saveSettings({ sharedDevicesEnabled: true, highFlowAlertsEnabled: false });
  const user = await db.create(C.users, { fullName: 'Ana Cruz', email: 'ana@example.com', address: 'Lahug, Cebu City', status: 'active', passwordHash: bcrypt.hashSync('Water12345', 4), tokenVersion: 0, createdAt: new Date().toISOString() });
  ana = { ...user, token: signHomeownerToken(user) };
  const d = await db.create(C.devices, { deviceName: 'Main unit', deviceType: 'esp32_gateway', houseId: null, activationStatus: 'pending', connectionStatus: 'not_activated', isSimulated: false, registeredAt: new Date().toISOString() });
  flowId = (await db.create(C.sensors, { sensorType: 'flow', sensorLocation: 'Main line', deviceId: d.id, houseId: null, status: 'active', calibrationFactor: 7.5, installedAt: new Date().toISOString() })).id;
  await db.create(C.valves, { deviceId: d.id, houseId: null, status: 'open', commandStatus: 'none', controlType: 'manual', lastUpdated: new Date().toISOString() });
  const code = (await issueActivationCode(d.id, null)).id;
  const res = await request(app).post('/api/device-api/activate').send({ activationCode: code });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  main = { ...d, ...res.body };
  assert.equal((await as(ana).post('/devices/link', { activationCode: code })).status, 201);
  assert.equal((await as(ana).post(`/devices/${d.id}/use`)).status, 200);
});

test('no question before 30 minutes of continuous flow', async () => {
  for (const m of [40, 35, 25, 15]) assert.equal((await send(m - 10, 4)).status, 201); // 30 → 5 min ago
  assert.equal((await openQuestions()).length, 0);
});

test('a question after 30 minutes, notified to the household, asked once', async () => {
  assert.equal((await send(0, 4)).status, 201); // run started 30 min ago
  const open = await openQuestions();
  assert.equal(open.length, 1);
  assert.match(open[0].description, /flowing without a break for 30 minutes/);
  const notes = await db.list(C.notifications, { where: [['userId', '==', ana.id]] });
  assert.ok(notes.some((n) => n.notificationType === 'continuous_flow' && /are you using water/i.test(n.title)));
  await send(0, 4);
  assert.equal((await openQuestions()).length, 1, 'not asked twice while unanswered');
  const list = await as(ana).get('/alerts?type=continuous_flow');
  assert.equal(list.status, 200);
  assert.equal(list.body.items?.[0]?.alertType ?? list.body.alerts?.[0]?.alertType, 'continuous_flow');
});

test('"yes, using water" closes the question without a leak alert', async () => {
  const [q] = await openQuestions();
  const res = await as(ana).post(`/alerts/${q.id}/respond`, { usingWater: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.leakAlertId, null);
  assert.equal((await db.get(C.alerts, q.id)).homeownerAnswer, 'using_water');
  assert.equal((await db.list(C.alerts)).filter((a) => a.alertType === 'possible_leak').length, 0);
  await send(0, 4);
  assert.equal((await openQuestions()).length, 0, 'not asked again right after a yes');
});

test('flow stopping ends the run; a new 30-minute run asks again; "no" raises a possible leak', async () => {
  await send(0, 0); // tap off
  assert.equal((await db.get(C.sensors, flowId)).flowRunStartedAt, null);
  // A later run that has been going for 31 minutes (the previous question was before it).
  const ago = (m) => new Date(Date.now() - m * 60000).toISOString();
  await db.update(C.sensors, flowId, { flowQuestionAt: ago(45), flowRunStartedAt: ago(31) });
  await send(0, 3);
  const [q] = await openQuestions();
  assert.ok(q, 'asked again for the new run');
  const res = await as(ana).post(`/alerts/${q.id}/respond`, { usingWater: false });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.leakAlertId);
  const leak = await db.get(C.alerts, res.body.leakAlertId);
  assert.equal(leak.alertType, 'possible_leak');
  assert.equal(leak.severityLevel, 'critical');
  assert.match(leak.description, /no one is using water/);
  assert.equal((await as(ana).post(`/alerts/${q.id}/respond`, { usingWater: false })).status, 409, 'answered only once');
});
