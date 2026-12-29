'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const backup = require('../batch-backup');
const library = require('../batch-library');
const recovery = require('../batch-restore');

function fixture() {
  const make = name => ({
    id: randomUUID(), name, driverId: 'homey:app:test.app:button', driverUri: 'homey:app:test.app',
    class: 'button', settingsObj: false, capabilities: ['button'], zone: null,
  });
  const sources = [make('First'), make('Second')];
  const targets = sources.map(source => ({ ...source, id: randomUUID(), name: 'Replacement' }));
  const flow = {
    id: randomUUID(), name: 'Both',
    cards: Object.fromEntries(sources.map((source, index) => [
      index, { id: `homey:device:${source.id}:press`, type: 'action' },
    ])),
  };
  const devices = new Map(sources.map(device => [device.id, device]));
  const data = new Map();
  const writes = [];
  const api = {
    devices: {
      getDevices: async () => Object.fromEntries(devices),
      getDevice: async ({ id }) => devices.get(id),
      updateDevice: async ({ id, device }) => Object.assign(devices.get(id), device),
    },
    flow: {
      getFlowCardActions: async () => [...devices.keys()].map(id => ({ id: `homey:device:${id}:press` })),
      getFlows: async () => ({}),
      getAdvancedFlows: async () => ({ [flow.id]: flow }),
      getAdvancedFlow: async () => flow,
      updateAdvancedFlow: async ({ advancedflow }) => {
        writes.push(advancedflow);
        Object.assign(flow, advancedflow);
      },
    },
  };
  const settings = () => ({
    get: key => data.get(key),
    getKeys: () => [...data.keys()],
    set: (key, value) => data.set(key, structuredClone(value)),
    unset: key => data.delete(key),
  });
  return { sources, targets, devices, settings, flow, api, writes, data };
}

test('batch recovery resumes saved mappings, defers shared Flows and applies each once', async () => {
  const { sources, targets, devices, settings, flow, api, writes } = fixture();
  const batch = await backup.capture(api, sources.map(source => source.id));
  const { id: sessionId } = await library.save(settings(), batch);
  assert.deepEqual(library.load(settings(), sessionId), batch);
  devices.clear();
  for (const target of targets) {
    devices.set(target.id, target);
  }
  const [first, second] = sources.map((source, index) => ({ sessionId, sourceId: source.id, targetId: targets[index].id }));
  const firstPlan = await recovery.preview(api, settings(), first);
  await recovery.apply(api, settings(), { ...first, confirmed: firstPlan.confirmed });
  const resumed = await recovery.read(api, settings(), sessionId);
  assert.deepEqual(resumed.rows.map(row => row.status), ['restored', 'manual']);
  const deferred = await recovery.previewFlows(api, settings(), sessionId);
  assert.deepEqual(deferred.deferredIds, [flow.id]);
  const plan = await recovery.preview(api, settings(), second);
  await recovery.apply(api, settings(), { ...second, confirmed: plan.confirmed });
  await assert.rejects(recovery.repair(api, settings(), { sessionId, confirmed: deferred.confirmed }), /Preview/);
  flow.cards[0].args = { token: `homey:device:${sources[0].id}|measure_temperature` };
  const missing = await recovery.previewFlows(api, settings(), sessionId);
  assert.equal(missing.ready, 0);
  assert.match(missing.deferredReasons[flow.id], /Both.*measure_temperature/);
  targets[0].capabilities = ['button', 'measure_temperature'];
  const ready = await recovery.previewFlows(api, settings(), sessionId);
  assert.equal(ready.ready, 1);
  targets[0].capabilities = ['button'];
  await assert.rejects(recovery.repair(api, settings(), { sessionId, confirmed: ready.confirmed }), /Preview/);
  assert.deepEqual(writes, []);
  targets[0].capabilities = ['button', 'measure_temperature'];
  const result = await recovery.repair(api, settings(), { sessionId, confirmed: ready.confirmed });
  assert.equal(result.flowResult.updated, 1);
  assert.equal(writes.length, 1);
  assert.deepEqual(Object.values(flow.cards).map(card => card.id), targets.map(target => `homey:device:${target.id}:press`));
  assert.equal((await recovery.previewFlows(api, settings(), sessionId)).ready, 0);
});

