'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listDevices, snapshotDevice, supportedSettings } = require('../snapshot');

const id = '872f5e6f-1266-4ce3-96db-da1aa1f116f1';

test('includes writable scalar settings only when the declared type and constraints match', () => {
  const schema = [
    { type: 'group', children: [
      { id: 'active', type: 'checkbox' }, { id: 'mode', type: 'dropdown', values: [{ id: 'a' }] },
      { id: 'delay', type: 'number', min: 0, max: 10 }, { id: 'label', type: 'label' },
      { id: 'other', type: 'button' }, { id: 'user', type: 'text', readonly: true }, { id: 'max', type: 'number', max: 3 },
      { id: 'password', type: 'text' }, { id: 'key', type: 'password' }, { id: 'authToken', type: 'text' },
    ] },
    { type: 'group', readOnly: true, children: [{ id: 'readonly', type: 'number' }] },
  ];
  const settings = {
    active: false, mode: 'a', delay: 0, label: 'label', other: true, max: 4, readonly: 5, unknown: 0,
    user: 'hidden', password: 'private', authToken: 'private', key: 'private',
  };
  assert.deepEqual(supportedSettings({ settings }, schema), { active: false, mode: 'a', delay: 0 });
  assert.deepEqual(supportedSettings({ settings: { mode: 'unknown', delay: '0', active: 0 } }, schema), {});
});

test('captures the virtual IP camera URL without exposing arbitrary settings when there is no schema', async () => {
  const url = 'https://example.invalid/camera.jpg';
  const device = { id, name: 'Door', settingsObj: false, driverId: 'homey:virtualdrivervirtualipcamera:driver', settings: { url, key: 'private' } };
  const result = await snapshotDevice({ devices: { getDevices: async () => [device] } }, id);
  assert.deepEqual(result.device.settings, { url });
  assert.deepEqual(result.device.settingsSchema, [{ id: 'url', type: 'text' }]);
  assert.deepEqual(supportedSettings(device, { url: { type: 'text', readonly: true } }), {});
  assert.deepEqual(supportedSettings({ ...device, driverId: 'other' }, null), {});
});

test('lists every device without exposing private settings when catalog metadata is unavailable', async () => {
  const devices = Array.from({ length: 233 }, (_, i) => ({ id: String(i), name: 'Lamp', settings: { key: 'secret' } }));
  const unavailable = async () => {
    throw new Error('private catalog error');
  };
  const list = await listDevices({
    devices: { getDevices: async () => devices },
    drivers: { getDrivers: unavailable },
    apps: { getApps: unavailable },
  });
  assert.equal(list.length, 233);
  assert.deepEqual(list[232], { id: '232', name: 'Lamp', appId: '', appName: 'Unknown app', technologies: ['Unknown'] });
  assert.doesNotMatch(JSON.stringify(list), /secret/);
});

test('reports device technology, original app names and driver catalog fallbacks', async () => {
  const ownerUri = 'homey:app:test.lights';
  const list = await listDevices({
    devices: {
      getDevices: async () => [
        { id: 'a', name: 'A', driverId: `${ownerUri}:radio`, settings: { zb_ieee_address: '00158d0000123456' } },
        { id: 'b', name: 'B', driverUri: ownerUri, driverId: 'radio', flags: ['Z-Wave', 'battery'] },
        { id: 'c', name: 'C', driverUri: ownerUri, driverId: 'discovery', flags: ['reachable'] },
        { id: 'd', name: 'D', driverId: 'homey:virtualdrivergroup:driver' },
        { id: 'e', name: 'E', driverId: 'homey:app:test.unlisted:socket', connectivity: ['cloud', 'wifi'] },
      ],
    },
    apps: { getApps: async () => ({ 'test.lights': { id: 'test.lights', name: 'Lights App', settings: 'private' } }) },
    drivers: {
      getDrivers: async () => [
        { id: 'radio', ownerUri, connectivity: ['zwave', 'zigbee'] },
        { id: `${ownerUri}:discovery`, connectivity: ['ble', 'lan', 'lan'] },
      ],
    },
  });
  assert.deepEqual(list, [
    { id: 'a', name: 'A', appId: 'test.lights', appName: 'Lights App', technologies: ['Zigbee'] },
    { id: 'b', name: 'B', appId: 'test.lights', appName: 'Lights App', technologies: ['Z-Wave'] },
    { id: 'c', name: 'C', appId: 'test.lights', appName: 'Lights App', technologies: ['Bluetooth', 'LAN'] },
    { id: 'd', name: 'D', appId: 'homey', appName: 'Homey', technologies: ['Virtual'] },
    { id: 'e', name: 'E', appId: 'test.unlisted', appName: 'test.unlisted', technologies: ['Cloud', 'Wi-Fi'] },
  ]);
});

test('exports diagnostic fields, stable digests and associated flow summaries only', async () => {
  const device = {
    id, name: 'Lamp', driverId: 'test', zone: 'room', class: 'light', note: 'secret',
    capabilities: ['onoff'],
    capabilitiesObj: { dim: { value: 'secret' } },
    data: { ieeeAddress: 'secret', password: 'secret', id: { nested: 'secret' } },
    settings: { password: 'secret' },
  };
  const api = {
    devices: {
      getDevices: async () => ({ [id]: device }),
      getDeviceSettingsObj: async () => [
        { type: 'group', children: [{ id: 'delay', type: 'number', value: 'secret', hint: 'secret' }] },
      ],
    },
    flow: {
      getFlows: async () => [{ id: 'a', name: 'On', trigger: { uri: `homey:device:${id}`, args: 'secret' } }, { id: 'b' }],
      getAdvancedFlows: async () => [{ id: 'c', name: 'Dim', cards: { test: { token: `homey:device:${id}|dim` } } }],
    },
  };
  const result = await snapshotDevice(api, id);
  assert.deepEqual(result.device.settingsSchema, [{ id: 'delay', type: 'number' }]);
  assert.deepEqual(result.device.capabilities, ['dim', 'onoff']);
  assert.deepEqual(result.device.dataKeys, ['id', 'ieeeAddress', 'password']);
  assert.deepEqual(result.device.matchCandidates, [
    { key: 'ieeeAddress', sha256: '2bb80d537b1da3e38bd30361aa855686bde0eacd7162fef6a25fe97bf527a25b' },
  ]);
  assert.deepEqual(result.flows, [{ id: 'a', name: 'On' }]);
  assert.deepEqual(result.advancedFlows, [{ id: 'c', name: 'Dim' }]);
  assert.deepEqual(result.warnings, []);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test('distinguishes empty sections from unavailable sections without exposing API errors', async () => {
  const api = {
    devices: { getDevices: async () => [{ id, settingsObj: false }] },
    flow: {
      getFlows: async () => ({}),
      getAdvancedFlows: async () => {
        throw new Error('secret');
      },
    },
  };
  const result = await snapshotDevice(api, id);
  assert.deepEqual(result.device.settingsSchema, []);
  assert.deepEqual(result.flows, []);
  assert.equal(result.advancedFlows, null);
  assert.deepEqual(result.warnings, ['Advanced Flows could not be read.']);
  await assert.rejects(snapshotDevice(api, '__proto__'), /no longer exists/);
});
