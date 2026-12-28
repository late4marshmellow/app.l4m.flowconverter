'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { inspect, create } = require('../pairing-runtime');
const { identity } = require('../snapshot');

const driverId = 'homey:app:test.example:weather';
const data = { id: 'private-id', serial: 'private-serial' };
const source = {
  id: 'old', class: 'sensor', name: 'Weather', zone: 'garden', driverId: 'weather', driverUri: 'homey:app:test.example',
  ...identity({ data }),
};
const candidate = { name: 'Found', data };
const driver = { id: 'weather', ownerUri: source.driverUri, ready: true, pair: true };
const templates = ['list_devices', 'add_devices'];
const login = ['login_credentials', ...templates];
const credentials = { username: 'local', password: 'private-password' };

function failure(statusCode) {
  return async () => {
    throw Object.assign(new Error('private details'), { statusCode });
  };
}

function fixture(views = templates) {
  const devices = [];
  const list = [{ ...candidate, data: { id: 'other' } }, candidate];
  const sessions = [];
  const closed = [];
  const events = [];
  const added = [];
  const api = {
    devices: { getDevices: async () => devices },
    drivers: {
      getDrivers: async () => [driver],
      createPairSession: async ({ pairsession }) => {
        sessions.push(pairsession);
        return {
          ...pairsession,
          id: 'private-session',
          views: views.map(view => typeof view === 'string' ? { id: view, template: view } : view),
        };
      },
      emitPairingEvent: async ({ event, data: payload }) => {
        events.push(event);
        if (event === 'login') {
          return payload.username === credentials.username && payload.password === credentials.password;
        }
        return list;
      },
      createPairSessionDevice: async ({ device }) => {
        added.push(device);
        devices.push({ ...device, class: source.class, id: 'new', driverId });
      },
      deletePairSession: async ({ id }) => closed.push(id),
      getPairSession: failure(404),
    },
  };
  return { api, devices, sessions, closed, events, list, added };
}

test('inspects the saved driver, rechecks unique identity, creates once and verifies a new ID', async () => {
  const { api, devices, sessions, closed, events, added } = fixture();
  const preview = await inspect(api, source);
  assert.equal(preview.status, 'ready');
  assert.equal(preview.canCreate, true);
  assert.deepEqual(preview.inspection, {
    reason: 'Discovery verified one device with the saved identity.',
    identityFields: ['id', 'serial'],
    steps: templates.map(step => ({ id: step, template: step })),
    discovery: { count: 2, matches: 1 },
  });
  assert.doesNotMatch(JSON.stringify(preview), /private/);
  assert.deepEqual(added, []);
  assert.deepEqual(sessions, [{ type: 'pair', driverId, zoneId: 'garden' }]);
  assert.equal(await create(api, source, preview.fingerprint), 'new');
  assert.deepEqual(events, ['list_devices', 'list_devices']);
  assert.deepEqual(closed, ['private-session', 'private-session']);
  assert.deepEqual(added, [{ name: source.name, zone: source.zone, data }]);
  assert.equal((await inspect(api, source)).targetId, 'new');
  await assert.rejects(create(api, source, preview.fingerprint), /already present/);
  assert.equal(devices.length, 1);
  assert.equal(sessions.length, 2);
});

test('does not select by partial ID, name or list position and refuses ambiguity', async () => {
  const { api, list } = fixture();
  list[1] = { name: source.name, data: { id: data.id, serial: 'other' } };
  const missing = await inspect(api, source);
  assert.equal(missing.status, 'missing');
  assert.deepEqual(missing.inspection.discovery, { count: 2, matches: 0 });
  list.push(candidate, candidate);
  const ambiguous = await inspect(api, source);
  assert.equal(ambiguous.status, 'ambiguous');
  assert.deepEqual(ambiguous.inspection.discovery, { count: 4, matches: 2 });
});

