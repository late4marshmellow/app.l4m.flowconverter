'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { capture } = require('../batch-backup');
const library = require('../batch-library');

test('interrupted chunk or metadata writes keep the previous backup intact', async () => {
  const values = new Map();
  const settings = {
    get: key => values.get(key),
    getKeys: () => [...values.keys()],
    set: (key, value) => values.set(key, value),
    unset: key => values.delete(key),
  };
  const devices = Array.from({ length: 100 }, (_, index) => ({
    id: randomUUID(), name: `Device ${index} ${'x'.repeat(480)}`, settingsObj: false,
  }));
  const api = {
    devices: { getDevices: async () => devices },
    flow: { getFlows: async () => ({}), getAdvancedFlows: async () => ({}) },
  };
  const batch = await capture(api, devices.map(device => device.id));
  const { id, backupName } = await library.save(settings, batch, '  Downstairs lights  ');
  assert.equal(backupName, 'Downstairs lights');
  const originalKeys = settings.getKeys();
  assert.ok(originalKeys.filter(key => /_\d+$/.test(key)).length > 1);
  await assert.rejects(library.save(settings, batch, 'x'.repeat(121)), /backup name/);
  assert.deepEqual(settings.getKeys(), originalKeys);
  const originalSet = settings.set;
  settings.set = (key, value) => originalSet(key, /_1$/.test(key) ? value.slice(0, -1) : value);
  await assert.rejects(library.save(settings, batch), /complete backup/);
  assert.deepEqual(settings.getKeys(), originalKeys);
  settings.set = (key, value) => {
    originalSet(key, value);
    if (value?.parts) {
      throw new Error('Fixture failed after publishing metadata');
    }
  };
  await assert.rejects(library.save(settings, batch), /complete backup/);
  assert.deepEqual(settings.getKeys(), originalKeys);
  assert.deepEqual(library.loadEntry(settings, id), { batch, backupName: 'Downstairs lights' });
  const brokenId = randomUUID();
  values.set(`flowconverter_batch_${brokenId}`, { parts: 10 });
  assert.deepEqual(library.list(settings), [
    { id, count: devices.length, createdAt: batch.createdAt, backupName: 'Downstairs lights' },
    { id: brokenId, count: null, createdAt: '', unreadable: true },
  ]);
});

test('deleting a backup removes only its chunks and progress and can resume after a storage error', async () => {
  const values = new Map();
  const settings = {
    get: key => values.get(key),
    getKeys: () => [...values.keys()],
    set: (key, value) => values.set(key, value),
    unset: key => values.delete(key),
  };
  const device = { id: randomUUID(), name: 'Switch', settingsObj: false };
  const batch = await capture({
    devices: { getDevices: async () => [device] },
    flow: { getFlows: async () => ({}), getAdvancedFlows: async () => ({}) },
  }, [device.id]);
  const { id: keep } = await library.save(settings, batch);
  const { id } = await library.save(settings, batch);
  const name = `flowconverter_batch_${id}`;
  await library.checkpoint(settings, id, { targets: {} });
  values.set(`${name}_1`, 'extra chunk from unreadable backup');
  values.set(name, { parts: 2 });
  const remove = settings.unset;
  settings.unset = key => {
    if (key === `${name}_progress`) {
      return false;
    }
    return remove(key);
  };
  await assert.rejects(library.remove(settings, id), /Could not delete/);
  assert.equal(library.list(settings).find(item => item.id === id).unreadable, true);
  settings.unset = remove;
  assert.deepEqual(await library.remove(settings, id), { removed: true });
  assert.deepEqual(await library.remove(settings, id), { removed: true });
  assert.ok(settings.getKeys().every(key => !key.startsWith(name)));
  assert.deepEqual(library.load(settings, keep), batch);
  await assert.rejects(library.remove(settings, '../other'), /Invalid backup ID/);
});
