'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { preview, apply } = require('../restore');

const targetId = '205cdfbf-51ea-41bc-8f60-335362369384';
const before = { name: 'New lamp', zone: 'zone1' };
const after = { name: 'Reading lamp', zone: 'zone2' };
const driver = { driverId: 'lamp', driverUri: 'homey:app:lights', class: 'light' };
const snapshot = { device: { ...driver, ...after, id: 'old', data: { private: true }, capabilities: ['dim'] } };

function fixture(overrides = {}) {
  const target = { ...driver, id: targetId, ...before, ...overrides };
  const reads = [];
  const writes = [];
  const devices = {
    async getDevice(options) {
      reads.push(options);
      return { ...target };
    },
    async updateDevice(options) {
      writes.push(options);
      Object.assign(target, options.device);
    },
  };
  return { api: { devices }, reads, writes, target };
}

test('previews without writes and applies only name and zone with fresh verification', async () => {
  const { api, reads, writes } = fixture();
  assert.deepEqual(await preview(api, snapshot, targetId), { targetId, before, after, changed: true });
  assert.equal(writes.length, 0);
  assert.deepEqual(await apply(api, snapshot, targetId, before), { id: targetId, ...after });
  assert.deepEqual(writes, [{ id: targetId, device: after }]);
  assert.deepEqual(reads, Array(3).fill({ id: targetId, $cache: false }));
});

test('keeps the current zone when no zone was saved and skips identical restores', async () => {
  const { api, writes } = fixture();
  const noZone = { device: { ...snapshot.device, zone: null } };
  const result = await apply(api, noZone, targetId, before);
  assert.deepEqual(result, { id: targetId, name: after.name, zone: before.zone });
  assert.deepEqual(await apply(api, noZone, targetId, result), result);
  assert.deepEqual(writes, [{ id: targetId, device: { name: after.name } }]);
});

test('refuses invalid targets, wrong drivers, mismatched classes and stale previews', async () => {
  for (const overrides of [
    { id: 'other' }, { driverId: 'other' }, { driverUri: 'other' }, { driverUri: null },
    { class: 'socket' }, { name: 'renamed' }, { zone: 'moved' },
  ]) {
    const { api, writes } = fixture(overrides);
    await assert.rejects(apply(api, snapshot, targetId, before), /incomplete|same driver|same device class|changed/);
    assert.equal(writes.length, 0);
  }
  const { api, reads } = fixture();
  await assert.rejects(preview(api, snapshot, '../other'), /valid target/);
  assert.equal(reads.length, 0);
});

test('verifies live state instead of trusting the update response', async () => {
  const { api } = fixture();
  api.devices.updateDevice = async () => after;
  await assert.rejects(apply(api, snapshot, targetId, before), /does not match/);
});

test('suppresses raw read and write errors and reports verification failures', async () => {
  const fail = async () => {
    throw new Error('secret');
  };
  const { api } = fixture();
  api.devices.updateDevice = fail;
  await assert.rejects(apply(api, snapshot, targetId, before), /^(?!.*secret).*could not be confirmed/);
  api.devices.updateDevice = async () => {
    api.devices.getDevice = fail;
  };
  await assert.rejects(apply(api, snapshot, targetId, before), /^(?!.*secret).*could not be verified/);
  await assert.rejects(preview(api, snapshot, targetId), /^(?!.*secret).*Could not read/);
});

test('rejects overlapping restores for the same device', async () => {
  const { api, writes } = fixture();
  await Promise.all([
    apply(api, snapshot, targetId, before),
    assert.rejects(apply(api, snapshot, targetId, before), /already being restored/),
  ]);
  assert.equal(writes.length, 1);
});

const delay = { id: 'delay', type: 'number', min: 0, max: 120 };
const saved = {
  version: 2,
  device: {
    ...snapshot.device,
    settings: { delay: 10, token: 'private', missing: 'private' },
    settingsSchema: [delay, { id: 'token', type: 'text' }, { id: 'missing', type: 'text' }],
  },
};

function settingFixture() {
  const state = fixture({ settings: { delay: 2, token: 'other' } });
  state.api.devices.getDeviceSettingsObj = async () => [delay, { id: 'token', type: 'text' }];
  state.api.devices.setDeviceSettings = async options => {
    state.writes.push(options);
    Object.assign(state.target.settings, options.settings);
  };
  return state;
}

test('restores only matching safe settings, verifies them and reports skipped names', async () => {
  const { api, writes } = settingFixture();
  const plan = await preview(api, saved, targetId);
  assert.deepEqual(plan.changedSettings, ['delay']);
  assert.deepEqual(plan.skippedSettings, ['missing', 'token']);
  assert.doesNotMatch(JSON.stringify(plan), /private|other/);
  const result = await apply(api, saved, targetId, plan.before);
  assert.deepEqual(result, { id: targetId, ...after, skippedSettings: ['missing', 'token'] });
  assert.deepEqual(writes[1], { id: targetId, settings: { delay: 10 } });
  assert.equal((await preview(api, saved, targetId)).changed, false);
});