test('native software creation uses a fresh candidate and refuses duplicate tiles', async () => {
  for (const kind of ['button', 'socket']) {
    const { api, devices, closed } = fixture();
    const nativeId = `homey:virtualdrivervirtual${kind}:driver`;
    const saved = { ...source, driverId: nativeId, class: kind, matchCandidates: [] };
    const submitted = [];
    let offers = 0;
    api.drivers.getDrivers = async () => [{
      id: nativeId, ready: true, pair: true, userPath: '/pair/vdevice/software/', connectivity: [],
    }];
    api.drivers.emitPairingEvent = async ({ event }) => {
      assert.equal(event, 'list_devices');
      offers++;
      return [{ name: 'Default', data: { id: `candidate-${offers}` } }];
    };
    api.drivers.createPairSessionDevice = async ({ device }) => {
      submitted.push(device);
      devices.push({ ...device, driverId: nativeId, class: kind, id: 'new-native' });
    };
    const duplicateIdentity = { ...saved, matchCandidates: [source.matchCandidates[0], source.matchCandidates[0]] };
    const blocked = await inspect(api, duplicateIdentity);
    assert.equal(blocked.canCreate, false);
    assert.equal(offers, 0);
    const inspected = await inspect(api, saved);
    assert.equal(inspected.status, 'ready');
    assert.equal(await create(api, saved, inspected.fingerprint), 'new-native');
    assert.deepEqual(submitted, [{ name: saved.name, zone: saved.zone, data: { id: 'candidate-2' } }]);
    assert.equal((await inspect(api, saved)).status, 'ambiguous');
    assert.equal(closed.length, 2);
  }
});

test('hands custom software device configuration back to its original app', async () => {
  for (const [app, localDriver, views] of [
    ['nl.qluster-it.DeviceCapabilities', 'virtualdevice', [
      { id: 'list_icons' }, { id: 'done' }, { id: 'list_virtualdevice', template: 'list_devices' },
      { id: 'add_virtualdevice', template: 'add_devices' },
    ]],
    ['com.swttt.devicegroups', 'light', [{ id: 'devices' }, { id: 'icons' }, { id: 'group' }]],
  ]) {
    const { api, events, added, closed } = fixture(views);
    const driverUri = `homey:app:${app}`;
    api.drivers.getDrivers = async () => [{ ...driver, id: localDriver, ownerUri: driverUri }];
    const result = await inspect(api, { ...source, driverId: localDriver, driverUri });
    assert.equal(result.status, 'native');
    assert.equal(result.driverId, `${driverUri}:${localDriver}`);
    assert.equal(result.canCreate, false);
    assert.deepEqual(events, []);
    assert.deepEqual(added, []);
    assert.deepEqual(closed, ['private-session']);
  }
});

test('custom views with standard-looking IDs do not trigger discovery or login', async () => {
  for (const views of [
    [{ id: 'list_devices' }, { id: 'add_devices' }],
    [{ id: 'login_credentials' }, { id: 'list_devices', template: 'list_devices' }, { id: 'add_devices', template: 'add_devices' }],
  ]) {
    const { api, events, added, closed } = fixture(views);
    const result = await inspect(api, source);
    assert.equal(result.status, 'native');
    assert.equal(result.canCreate, false);
    assert.deepEqual(events, []);
    assert.deepEqual(added, []);
    assert.deepEqual(closed, ['private-session']);
  }
});

test('keeps inspections with no saved identity to view metadata on confirmed app-layer drivers', async () => {
  for (const catalog of [
    { connectivity: ['cloud'] },
    { connectivity: [], userPath: '/app/Test.Example/drivers/weather/' },
  ]) {
    const { api, events, sessions, closed, added } = fixture();
    api.drivers.getDrivers = async () => [{ ...driver, ...catalog }];
    const sourceWithoutIdentity = { ...source, matchCandidates: [] };
    const inspected = await inspect(api, sourceWithoutIdentity);
    assert.equal(inspected.status, 'native');
    assert.equal(inspected.canCreate, false);
    assert.deepEqual(inspected.inspection, {
      reason: 'The driver offers standard pairing steps. This backup lacks a usable device identity for matching.',
      identityFields: [],
      steps: templates.map(step => ({ id: step, template: step })),
    });
    assert.deepEqual(sessions, [{ type: 'pair', driverId, zoneId: 'garden' }]);
    assert.deepEqual(closed, ['private-session']);
    await assert.rejects(create(api, sourceWithoutIdentity, 'fingerprint'), /original app/);
    assert.equal(sessions.length, 1);
    assert.deepEqual(events, []);
    assert.deepEqual(added, []);
  }
});

