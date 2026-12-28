'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { snapshotDevice } = require('../snapshot');
const { list, save, load, loadEntry, remove, validate, seal, unseal } = require('../snapshot-store');

function library() {
  const values = new Map([['_tok_enc', 'private']]);
  return {
    getKeys: () => [...values.keys()],
    get: key => values.get(key),
    set: (key, value) => values.set(key, value),
    unset: key => values.delete(key),
  };
}

async function diagnostic() {
  const id = '872f5e6f-1266-4ce3-96db-da1aa1f116f1';
  return snapshotDevice({
    devices: {
      getDevices: async () => [{
        id, name: 'Lamp', zone: '932c1e5a-e38a-4424-a5c8-2d4096aba755', capabilities: ['dim'], data: { serial: '123' },
      }],
      getDeviceSettingsObj: async () => [{ id: 'delay', type: 'number' }],
    },
    flow: {
      getFlows: async () => [{ id: 'fb93cb16-e407-40db-9786-d8b5946b821b', name: 'Dim', trigger: { uri: `homey:device:${id}` } }],
      getAdvancedFlows: async () => ({}),
    },
  }, id);
}

test('keeps independent copies per save and lists newest captures first', async () => {
  const settings = library();
  const snapshot = await diagnostic();
  snapshot.createdAt = '2026-01-01T00:00:00.000Z';
  const first = await save(settings, snapshot, '  Before renovations  ');
  snapshot.device.zone = null;
  snapshot.createdAt = '2026-02-01T00:00:00.000Z';
  const second = await save(settings, snapshot, '   ');
  await assert.rejects(save(settings, snapshot, 'x'.repeat(121)), /backup name/);
  await assert.rejects(save(settings, snapshot, { invalid: true }), /backup name/);
  assert.notEqual(first.id, second.id);
  assert.equal(first.backupName, 'Before renovations');
  assert.equal(Object.hasOwn(second, 'backupName'), false);
  assert.deepEqual(list(settings), [
    { ...second, name: 'Lamp', createdAt: snapshot.createdAt },
    { ...first, name: 'Lamp', createdAt: '2026-01-01T00:00:00.000Z' },
  ]);
  const entry = loadEntry(settings, first.id);
  assert.equal(entry.backupName, 'Before renovations');
  assert.equal(entry.snapshot.device.name, 'Lamp');
  assert.ok(entry.snapshot.device.zone);
  load(settings, second.id).device.name = 'Edited';
  assert.deepEqual(load(settings, second.id), snapshot);
  assert.deepEqual(await remove(settings, second.id), { removed: true });
  assert.throws(() => load(settings, second.id), /not found/);
  assert.equal(list(settings).length, 1);
  assert.equal(settings.get('_tok_enc'), 'private');
});

test('isolates an unreadable entry without hiding other snapshots', async () => {
  const settings = library();
  const { id } = await save(settings, await diagnostic());
  await save(settings, await diagnostic());
  await settings.set(`diagnostic_snapshot_${id}`, {});
  assert.equal(list(settings).length, 2);
  assert.equal(list(settings)[1].name, 'Unreadable snapshot');
  assert.throws(() => load(settings, id));
  await remove(settings, id);
  assert.equal(list(settings).length, 1);
});

test('rejects invalid IDs before accessing settings', async () => {
  for (const id of ['_tok_enc', '__proto__', null, {}, ['872f5e6f-1266-4ce3-96db-da1aa1f116f1']]) {
    assert.throws(() => load({}, id), /Invalid snapshot ID/);
    await assert.rejects(remove({}, id), /Invalid snapshot ID/);
  }
});

test('accepts partial reads with warnings but rejects unsupported formats, bad types and extra properties', async () => {
  const snapshot = await diagnostic();
  const { device } = snapshot;
  const partial = { ...snapshot, flows: null, warnings: ['Flows could not be read.'] };
  assert.deepEqual(validate(partial), partial);
  const optional = { ...snapshot, device: { ...device, iconOverride: '', virtualClass: '' } };
  assert.deepEqual(validate(optional), optional);
  const power = { ...snapshot, device: { ...device, zigbeePower: 'mains' } };
  assert.deepEqual(validate(power), power);
  for (const invalid of [
    null, {}, { ...snapshot, version: 3 }, { ...snapshot, format: 'other' }, { ...snapshot, token: 'hidden' },
    { ...snapshot, createdAt: 'today' }, { ...snapshot, device: { ...device, id: '' } },
    { ...snapshot, device: { ...device, zone: 'kitchen' } },
    { ...snapshot, device: { ...device, zigbeePower: 'wired' } },
    { ...snapshot, device: { ...device, settings: { password: 'secret' } } },
    { ...snapshot, device: { ...device, settingsSchema: [{ id: 'delay', type: 'number', value: 1 }] } },
    { ...snapshot, device: { ...device, matchCandidates: [{ key: 'id', sha256: 'plain' }] } },
    { ...snapshot, flows: [{ ...snapshot.flows[0], trigger: {} }] },
    { ...snapshot, advancedFlows: [{}] },
  ]) {
    assert.throws(() => validate(invalid), /diagnostic/);
  }
  const huge = { ...snapshot, flows: Array(200).fill({ ...snapshot.flows[0], name: 'x'.repeat(500) }) };
  assert.throws(() => validate(huge), /64 KiB/);
});