test('rejects stale setting state and checks the type and range on the destination', async () => {
  const { api, target, writes } = settingFixture();
  const plan = await preview(api, saved, targetId);
  target.settings.delay = 3;
  await assert.rejects(apply(api, saved, targetId, plan.before), /changed/);
  assert.equal(writes.length, 0);
  for (const item of [{ ...delay, max: 5 }, { ...delay, type: 'slider' }, { ...delay, readonly: true }]) {
    api.devices.getDeviceSettingsObj = async () => [item];
    assert.deepEqual((await preview(api, saved, targetId)).changedSettings, []);
  }
});

test('rejects incomplete settings writes and masks errors', async () => {
  const { api } = settingFixture();
  const plan = await preview(api, saved, targetId);
  api.devices.setDeviceSettings = async () => {};
  await assert.rejects(apply(api, saved, targetId, plan.before), /does not match/);
  const retry = await preview(api, saved, targetId);
  api.devices.setDeviceSettings = async () => {
    throw new Error('private');
  };
  await assert.rejects(apply(api, saved, targetId, retry.before), /^(?!.*private).*Some changes/);
});

const url = 'rtsp://user:secret@example.invalid/private.jpg';
const camera = {
  version: 2,
  device: {
    ...after,
    id: '90308c14-72a5-42f5-8621-5c6452480cd3',
    driverUri: 'homey:manager:vdevice',
    driverId: 'homey:virtualdrivervirtualipcamera:driver',
    class: 'camera',
    settings: { url, energy_exclude: true },
    settingsSchema: [{ id: 'url', type: 'text' }, { id: 'energy_exclude', type: 'checkbox' }],
  },
};

function cameraFixture() {
  const { api, target, writes } = fixture({ ...camera.device, id: targetId, settings: { url, energy_exclude: false } });
  const devices = [];
  const closed = [];
  api.devices.getDevices = async () => devices;
  api.devices.getDeviceSettingsObj = async () => camera.device.settingsSchema;
  api.devices.setDeviceSettings = async options => {
    writes.push(options);
    Object.assign(target.settings, options.settings);
  };
  api.drivers = {
    createPairSession: async ({ pairsession }) => ({ ...pairsession, id: 'session', views: [{ id: 'url' }] }),
    emitPairingEvent: async ({ data, event }) => {
      assert.equal(event, 'url');
      return { data: { id: 'new' }, settings: data };
    },
    createPairSessionDevice: async options => {
      writes.push(options);
      devices.push(target);
    },
    deletePairSession: async ({ id }) => closed.push(id),
  };
  return { api, devices, writes, closed };
}

test('recreates the camera, verifies the new ID, applies additional settings and prevents duplicates', async () => {
  const { api, writes, closed } = cameraFixture();
  const plan = await preview(api, camera, 'recreate');
  assert.doesNotMatch(JSON.stringify(plan), /private/);
  assert.deepEqual(writes, []);
  const result = await apply(api, camera, 'recreate', plan.before);
  assert.deepEqual(result, { id: targetId, ...after, skippedSettings: [] });
  assert.deepEqual(writes, [
    { id: 'session', device: { ...after, data: { id: 'new' }, settings: { url } } },
    { id: targetId, settings: { energy_exclude: true } },
  ]);
  assert.deepEqual(closed, ['session']);
  await assert.rejects(apply(api, camera, 'recreate', plan.before), /already exists/);
  assert.equal(writes.length, 2);
});

test('refuses unsupported driver recreation or existing source IDs', async () => {
  const { api, devices, writes } = cameraFixture();
  await assert.rejects(preview(api, saved, 'recreate'), /Virtual IP Camera/);
  devices.push({ id: camera.device.id });
  await assert.rejects(preview(api, camera, 'recreate'), /already exists/);
  assert.deepEqual(writes, []);
});

test('never creates a camera on a mismatching candidate and closes the session', async () => {
  const { api, writes, closed } = cameraFixture();
  const plan = await preview(api, camera, 'recreate');
  api.drivers.emitPairingEvent = async () => ({ data: {}, settings: { url: 'other' } });
  await assert.rejects(apply(api, camera, 'recreate', plan.before), /creation could not/);
  assert.deepEqual(writes, []);
  assert.deepEqual(closed, ['session']);
});

test('requires a new camera to appear in the inventory and reports partial recreation', async () => {
  const { api, closed } = cameraFixture();
  const plan = await preview(api, camera, 'recreate');
  const create = api.drivers.createPairSessionDevice;
  api.drivers.createPairSessionDevice = async () => ({ id: targetId });
  await assert.rejects(apply(api, camera, 'recreate', plan.before), /unique new camera/);
  api.drivers.createPairSessionDevice = create;
  const checkpoint = [];
  api.devices.setDeviceSettings = async () => {
    assert.deepEqual(checkpoint, [targetId]);
    throw new Error('private');
  };
  await assert.rejects(apply(api, camera, 'recreate', plan.before, async id => {
    checkpoint.push(id);
  }), /^(?!.*private).*restoration was incomplete/);
  assert.deepEqual(checkpoint, [targetId]);
  assert.deepEqual(closed, ['session', 'session']);
});

test('detects RTSP duplicates with different camera credentials and a different name', async () => {
  const { api, devices } = cameraFixture();
  devices.push({ ...camera.device, id: targetId, name: 'Changed', settings: { url: 'rtsp://example.invalid/private.jpg' } });
  await assert.rejects(preview(api, camera, 'recreate'), /already exists/);
});