test('reports custom view names without returning raw session metadata', async () => {
  const { api, events, closed } = fixture([
    { id: 'advanced_setup', options: { account: 'private-account', password: 'private-password' } },
    { id: 'https://private.example', template: 'custom_wizard', navigation: { next: 'private-step' } },
    { id: 'x'.repeat(120) },
  ]);
  const inspected = await inspect(api, source);
  assert.equal(inspected.status, 'native');
  assert.deepEqual(inspected.inspection.steps, [{ id: 'advanced_setup' }, { template: 'custom_wizard' }]);
  assert.match(inspected.inspection.reason, /custom/);
  assert.doesNotMatch(JSON.stringify(inspected), /private/);
  assert.deepEqual(events, []);
  assert.deepEqual(closed, ['private-session']);
});

test('checks the session driver before inspecting its views', async () => {
  const { api, events, closed } = fixture();
  api.drivers.createPairSession = async () => ({
    id: 'private-session',
    type: 'pair',
    driverId: 'homey:app:test.other:weather',
    views: [{ id: 'foreign-step', template: 'list_devices' }],
  });
  const inspected = await inspect(api, source);
  assert.equal(inspected.canCreate, false);
  assert.match(inspected.inspection.reason, /different driver/);
  assert.doesNotMatch(JSON.stringify(inspected), /private|foreign/);
  assert.deepEqual(events, []);
  assert.deepEqual(closed, ['private-session']);
});

test('keeps radio, missing driver and unconfirmed app-layer pairing out of generic inspection', async () => {
  const { api, sessions } = fixture();
  assert.equal((await inspect(api, { ...source, matchCandidates: [] })).status, 'native');
  for (const connectivity of [['zigbee'], ['zwave'], ['matter'], ['ble']]) {
    api.drivers.getDrivers = async () => [{ ...driver, connectivity, userPath: '/app/test.example/drivers/weather/' }];
    assert.equal((await inspect(api, { ...source, matchCandidates: [] })).status, 'native');
  }
  api.drivers.getDrivers = async () => [{ ...driver, userPath: '/pair/vdevice/unknown/' }];
  assert.equal((await inspect(api, { ...source, matchCandidates: [] })).status, 'native');
  api.drivers.getDrivers = async () => [{ ...driver, connectivity: ['zigbee'] }];
  assert.equal((await inspect(api, source)).status, 'native');
  api.drivers.getDrivers = async () => [{ ...driver, id: 'other' }];
  assert.equal((await inspect(api, source)).status, 'unavailable');
  assert.deepEqual(sessions, []);
});

test('blocks changed candidate data and unverified creation', async () => {
  const { api, list, added } = fixture();
  const { fingerprint } = await inspect(api, source);
  list[1] = { ...candidate, data: { ...data, endpoint: 2 } };
  await assert.rejects(create(api, source, fingerprint), /preview has changed/);
  list[1] = candidate;
  api.drivers.createPairSessionDevice = async () => ({ id: 'new' });
  await assert.rejects(create(api, source, fingerprint), /could not be verified/);
  assert.deepEqual(added, []);
});

test('rechecks the inventory after discovery to avoid a duplicate on concurrent pairing', async () => {
  const { api, devices, added, list } = fixture();
  const { fingerprint } = await inspect(api, source);
  api.drivers.emitPairingEvent = async () => {
    devices.push({ ...candidate, id: 'already-added', class: source.class, driverId });
    return list;
  };
  await assert.rejects(create(api, source, fingerprint), /already present/);
  assert.deepEqual(added, []);
});

test('uses login only after explicit confirmation for the documented credential template', async () => {
  const { api, events, added } = fixture(login);
  const preview = await inspect(api, source);
  assert.equal(preview.status, 'credentials');
  assert.match(preview.inspection.reason, /requires sign-in/);
  assert.deepEqual(preview.inspection.steps, login.map(step => ({ id: step, template: step })));
  assert.equal(preview.inspection.discovery, undefined);
  assert.deepEqual(events, []);
  await assert.rejects(create(api, source, 'stale', credentials), /preview has changed/);
  assert.deepEqual(events, []);
  await assert.rejects(create(api, source, preview.fingerprint, { ...credentials, password: 'invalid' }), /Sign-in/);
  assert.deepEqual(events, ['login']);
  assert.equal(await create(api, source, preview.fingerprint, credentials), 'new');
  assert.deepEqual(events, ['login', 'login', 'list_devices']);
  assert.doesNotMatch(JSON.stringify(added), /private-password/);
});

