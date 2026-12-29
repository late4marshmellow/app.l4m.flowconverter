'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const single = require('../restore-flows');
const batch = require('../batch-flows');

function fixture(mode) {
  const source = { id: 'old', class: 'sensor', driverId: 'temperature', capabilities: ['measure_battery'] };
  const target = { ...source, id: 'new', name: 'Indoor sensor' };
  const token = 'homey:device:old|measure_temperature';
  const normal = {
    id: 'one', name: 'Heating', conditions: [{ droptoken: token }],
    actions: [{ args: { deviceId: source.id, text: '[[homey:device:external|other]]' } }],
  };
  const advanced = {
    id: 'two', name: 'Display', cards: {
      message: { type: 'action', args: { text: `Temperature [[${token}]]` }, output: ['next'] },
    },
  };
  const backup = { device: source, flows: [{ id: normal.id }], advancedFlows: [{ id: advanced.id }] };
  const devices = [target, { id: 'external' }];
  const writes = [];
  const flow = {
    getFlows: async () => [normal],
    getAdvancedFlows: async () => [advanced],
    getFlow: async () => normal,
    getAdvancedFlow: async () => advanced,
    updateFlow: async arg => {
      writes.push(arg.id);
      Object.assign(normal, arg.flow);
    },
    updateAdvancedFlow: async arg => {
      writes.push(arg.id);
      Object.assign(advanced, arg.advancedflow);
    },
  };
  const api = { flow, devices: { getDevices: async () => devices } };
  async function preview(recreate = false) {
    if (mode === 'batch') {
      const plan = await batch.plan(api, [backup], { old: target.id }, devices);
      return { ...plan, apply: () => batch.apply(api, plan) };
    }
    const items = await single.plan(api, backup, recreate ? 'recreate' : target.id, true);
    return { ...single.deferredFlows(items), apply: () => single.repair(api, items, source.id, target.id) };
  }
  return { preview, normal, advanced, flow, target, source, writes };
}

for (const mode of ['single', 'batch']) {
  test(`${mode} checks live direct and embedded tokens even when absent from the snapshot`, async () => {
    const { preview, normal, advanced, source, target, writes } = fixture(mode);
    for (const capabilities of [['measure_battery'], ['measure_temperature']]) {
      source.capabilities = capabilities;
      const check = await preview();
      assert.deepEqual(check.deferredIds, ['one', 'two']);
      assert.match(check.deferredReasons.one, /Heating.*measure_temperature/);
      assert.match(check.deferredReasons.two, /Display.*measure_temperature/);
      const result = await check.apply();
      assert.equal(result.updated, 0);
      assert.deepEqual(result.deferredIds, check.deferredIds);
      assert.deepEqual(writes, []);
    }
    target.capabilitiesObj = { measure_temperature: {} };
    const ready = await preview();
    assert.deepEqual(ready.deferredIds, []);
    assert.deepEqual(writes, []);
    assert.equal((await ready.apply()).updated, 2);
    assert.equal(normal.conditions[0].droptoken, 'homey:device:new|measure_temperature');
    assert.deepEqual(normal.actions[0].args, { deviceId: 'new', text: '[[homey:device:external|other]]' });
    assert.equal(advanced.cards.message.args.text, 'Temperature [[homey:device:new|measure_temperature]]');
    assert.deepEqual(advanced.cards.message.output, ['next']);
  });

  test(`${mode} verifies device cards by owner and category and writes only compatible Flows`, async () => {
    const { preview, normal, advanced, flow, target, writes } = fixture(mode);
    target.capabilities = ['measure_battery', 'measure_temperature'];
    normal.conditions[0].id = 'warm';
    normal.conditions[0].ownerUri = 'homey:device:old';
    advanced.cards.message.id = 'homey:device:old:warm';
    flow.getFlowCardConditions = async () => [{ uri: 'homey:device:new', id: 'warm' }];
    flow.getFlowCardActions = async () => [{ id: 'homey:device:external:warm' }];
    const missing = await preview();
    assert.deepEqual(missing.deferredIds, ['two']);
    assert.match(missing.deferredReasons.two, /Display.*action card.*new:warm/);
    flow.getFlowCardActions = async () => {
      throw new Error('private failure');
    };
    const partial = await preview();
    assert.deepEqual(writes, []);
    const result = await partial.apply();
    assert.equal(result.updated, 1);
    assert.equal(result.failed, 0);
    assert.match(result.deferredReasons.two, /Display.*action card.*warm/);
    assert.deepEqual(writes, ['one']);
    assert.equal(normal.conditions[0].ownerUri, 'homey:device:new');
    assert.equal(advanced.cards.message.id, 'homey:device:old:warm');
    flow.getFlowCardActions = async () => [{ id: 'homey:device:new:warm' }];
    assert.equal((await (await preview()).apply()).updated, 1);
    assert.deepEqual(writes, ['one', 'two']);
  });
}

test('single repair validates a newly created device and rejects mixed IDs before any write', async () => {
  const { preview, normal, target, writes } = fixture('single');
  normal.trigger = { uri: 'homey:device:new' };
  const pending = await preview(true);
  assert.deepEqual(writes, []);
  const result = await pending.apply();
  assert.match(result.deferredReasons.one, /merge/);
  assert.match(result.deferredReasons.two, /measure_temperature/);
  assert.deepEqual(writes, []);
  target.capabilities = ['measure_temperature'];
  const ready = await preview();
  target.capabilities = [];
  assert.equal((await ready.apply()).updated, 0);
  assert.deepEqual(writes, []);
});
