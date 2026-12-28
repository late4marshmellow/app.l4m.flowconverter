'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const handlers = require('../api');
const { unseal } = require('../batch-library');
const { snapshotDevice } = require('../snapshot');
const { encode, exportCode } = require('../snapshot-transfer');
const { api } = require('../.homeycompose/app.json');

function setup() {
  const settings = new Map();
  settings.getKeys = () => [...settings.keys()];
  handlers.setApp({ homey: { settings } });
  return settings;
}

async function captureCamera() {
  const device = {
    id: '215586fb-fade-459c-b14f-981bade13d13',
    name: 'Outside',
    driverId: 'homey:virtualdrivervirtualipcamera:driver',
    class: 'camera',
    settingsObj: false,
    settings: { url: 'rtsp://demo:example@camera.invalid/outside' },
  };
  return snapshotDevice({
    devices: { getDevices: async () => [device] },
    flow: { getFlows: async () => ({}), getAdvancedFlows: async () => ({}) },
  }, device.id);
}

test('unified restore recognizes legacy JSON and password-protected single-device backups', async () => {
  setup();
  assert.deepEqual(api.importBackup, { method: 'POST', path: '/restore-import/', role: 'owner' });
  const snapshot = await captureCamera();
  const { settings, ...device } = snapshot.device;
  const legacy = { ...snapshot, version: 1, device };
  assert.deepEqual(await handlers.importBackup({ body: { code: JSON.stringify(legacy) } }), { kind: 'single', snapshot: legacy });

  const password = 'test-transfer-password';
  const code = await exportCode(snapshot, password);
  await assert.rejects(handlers.importBackup({ body: { code } }), /password/);
  await assert.rejects(handlers.importBackup({ body: { code, password: 'incorrect' } }), /Incorrect password/);
  const imported = await handlers.importBackup({ body: { code, password } });
  assert.equal(imported.kind, 'single');
  assert.deepEqual(imported.snapshot.device.savedSettingKeys, ['url']);
  assert.doesNotMatch(JSON.stringify(imported), /camera\.invalid/);
  assert.equal((await handlers.exportSnapshot({ body: { snapshot: imported.snapshot } })).code, encode(snapshot));
  assert.deepEqual(await handlers.listSnapshots(), []);
});

test('unified restore preserves batch format even when a batch contains one device', async () => {
  const settings = setup();
  const snapshot = await captureCamera();
  const batch = { format: 'flowconverter-batch', version: 1, createdAt: snapshot.createdAt, devices: [{ snapshot, dependencies: [] }] };
  const imported = await handlers.importBackup({ body: { code: encode(batch) } });
  assert.equal(imported.kind, 'multiple');
  assert.equal(imported.summary.devices.length, 1);
  assert.deepEqual(unseal(settings, imported.batch), batch);
  assert.doesNotMatch(JSON.stringify(imported), /camera\.invalid/);
  await assert.rejects(handlers.importBackup({ body: { code: encode({ ...batch, devices: [] }) } }), /Expected a batch backup/);
  assert.deepEqual(await handlers.batchList(), []);
});
