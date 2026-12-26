'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { capture, validate } = require('../batch-backup');
const { supportedSettings } = require('../snapshot');

const light = { id: randomUUID(), name: 'Lamp', settingsObj: false };
const group = {
  id: randomUUID(), name: 'Lights', driverUri: 'homey:virtualdrivergroup', driverId: 'driver',
  data: { deviceIds: [light.id] }, settingsObj: false,
};

function fake(devices) {
  const reads = { devices: 0, standard: 0, advanced: 0 };
  const api = {
    devices: {
      getDevices: () => {
        reads.devices++;
        return devices;
      },
    },
    flow: {
      getFlows: () => {
        reads.standard++;
        return [{ id: randomUUID(), name: 'On', trigger: { uri: `homey:device:${light.id}` } }];
      },
      getAdvancedFlows: () => {
        reads.advanced++;
        return [{ id: randomUUID(), name: 'Off', cards: { a: { token: `homey:device:${group.id}|onoff` } } }];
      },
    },
  };
  return { api, reads };
}

test('expands native group members once and reads shared inventory and flows once', async () => {
  const { api, reads } = fake([group, light]);
  const batch = await capture(api, [group.id], true);
  assert.deepEqual(reads, { devices: 1, standard: 1, advanced: 1 });
  assert.deepEqual(validate(batch), batch);
  const [parent, member] = batch.devices;
  assert.equal(parent.dependencyKind, 'homey-group');
  assert.deepEqual(parent.dependencies, [light.id]);
  assert.deepEqual(parent.snapshot.flows, []);
  assert.equal(parent.snapshot.advancedFlows[0].name, 'Off');
  assert.equal(member.snapshot.flows[0].name, 'On');
  assert.deepEqual(member.snapshot.advancedFlows, []);
  assert.equal((await capture(api, [group.id], false)).devices.length, 1);
});

test('Z-Wave backups retain model evidence without using node IDs or restoring associations', async () => {
  const settings = { zw_node_id: 12, zw_product_id: 55, associations: 'node 13', delay: 5 };
  const { api } = fake([{ ...light, settingsObj: true, settings, data: { id: '12' } }]);
  const schema = Object.keys(settings).map(id => ({ id, type: id === 'associations' ? 'text' : 'number' }));
  api.devices.getDeviceSettingsObj = () => schema;
  const { devices } = await capture(api, [light.id]);
  const { device } = devices[0].snapshot;
  assert.deepEqual(device.settings, { delay: 5 });
  assert.deepEqual(device.matchCandidates.map(item => item.key), ['zw_protocol', 'zw_product_id']);
  assert.deepEqual(supportedSettings({ ...device, settings }, schema, { validateLegacy: true }), settings);
  assert.deepEqual(supportedSettings({ ...device, settings }, schema), device.settings);
});

test('follows explicit references through cycles without inferring membership from arbitrary IDs', async () => {
  const first = { ...light, data: { sourceDeviceId: group.id, vendorId: randomUUID() } };
  const second = { ...group, driverUri: 'homey:app:other' };
  const { api } = fake([first, second]);
  const { devices } = await capture(api, [first.id], true);
  assert.deepEqual(devices.map(item => item.dependencies), [[second.id], [first.id]]);
  assert.ok(devices.every(item => !item.dependencyKind));
});

test('preserves missing dependency IDs, failed reads and unknown group configuration', async () => {
  const { api } = fake([group]);
  api.flow.getFlows = () => {
    throw new Error('private');
  };
  const [item] = (await capture(api, [group.id], true)).devices;
  assert.deepEqual(item.dependencies, [light.id]);
  assert.equal(item.snapshot.flows, null);
  assert.deepEqual(item.snapshot.warnings, ['Flows could not be read.']);
  const unknown = fake([{ ...group, data: { deviceIds: [light.id, 'bad'] } }]);
  const [unknownGroup] = (await capture(unknown.api, [group.id], true)).devices;
  assert.equal(unknownGroup.dependencyKind, undefined);
});

test('rejects malformed selection, forged group kinds, duplicate devices and unsafe nested snapshots', async () => {
  const { api } = fake([light]);
  for (const selection of [[], [light.id, light.id], ['bad'], [group.id], Array.from({ length: 513 }, () => randomUUID())]) {
    await assert.rejects(capture(api, selection));
  }
  const batch = await capture(api, [light.id]);
  const [row] = batch.devices;
  for (const devices of [
    [], [row, row], [{ ...row, dependencies: [light.id] }], [{ ...row, dependencies: [group.id, group.id] }],
    [{ ...row, dependencyKind: 'homey-group', dependencies: [group.id] }], [{ ...row, dependencyKind: 'unknown' }],
    [{ ...row, snapshot: { ...row.snapshot, extra: true } }], [{ ...row, snapshot: batch }],
  ]) {
    assert.throws(() => validate({ ...batch, devices }));
  }
  assert.throws(() => validate({ ...batch, version: 2 }));
  assert.throws(() => validate({ ...batch, extra: true }));
});