test('uses a standard credential sequence after introductory views and verifies creation', async () => {
  const views = [
    { id: 'info' },
    { id: 'start' },
    { id: 'login_credentials', template: 'login_credentials', navigation: { next: 'choose_device' } },
    { id: 'choose_device', template: 'list_devices', navigation: { next: 'add_devices' } },
    { id: 'add_devices', template: 'add_devices' },
  ];
  const { api, closed, devices, events, added } = fixture(views);
  const preview = await inspect(api, source);
  assert.equal(preview.status, 'credentials');
  assert.equal(preview.canCreate, true);
  assert.match(preview.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(preview.inspection.steps, views.map(({ id, template }) => template ? { id, template } : { id }));
  assert.deepEqual(events, []);
  assert.deepEqual(added, []);
  assert.deepEqual(closed, ['private-session']);

  assert.equal(await create(api, source, preview.fingerprint, credentials), 'new');
  assert.deepEqual(events, ['login', 'list_devices']);
  assert.deepEqual(added, [{ name: source.name, zone: source.zone, data }]);
  assert.deepEqual(closed, ['private-session', 'private-session']);
  assert.equal(devices.length, 1);
  assert.equal(devices[0].driverId, driverId);
});

test('hands off credential sequences with unsupported or bypassed steps', async () => {
  for (const views of [
    [{ id: 'info' }, 'login_oauth2', ...login],
    [{ id: 'info' }, 'pincode', ...login],
    [{ id: 'info' }, 'login_credentials', { id: 'custom_setup' }, ...templates],
    [{ id: 'login_credentials' }, ...login],
    [{ id: 'info' }, { id: 'start' }, ...login.map(id => ({ id }))],
    [
      { id: 'info' },
      { id: 'login_credentials', template: 'login_credentials', navigation: { next: 'info' } },
      ...templates,
    ],
    [
      { id: 'info' },
      'login_credentials',
      { id: 'list_devices', template: 'list_devices', navigation: { next: 'info' } },
      'add_devices',
    ],
  ]) {
    const { api, closed, events, added } = fixture(views);
    const preview = await inspect(api, source);
    assert.equal(preview.status, 'native');
    assert.equal(preview.canCreate, false);
    assert.equal(preview.fingerprint, undefined);
    assert.deepEqual(events, []);
    assert.deepEqual(added, []);
    assert.deepEqual(closed, ['private-session']);
  }
});

test('requires a fresh confirmation if the standard credential sequence changes', async () => {
  const views = [{ id: 'info' }, { id: 'start' }, ...login];
  const { api, events, added, closed } = fixture(views);
  const original = await inspect(api, source);
  assert.equal(original.status, 'credentials');
  views[1] = { id: 'account_info' };
  const changed = await inspect(api, source);
  assert.equal(changed.status, 'credentials');
  assert.notEqual(changed.fingerprint, original.fingerprint);
  await assert.rejects(create(api, source, original.fingerprint, credentials), /preview has changed/);
  assert.deepEqual(events, []);
  assert.deepEqual(added, []);
  assert.deepEqual(closed, ['private-session', 'private-session', 'private-session']);
});

test('hands off unknown templates and credentials echoed by a driver', async () => {
  const custom = fixture(['login_oauth2', ...templates]);
  assert.equal((await inspect(custom.api, source)).status, 'native');
  assert.deepEqual(custom.events, []);
  const { api, list, added } = fixture(login);
  const { fingerprint } = await inspect(api, source);
  list[1] = { ...candidate, settings: credentials };
  await assert.rejects(create(api, source, fingerprint, credentials), /original app/);
  assert.deepEqual(added, []);
});

test('leaves unrelated sessions alone, masks failures and verifies cleanup', async () => {
  const { api, closed } = fixture();
  const open = api.drivers.createPairSession;
  api.drivers.createPairSession = failure(409);
  assert.equal((await inspect(api, source)).status, 'busy');
  assert.deepEqual(closed, []);
  api.drivers.createPairSession = open;
  api.drivers.emitPairingEvent = failure(500);
  const result = await inspect(api, source);
  assert.equal(result.status, 'native');
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual(closed, ['private-session']);
  api.drivers.getPairSession = failure(403);
  assert.equal((await inspect(api, source)).status, 'unconfirmed');
});