test('batch refuses conflicting target mappings and a group with missing members', async () => {
  const { sources, targets, devices, settings, api } = fixture();
  const group = {
    ...sources[0], id: randomUUID(), driverId: 'homey:virtualdrivergroup:driver', driverUri: 'homey:virtualdrivergroup',
    deviceIds: sources.map(source => source.id),
  };
  devices.set(group.id, group);
  const batch = await backup.capture(api, [group.id], true);
  const { id: sessionId } = await library.save(settings(), batch);
  devices.clear();
  devices.set(targets[0].id, targets[0]);
  const groupBody = { sessionId, sourceId: group.id, targetId: 'recreate' };
  await assert.rejects(recovery.preview(api, settings(), groupBody), /member devices/);
  const first = { sessionId, sourceId: sources[0].id, targetId: targets[0].id };
  const preview = await recovery.preview(api, settings(), first);
  await recovery.apply(api, settings(), { ...first, confirmed: preview.confirmed });
  await assert.rejects(recovery.preview(api, settings(), { ...first, sourceId: sources[1].id }), /already assigned/);
});

test('reports Zigbee router and battery evidence without guessing power from device class', async () => {
  const { sources, devices, settings, api } = fixture();
  const [battery, router] = sources;
  battery.settings = { zb_ieee_address: '0011223344556677', zb_device_type: 'enddevice' };
  battery.capabilities.push('measure_battery.internal');
  router.settings = { zb_ieee_address: '0011223344556688', zb_device_type: 'router', zb_receive_when_idle: '✓' };
  router.settingsObj = true;
  api.devices.getDeviceSettingsObj = async () => [
    { id: 'zb_device_type', type: 'text' },
    { id: 'zb_receive_when_idle', type: 'text' },
  ];
  const unknown = {
    ...battery, id: randomUUID(), class: 'socket', capabilities: ['onoff', 'measure_power'],
    settings: { zb_ieee_address: '0011223344556699', zb_device_type: 'enddevice', zb_receive_when_idle: '✓' },
  };
  const declared = {
    ...unknown, id: randomUUID(), energy: { batteries: ['AAA'] }, settings: { zb_ieee_address: '00112233445566aa' },
  };
  devices.set(unknown.id, unknown);
  devices.set(declared.id, declared);
  const batch = await backup.capture(api, [battery.id, router.id, unknown.id, declared.id]);
  assert.deepEqual(batch.devices.map(({ snapshot }) => snapshot.device.zigbeePower), ['battery', 'mains', undefined, 'battery']);
  assert.deepEqual(batch.devices[1].snapshot.device.settings, {});
  const { id: sessionId } = await library.save(settings(), batch);
  devices.clear();
  const next = await recovery.read(api, settings(), sessionId);
  assert.deepEqual(next.rows.map(row => [row.id, row.power]), [
    [battery.id, 'battery'], [router.id, 'mains'], [unknown.id, 'unknown'], [declared.id, 'battery'],
  ]);
  for (const { snapshot } of batch.devices) {
    delete snapshot.device.zigbeePower;
  }
  batch.devices[1].snapshot.device.settings.zb_device_type = 'router';
  const { id: legacyId } = await library.save(settings(), batch);
  const legacy = await recovery.read(api, settings(), legacyId);
  assert.deepEqual(legacy.rows.map(row => row.power), ['battery', 'mains', 'unknown', 'unknown']);
});

test('verified Zigbee replacement can restore settings after losing an optional capability', async () => {
  const { sources, targets, devices, settings, api } = fixture();
  const [source] = sources;
  const [target] = targets;
  source.capabilities = ['onoff', 'measure_temperature.probe'];
  source.settings = { zb_ieee_address: '0011223344556677' };
  target.capabilities = ['onoff'];
  target.settings = { ...source.settings };
  const batch = await backup.capture(api, [source.id]);
  const { id: sessionId } = await library.save(settings(), batch);
  devices.delete(source.id);
  devices.set(target.id, target);
  const body = { sessionId, sourceId: source.id, targetId: target.id };
  const plan = await recovery.preview(api, settings(), body);
  assert.deepEqual(plan.changes.missingCapabilities, ['measure_temperature.probe']);
  const state = await recovery.apply(api, settings(), { ...body, confirmed: plan.confirmed });
  assert.equal(state.rows[0].status, 'restored');
  assert.equal(target.name, source.name);
});

test('resumed discovery uses UUIDs and rejects conflicting saved MAC addresses', async () => {
  const { sources, targets, devices, settings, api } = fixture();
  const [uuidSource, macSource] = sources;
  const [uuidTarget, macTarget] = targets;
  uuidSource.data = { uuid: 'fixture.device-1' };
  macSource.data = { id: 'fixture.device-2', mac_address: 'aa-bb-cc-dd-ee-ff' };
  const batch = await backup.capture(api, sources.map(device => device.id));
  const { id } = await library.save(settings(), batch);
  devices.clear();
  uuidTarget.data = { ...uuidSource.data };
  macTarget.data = { ...macSource.data, mac_address: 'aa-bb-cc-dd-ee-00' };
  devices.set(uuidTarget.id, uuidTarget);
  devices.set(macTarget.id, macTarget);
  const before = await recovery.read(api, settings(), id);
  assert.equal(before.rows[0].targetId, uuidTarget.id);
  assert.equal(before.rows[0].status, 'ready');
  assert.equal(before.rows[1].status, 'manual');
  assert.equal(before.rows[1].targetId, undefined);
  macTarget.data.mac_address = macSource.data.mac_address;
  const after = await recovery.read(api, settings(), id);
  assert.equal(after.rows[1].targetId, macTarget.id);
  assert.equal(after.rows[1].status, 'ready');
});

