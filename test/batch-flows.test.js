'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { plan, apply } = require('../batch-flows');

const replacements = ['b', 'c', 'x', 'y'].map(id => ({ id, capabilities: ['v'] }));

function fixture() {
  const backups = ['a', 'b'].map(id => ({ device: { id }, flows: [{ id: 'one' }], advancedFlows: [{ id: 'two' }] }));
  const normal = { id: 'one', trigger: { uri: 'homey:device:a' }, actions: [{ args: { deviceId: 'b', text: 'a' } }] };
  const advanced = { id: 'two', cards: { start: { id: 'homey:device:b:on', text: '[[homey:device:a|v]] [[homey:device:b|v]]' } } };
  const writes = [];
  const reads = [];
  const flow = {
    getFlowCardActions: async () => replacements.map(({ id }) => ({ id: `homey:device:${id}:on` })),
    getFlows: async () => [normal, { ...normal, id: 'other' }],
    getAdvancedFlows: async () => [advanced],
    getFlow: async options => {
      reads.push(options);
      return normal;
    },
    getAdvancedFlow: async options => {
      reads.push(options);
      return advanced;
    },
    updateFlow: async arg => {
      writes.push(arg.id);
      Object.assign(normal, arg.flow);
    },
    updateAdvancedFlow: async arg => {
      writes.push(arg.id);
      Object.assign(advanced, arg.advancedflow);
    },
  };
  return { api: { flow }, backups, normal, advanced, writes, reads };
}

test('batch remaps each original reference once without cascading, including embedded tokens', async () => {
  const { api, backups, normal, advanced, writes, reads } = fixture();
  const preview = await plan(api, backups, { a: 'b', b: 'c' }, replacements);
  assert.deepEqual(writes, []);
  assert.equal((await apply(api, preview)).updated, 2);
  assert.deepEqual(writes, ['one', 'two']);
  assert.deepEqual(reads, ['one', 'one', 'two', 'two'].map(id => ({ id, $cache: false })));
  assert.equal(normal.trigger.uri, 'homey:device:b');
  assert.deepEqual(normal.actions[0].args, { deviceId: 'c', text: 'a' });
  assert.equal(advanced.cards.start.id, 'homey:device:c:on');
  assert.equal(advanced.cards.start.text, '[[homey:device:b|v]] [[homey:device:c|v]]');
});

test('unresolved references defer only affected Flows, including references absent from the second snapshot', async () => {
  const { api, backups, normal, advanced, writes } = fixture();
  backups[1].advancedFlows = [];
  backups[1].device.name = 'Kitchen sensor';
  advanced.name = 'Heating routine';
  normal.actions = [];
  const preview = await plan(api, backups, { a: 'x' }, replacements);
  assert.deepEqual(preview.deferredIds, ['two']);
  assert.match(preview.deferredReasons.two, /Heating routine.*Kitchen sensor/);
  await apply(api, preview);
  assert.deepEqual(writes, ['one']);
  const resumed = await plan(api, backups, { a: 'x', b: 'y' }, replacements);
  assert.equal((await apply(api, resumed)).updated, 1);
  assert.deepEqual(writes, ['one', 'two']);
});

test('changed Flows are skipped and unverified writes fail', async () => {
  const { api, backups, normal, writes } = fixture();
  const preview = await plan(api, backups, { a: 'x', b: 'y' }, replacements);
  normal.actions = [];
  api.flow.updateAdvancedFlow = async () => {};
  const result = await apply(api, preview);
  assert.deepEqual(result.failedIds, ['one', 'two']);
  assert.equal(result.updated, 0);
  assert.deepEqual(writes, []);
});

test('unchanged IDs stay intact and ambiguous merges are deferred', async () => {
  const { api, backups } = fixture();
  assert.deepEqual(await plan(api, backups, { a: 'a', b: 'b' }), { items: [], deferredIds: [] });
  const result = await plan(api, backups, { a: 'b', b: 'b' });
  assert.deepEqual(result.deferredIds, ['one', 'two']);
  assert.match(result.deferredReasons.one, /merge/);
});

test('capability drift defers missing tokens and verifies the cards that can still be repaired', async () => {
  const { api, backups, normal, advanced } = fixture();
  backups[0].device.capabilities = ['probe', 'v'];
  const devices = replacements;
  normal.trigger.id = 'read';
  normal.actions.push({ args: { token: '[[homey:device:a|probe]]' } });
  advanced.cards.fromA = { id: 'homey:device:a:read' };
  let result = await plan(api, backups, { a: 'x', b: 'y' }, devices);
  assert.deepEqual(result.deferredIds, ['one', 'two']);
  assert.match(result.deferredReasons.one, /probe/);
  assert.match(result.deferredReasons.two, /card/);
  api.flow.getFlowCardTriggers = async () => [{ id: 'homey:device:x:read' }];
  result = await plan(api, backups, { a: 'x', b: 'y' }, devices);
  assert.deepEqual(result.deferredIds, ['one']);
  assert.equal(result.items[0].next.cards.fromA.id, 'homey:device:x:read');
  normal.actions.pop();
  delete api.flow.getFlowCardTriggers;
  result = await plan(api, backups, { a: 'x', b: 'y' }, devices);
  assert.deepEqual(result.deferredIds, ['one', 'two']);
});

test('defers only Flows that also reference a missing device outside the batch', async () => {
  const { api, backups, normal, advanced, writes } = fixture();
  normal.actions.push({ uri: 'homey:device:missing-device' });
  advanced.cards.service = { args: { deviceId: 'external-service-id' } };
  const devices = [...replacements];
  const pending = await plan(api, backups, { a: 'x', b: 'y' }, devices);
  assert.deepEqual(pending.deferredIds, ['one']);
  assert.match(pending.deferredReasons.one, /outside this backup.*missing-device/);
  await apply(api, pending);
  assert.deepEqual(writes, ['two']);
  devices.push({ id: 'missing-device' });
  const resumed = await plan(api, backups, { a: 'x', b: 'y' }, devices);
  assert.deepEqual(resumed.deferredIds, []);
  assert.equal(resumed.items[0].next.actions[1].uri, 'homey:device:missing-device');
});