test('loads legacy plaintext v1 records and encrypts all new saves', async () => {
  const settings = library();
  const snapshot = await diagnostic();
  snapshot.version = 1;
  delete snapshot.device.settings;
  const id = 'f59307ef-3404-4b81-878b-cabdf6666325';
  settings.set(`diagnostic_snapshot_${id}`, snapshot);
  assert.deepEqual(load(settings, id), snapshot);
  const copy = await save(settings, snapshot);
  assert.deepEqual(load(settings, copy.id), snapshot);
  assert.ok(settings.get(`diagnostic_snapshot_${copy.id}`).ciphertext);
  snapshot.device.settings = {};
  assert.throws(() => validate(snapshot));
});

test('rejects unknown, unsafe and incorrectly typed settings before encryption', async () => {
  const snapshot = await diagnostic();
  assert.equal(snapshot.version, 2);
  snapshot.device.settings = { delay: 0 };
  assert.deepEqual(validate(snapshot), snapshot);
  for (const values of [{ delay: '0' }, { delay: Infinity }, { delay: null }, { delay: {} }, { unknown: 5 }, [], null]) {
    snapshot.device.settings = values;
    assert.throws(() => validate(snapshot), /diagnostic/);
  }
  snapshot.device.settingsSchema = [{ id: '__proto__', type: 'text' }];
  snapshot.device.settings = JSON.parse('{"__proto__":"test"}');
  assert.throws(() => validate(snapshot), /diagnostic/);
  delete snapshot.device.settings;
  assert.throws(() => validate(snapshot), /diagnostic/);
});

test('persists camera settings encrypted, rejects tampering and isolates installations', async () => {
  const settings = library();
  const snapshot = await diagnostic();
  snapshot.device.driverId = 'homey:virtualdrivervirtualipcamera:driver';
  snapshot.device.settings = { url: 'https://user:secret@example.invalid/snapshot' };
  const [one, two] = await Promise.all([seal(settings, snapshot), seal(settings, snapshot)]);
  assert.notEqual(one.iv, two.iv);
  assert.deepEqual(unseal(settings, one), snapshot);
  assert.deepEqual(unseal(settings, two), snapshot);
  const result = await save(settings, snapshot);
  assert.doesNotMatch(JSON.stringify(settings.getKeys().map(settings.get)), /secret|example|Lamp/);
  assert.deepEqual(load(settings, result.id), snapshot);
  assert.throws(() => unseal(settings, { ...one, tag: two.tag }));
  assert.throws(() => unseal(settings, { ...one, ciphertext: two.ciphertext }));
  assert.throws(() => unseal(settings, { ...one, iv: two.iv }));
  assert.throws(() => unseal(settings, { ...one, extra: true }));
  assert.throws(() => unseal(settings, snapshot));
  assert.throws(() => unseal(library(), one));
});

test('refuses overflow and preserves the original records', async () => {
  const settings = library();
  const snapshot = await diagnostic();
  for (let i = 0; i < 50; i += 1) {
    await save(settings, snapshot);
  }
  const before = list(settings);
  await assert.rejects(save(settings, snapshot), /full/);
  assert.deepEqual(list(settings), before);
});

test('failed writes release the save lock and concurrent saves cannot bypass capacity checks', async () => {
  const settings = library();
  const snapshot = await diagnostic();
  const originalSet = settings.set;
  settings.set = async () => {
    throw new Error('Write failed');
  };
  const pending = save(settings, snapshot);
  await assert.rejects(save(settings, snapshot), /being saved/);
  await assert.rejects(pending, /Write failed/);
  settings.set = originalSet;
  await save(settings, snapshot);
  assert.equal(list(settings).length, 1);
});
