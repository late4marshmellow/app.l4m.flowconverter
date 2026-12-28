'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ZigbeeRecovery = require('../zigbee-recovery');
const { candidates } = require('../zigbee-identity');

const driverId = 'homey:app:test.example:bulb';
const settings = { zb_ieee_address: '0123456789abcdef', zb_product_id: 'Lamp', zb_manufacturer_name: 'Example' };
const source = {
  id: 'old', zone: 'room', class: 'light', driverId: 'bulb', driverUri: 'homey:app:test.example',
  matchCandidates: candidates({ settings }),
};
const target = { id: 'new', class: 'light', driverId, settings };
const driver = {
  id: driverId, ready: true, pair: true, connectivity: ['zigbee'], userPath: '/pair/vdevice/virtualdriverzigbee/',
};
const zigbee = { driverName: 'Bulb', manufacturerName: ['Example'], productId: ['Lamp', 'Lamp 2'] };
const session = {
  id: 'private-session', type: 'pair', driverId: 'homey:virtualdriverzigbee:driver', views: [{ id: 'add_node' }], zigbee,
};

function fail(statusCode) {
  return async () => {
    throw Object.assign(new Error('private details'), { statusCode });
  };
}

function fixture({ pairSession = session, getLanguage } = {}) {
  const devices = [];
  const calls = [];
  const timers = new Map();
  const api = {
    __token: 'private-key',
    devices: { getDevices: async () => devices },
    drivers: {
      getDrivers: async () => [driver],
      createPairSession: async options => {
        calls.push(options);
        return pairSession;
      },
      emitPairingEvent: async options => calls.push(options),
      emitPairingHeartbeat: async ({ id }) => calls.push(['heartbeat', id]),
      deletePairSession: async ({ id }) => calls.push(['delete', id]),
      getPairSession: fail(404),
    },
  };
  const recovery = new ZigbeeRecovery(async () => api, {
    setTimeout(callback, delay) {
      timers.set(callback, delay);
      return callback;
    },
    clearTimeout: callback => timers.delete(callback),
  }, getLanguage);
  return { recovery, timers, calls, api, devices };
}

test('uses only the saved app driver and supplies model filters from the Zigbee session', async () => {
  const { recovery, api, devices, calls, timers } = fixture();
  assert.equal((await recovery.check(api, source)).canStart, true);
  assert.deepEqual(calls, []);
  const start = await recovery.start(source);
  assert.equal(start.status, 'waiting');
  assert.ok(start.sessionId);
  assert.equal(start.guide, undefined);
  assert.doesNotMatch(JSON.stringify(start), /private|0123456789abcdef/);
  assert.deepEqual(calls[0].pairsession, { type: 'pair', driverId, zoneId: source.zone });
  assert.equal(calls[1].id, session.id);
  assert.equal(calls[1].event, 'options');
  assert.deepEqual(calls[1].data, { zone: source.zone, manufacturerName: zigbee.manufacturerName, productId: zigbee.productId });
  assert.equal((await recovery.start(source)).status, 'busy');
  assert.deepEqual(await recovery.check(api, source), start);
  assert.equal((await recovery.check(api, { ...source, id: 'other' })).status, 'busy');
  assert.equal((await recovery.status('other', true)).status, 'lost');
  const polls = await Promise.all([recovery.status(start.sessionId), recovery.status(start.sessionId)]);
  assert.deepEqual(polls, [start, start]);
  assert.deepEqual(calls.slice(2), [['heartbeat', session.id]]);
  devices.push(target);
  const matched = await recovery.status(start.sessionId);
  assert.equal(matched.status, 'matched');
  assert.equal(matched.targetId, target.id);
  assert.deepEqual(await recovery.status(start.sessionId), matched);
  assert.deepEqual(calls.slice(3), [['delete', session.id]]);
  assert.equal(timers.size, 0);
  assert.equal(api.__token, undefined);
});

test('carries original driver instructions and image through active status and resume', async () => {
  const pairSession = {
    ...session,
    zigbee: {
      ...zigbee,
      learnmode: {
        instruction: { en: 'Hold the button.', no: 'Trykk &amp; hold.<br><br>Vent på lyset.' },
        image: '/drivers/bulb/assets/learnmode.svg',
        private: 'not for the browser',
      },
    },
  };
  const { recovery, api } = fixture({ pairSession, getLanguage: () => 'no-NO' });
  const started = await recovery.start(source);
  assert.deepEqual(started.guide, {
    instruction: 'Trykk & hold.\n\nVent på lyset.',
    image: '/app/test.example/drivers/bulb/assets/learnmode.svg',
  });
  assert.deepEqual((await recovery.check(api, source)).guide, started.guide);
  assert.deepEqual((await recovery.status(started.sessionId)).guide, started.guide);
  assert.equal((await recovery.status(started.sessionId, true)).guide, undefined);
});

test('falls back to English and restricts guide images to assets of the original app', async () => {
  const allowed = '/app/test.example/assets/guide.png';
  for (const image of [allowed, 'https://example.invalid/guide.png', '/app/other.app/guide.png',
    '/drivers/../assets/guide.png', '/drivers/%2e%2e/assets/guide.png', '/drivers/guide.png?token=private']) {
    const pairSession = {
      ...session,
      zigbee: {
        ...zigbee,
        learnmode: { instruction: { en: '<p>Hold the button.</p><script>Private data</script>' }, image },
      },
    };
    const { recovery } = fixture({ pairSession, getLanguage: () => 'es' });
    const started = await recovery.start(source);
    assert.deepEqual(started.guide, { instruction: 'Hold the button.', image: image === allowed ? allowed : '' });
    await recovery.status(started.sessionId, true);
  }
});

