'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { encode, decode } = require('../snapshot-transfer');
const handlers = require('../api');
const { snapshotDevice } = require('../snapshot');

test('transfer preserves Unicode and accepts line wrapping or plain JSON', () => {
  const snapshot = { name: 'Kjøkken 🌡️ 灯', capabilities: ['dim'] };
  const code = encode(snapshot);
  assert.match(code, /^FC1\.[\w-]+\.[\w-]+$/);
  assert.deepEqual(decode(code.replace(/.{9}/g, '$&\r\n')), snapshot);
  assert.deepEqual(decode(JSON.stringify(snapshot, null, 2)), snapshot);
});

test('transfer rejects corruption, unknown versions, malformed JSON and oversized inputs', () => {
  const code = encode({ name: 'Test' });
  assert.throws(() => decode(code.slice(0, -1)), /damaged/);
  assert.throws(() => decode(code.replace('FC1', 'FC2')), /FC1/);
  assert.throws(() => decode('{'), /Invalid JSON/);
  assert.throws(() => decode('x'.repeat(270000)), /256 KiB/);
  assert.throws(() => decode(encode({ name: 'x'.repeat(66000) })), /oversized/);
});

test('the Lab loads saved and pasted snapshots independently without applying either', async () => {
  const id = '11fa7335-9a31-4e74-a886-6cd1a094625a';
  const snapshot = await snapshotDevice({
    devices: { getDevices: async () => [{
      id, name: 'Lys 🌙', driverId: 'homey:virtualdrivervirtualipcamera:driver', class: 'camera',
      settingsObj: false, settings: { url: 'rtsp://demo:example@camera.invalid/stream' },
    }] },
    flow: { getFlows: async () => ({}), getAdvancedFlows: async () => ({}) },
  }, id);
  const records = new Map();
  handlers.setApp({ homey: { settings: {
    getKeys: () => [...records.keys()],
    get: key => records.get(key),
    set: (key, value) => records.set(key, value),
    unset: key => records.delete(key),
  } } });
  const saved = await handlers.saveSnapshot({ body: { snapshot } });
  await assert.rejects(handlers.applyRestore({ body: { snapshot, targetId: id } }), /Preview/);
  const loaded = await handlers.loadSnapshot({ query: saved });
  assert.doesNotMatch(JSON.stringify(loaded), /camera.invalid/);
  assert.deepEqual(loaded.device.savedSettingKeys, ['url']);
  const { code } = await handlers.exportSnapshot({ body: { snapshot: loaded } });
  await handlers.removeSnapshot({ body: saved });
  for (const json of [code, JSON.stringify(snapshot)]) {
    const imported = await handlers.importSnapshot({ body: { json } });
    assert.equal((await handlers.exportSnapshot({ body: { snapshot: imported } })).code, code);
  }
  const password = 'local-test';
  const protectedCode = await handlers.exportSnapshot({ body: { snapshot: loaded, password } });
  const json = protectedCode.code;
  assert.match(json, /^FC2\./);
  assert.deepEqual(decode(code), snapshot);
  await assert.rejects(handlers.importSnapshot({ body: { json } }), /password/);
  await assert.rejects(handlers.importSnapshot({ body: { json, password: 'wrong' } }), /Incorrect/);
  await assert.rejects(handlers.importSnapshot({ body: { json: json.replace(/^FC2\../, 'FC2.!'), password } }));
  records.clear();
  const restored = await handlers.importSnapshot({ body: { json, password } });
  assert.equal((await handlers.exportSnapshot({ body: { snapshot: restored } })).code, code);
  await assert.rejects(handlers.exportSnapshot({ body: { snapshot: loaded } }));
  await assert.rejects(handlers.importSnapshot({ body: { json: encode({ ...snapshot, version: 99 }) } }));
  assert.deepEqual(await handlers.listSnapshots(), []);
});