test('resumes a recreated camera after a settings failure using the saved target', async () => {
  const { sources, devices, settings, api } = fixture();
  const [camera] = sources;
  Object.assign(camera, {
    driverId: 'homey:virtualdrivervirtualipcamera:driver', driverUri: 'homey:manager:vdevice',
    class: 'camera', capabilities: [], settingsObj: true,
    settings: { url: 'http://camera.example/stream', energy_exclude: true },
  });
  api.devices.getDeviceSettingsObj = async () => [{ id: 'energy_exclude', type: 'checkbox' }];
  const batch = await backup.capture(api, [camera.id]);
  const { id: sessionId } = await library.save(settings(), batch);
  devices.delete(camera.id);
  const target = { ...camera, id: randomUUID(), settings: { ...camera.settings, energy_exclude: false } };
  let created = 0;
  api.drivers = {
    createPairSession: async ({ pairsession }) => ({ ...pairsession, id: 'session', views: [{ id: 'url' }] }),
    emitPairingEvent: async ({ data }) => ({ data: { id: 'camera' }, settings: data }),
    createPairSessionDevice: async () => {
      created++;
      devices.set(target.id, target);
    },
    deletePairSession: async () => {},
  };
  api.devices.setDeviceSettings = async () => {
    assert.deepEqual(library.progress(settings(), sessionId).targets[camera.id], { targetId: target.id, done: false });
    throw new Error('Simulated settings failure');
  };
  const body = { sessionId, sourceId: camera.id, targetId: 'recreate' };
  const { confirmed } = await recovery.preview(api, settings(), body);
  await assert.rejects(recovery.apply(api, settings(), { ...body, confirmed }, action => action()), /restoration was incomplete/);
  const resumed = await recovery.read(api, settings(), sessionId);
  assert.equal(resumed.rows[0].status, 'verify');
  assert.equal(resumed.rows[0].targetId, target.id);
  api.devices.setDeviceSettings = async ({ settings: update }) => Object.assign(target.settings, update);
  const retry = { ...body, targetId: target.id };
  const preview = await recovery.preview(api, settings(), retry);
  const result = await recovery.apply(api, settings(), { ...retry, confirmed: preview.confirmed });
  assert.equal(result.rows[0].status, 'restored');
  assert.equal(target.settings.energy_exclude, true);
  assert.equal(created, 1);
});

test('native group receives verified replacement IDs and changed membership blocks Flow recovery', async () => {
  const { sources, targets, devices, settings, api, flow } = fixture();
  const zone = randomUUID();
  for (const device of [...sources, ...targets]) {
    device.zone = zone;
  }
  const group = {
    ...sources[0], name: 'Group', id: randomUUID(), driverId: 'homey:virtualdrivergroup:driver',
    driverUri: 'homey:virtualdrivergroup', deviceIds: sources.map(source => source.id),
  };
  devices.set(group.id, group);
  flow.cards.group = { id: `homey:device:${group.id}:press`, type: 'action' };
  const batch = await backup.capture(api, [group.id], true);
  const { id: sessionId } = await library.save(settings(), batch);
  devices.clear();
  for (const device of targets) {
    devices.set(device.id, device);
  }
  for (let i = 0; i < sources.length; i++) {
    const body = { sessionId, sourceId: sources[i].id, targetId: targets[i].id };
    const { confirmed } = await recovery.preview(api, settings(), body);
    await recovery.apply(api, settings(), { ...body, confirmed });
  }
  const target = { ...group, id: randomUUID(), deviceIds: targets.map(device => device.id) };
  api.call = async ({ method, path, body }) => {
    assert.equal(method, 'POST');
    assert.equal(path, '/api/manager/devices/group');
    assert.deepEqual(body.deviceIds, target.deviceIds);
    devices.set(target.id, target);
  };
  const body = { sessionId, sourceId: group.id };
  const { confirmed, targetId } = await recovery.preview(api, settings(), body);
  assert.equal(targetId, 'recreate');
  await recovery.apply(api, settings(), { ...body, targetId, confirmed });
  assert.equal((await recovery.previewFlows(api, settings(), sessionId)).ready, 1);
  target.deviceIds = [targets[0].id];
  const stale = await recovery.previewFlows(api, settings(), sessionId);
  assert.equal(stale.ready, 0);
  assert.deepEqual(stale.deferredIds, [flow.id]);
});