test('never starts pairing for matched hardware or invalid identity', async () => {
  const { recovery, calls, devices } = fixture();
  devices.push(target);
  assert.equal((await recovery.start(source)).status, 'matched');
  assert.equal((await recovery.start({ ...source, matchCandidates: [] })).status, 'invalid');
  assert.deepEqual(calls, []);
});

test('refuses unrelated, unavailable or non-Zigbee drivers without falling back to generic pairing', async () => {
  for (const override of [{ id: 'other' }, { ready: false }, { pair: false }, { connectivity: ['wifi'] }, { userPath: '/other' }]) {
    const { api, calls, recovery } = fixture();
    api.drivers.getDrivers = async () => [{ ...driver, ...override }];
    assert.equal((await recovery.start(source)).status, 'unavailable');
    assert.deepEqual(calls, []);
  }
});

test('stops on wrong driver, wrong class, ambiguous endpoints or unexpected hardware', async () => {
  for (const [status, additions] of [
    ['wrong-driver', [{ ...target, driverId: 'other' }]],
    ['mismatch', [{ ...target, class: 'socket' }]],
    ['ambiguous', [target, { ...target, id: 'second' }]],
    ['unexpected', [{ ...target, settings: { zb_ieee_address: 'fedcba9876543210' } }]],
    ['unexpected', [{ id: 'unknown', flags: ['zigbee'] }]],
    ['unexpected', [target, { id: 'other', flags: ['zigbee'] }]],
  ]) {
    const { recovery, devices, calls } = fixture();
    const { sessionId } = await recovery.start(source);
    devices.push(...additions);
    const result = await recovery.status(sessionId);
    assert.equal(result.status, status);
    assert.equal(result.targetId, undefined);
    assert.deepEqual(calls.slice(2), [['delete', session.id]]);
  }
});

test('creation failures never affect an existing pairing session', async () => {
  for (const [code, status] of [[409, 'busy'], [500, 'unknown']]) {
    const { api, calls, recovery } = fixture();
    api.drivers.createPairSession = fail(code);
    const result = await recovery.start(source);
    assert.equal(result.status, status);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.deepEqual(calls, []);
    assert.equal(api.__token, undefined);
  }
});

test('closes unsupported sessions before emitting options', async () => {
  for (const override of [
    { driverId: 'other' }, { views: [] }, { zigbee: { ...zigbee, installCode: true } },
    { zigbee: { ...zigbee, manufacturerName: 'wrong' } }, { zigbee: { ...zigbee, productId: 'wrong' } },
  ]) {
    const { api, recovery, calls } = fixture();
    api.drivers.createPairSession = async () => ({ ...session, ...override });
    assert.equal((await recovery.start(source)).status, 'unsupported');
    assert.deepEqual(calls, [['delete', session.id]]);
  }
});

test('releases owned sessions on options or heartbeat failure', async () => {
  for (const operation of ['emitPairingEvent', 'emitPairingHeartbeat']) {
    const { api, recovery, calls } = fixture();
    api.drivers[operation] = fail(500);
    const start = await recovery.start(source);
    const result = start.sessionId ? await recovery.status(start.sessionId) : start;
    assert.equal(result.status, operation === 'emitPairingEvent' ? 'unsupported' : 'lost');
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.deepEqual(calls.at(-1), ['delete', session.id]);
    assert.equal(api.__token, undefined);
  }
});

test('cancellation, server shutdown and client inactivity each clean up exactly once', async () => {
  for (const action of ['cancel', 'shutdown', 'timeout']) {
    const { recovery, calls, timers, api } = fixture();
    const { sessionId } = await recovery.start(source);
    if (action === 'timeout') {
      const [[expire, delay]] = timers;
      assert.ok(delay > 0 && delay <= 18000);
      await expire();
    } else if (action === 'cancel') {
      await recovery.status(sessionId, true);
    }
    await recovery.shutdown();
    assert.equal((await recovery.status(sessionId)).status, action === 'timeout' ? 'timeout' : 'cancelled');
    assert.deepEqual(calls.slice(2), [['delete', session.id]]);
    assert.equal(timers.size, 0);
    assert.equal(api.__token, undefined);
  }
});

test('shutdown during session creation closes the returned session without emitting options', async () => {
  const { api, recovery, calls } = fixture();
  const opened = Promise.withResolvers();
  const created = Promise.withResolvers();
  api.drivers.createPairSession = () => {
    opened.resolve();
    return created.promise;
  };
  const start = recovery.start(source);
  await opened.promise;
  const stop = recovery.shutdown();
  created.resolve(session);
  await stop;
  assert.equal((await start).status, 'cancelled');
  assert.deepEqual(calls, [['delete', session.id]]);
});

test('never claims a hardware match when Homey does not confirm cleanup', async () => {
  for (const getPairSession of [fail(403), async () => session]) {
    const { api, recovery, devices } = fixture();
    api.drivers.getPairSession = getPairSession;
    const { sessionId } = await recovery.start(source);
    devices.push(target);
    const result = await recovery.status(sessionId);
    assert.equal(result.status, 'unconfirmed');
    assert.equal(result.targetId, undefined);
    assert.equal(api.__token, undefined);
  }
});

test('heartbeats do not extend the hard pairing deadline', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const { recovery, calls } = fixture();
  const { sessionId } = await recovery.start(source);
  for (let i = 0; i < 8; i++) {
    now += 10000;
    assert.equal((await recovery.status(sessionId)).status, 'waiting');
  }
  now += 10000;
  assert.equal((await recovery.status(sessionId)).status, 'timeout');
  assert.deepEqual(calls.at(-1), ['delete', session.id]);
});
