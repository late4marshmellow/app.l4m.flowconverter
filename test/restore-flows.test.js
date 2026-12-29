'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { plan, repair, captured } = require('../restore-flows');

const source = '1fdb52f1-5449-4fa5-9516-95672ef149ee';
const target = 'ef00751c-ef73-4ea6-bfaa-a5957fefa873';
const snapshot = { device: { id: source }, flows: [{ id: 'one' }], advancedFlows: [{ id: 'two' }] };

function fixture() {
  const uri = `homey:device:${source}`;
  const normal = { id: 'one', trigger: { uri }, actions: [{ args: { text: source } }], conditions: [] };
  const advanced = { id: 'two', cards: { start: { id: `${uri}:on`, args: { text: `[[${uri}|image]]` }, output: ['next'] } } };
  const flow = {
    getFlowCardTriggers: async () => [{ id: `homey:device:${target}:on` }],
    getFlows: async () => [normal, { ...normal, id: 'other' }],
    getAdvancedFlows: async () => [advanced],
    getFlow: async () => normal,
    getAdvancedFlow: async () => advanced,
    updateFlow: async arg => Object.assign(normal, arg.flow),
    updateAdvancedFlow: async arg => Object.assign(advanced, arg.advancedflow),
  };
  const replacement = { id: target, capabilities: ['image'] };
  const devices = { getDevices: async () => [replacement] };
  return { api: { flow, devices }, normal, advanced };
}

test('repair updates only captured Flow references and preserves Advanced graph links', async () => {
  const { api, normal, advanced } = fixture();
  const items = await plan(api, snapshot, 'recreate', true);
  assert.equal(items.length, 2);
  assert.equal((await repair(api, items, source, target)).updated, 2);
  assert.equal(normal.trigger.uri, `homey:device:${target}`);
  assert.equal(normal.actions[0].args.text, source);
  assert.deepEqual(advanced.cards.start.output, ['next']);
  assert.equal(advanced.cards.start.args.text, `[[homey:device:${target}|image]]`);
});

test('captures deviceId-only arguments and leaves literal device descriptions alone', () => {
  assert.equal(captured({ actions: [{ args: { deviceId: source } }] }, source, false), true);
  assert.equal(captured({ actions: [{ args: { text: `Device homey:device:${source}` } }] }, source, false), false);
});

test('repair checks for changed flows, unsuccessful writes and active source devices', async () => {
  const { api, normal } = fixture();
  const items = await plan(api, snapshot, target, true);
  normal.actions.push({ id: 'changed' });
  api.flow.updateAdvancedFlow = async () => {};
  assert.equal((await repair(api, items, source, target)).failed, 2);
  assert.equal(normal.actions.length, 2);
  api.devices.getDevices = async () => [{ id: source }];
  await assert.rejects(plan(api, snapshot, target, true), /missing source/);
  assert.deepEqual(await plan(api, snapshot, source, true), []);
});

test('overlapping Lab repairs cannot both write the same Flow from one preview', async () => {
  const { api, normal } = fixture();
  const [item] = await plan(api, snapshot, target, true);
  const other = '4fb15e16-c08a-45ab-b63c-998a307473ce';
  api.devices.getDevices = async () => [{ id: target }, { id: other }];
  let notifyStarted;
  const started = new Promise(resolve => {
    notifyStarted = resolve;
  });
  let finishWrite;
  const finishing = new Promise(resolve => {
    finishWrite = resolve;
  });
  let writes = 0;
  api.flow.updateFlow = async ({ flow }) => {
    writes++;
    notifyStarted();
    await finishing;
    Object.assign(normal, flow);
  };
  const first = repair(api, [item], source, target);
  await started;
  try {
    const second = await repair(api, [item], source, other);
    assert.equal(second.updated, 0);
    assert.deepEqual(second.failedIds, [normal.id]);
    assert.match(second.failedReasons[normal.id], /Another restore/);
    assert.equal(writes, 1);
  } finally {
    finishWrite();
  }
  assert.equal((await first).updated, 1);
  assert.equal((await repair(api, [item], source, other)).updated, 0);
  assert.equal(normal.trigger.uri, `homey:device:${target}`);
  assert.equal(writes, 1);
});

test('verifies a committed Flow when the write response is lost without retrying the write', async () => {
  const { api, normal } = fixture();
  const items = await plan(api, snapshot, target, true);
  const submissions = [];
  api.flow.updateFlow = async ({ id, flow }) => {
    submissions.push(id);
    Object.assign(normal, flow);
    throw new Error('Fixture lost the response from Homey');
  };
  api.flow.updateAdvancedFlow = async ({ id }) => {
    submissions.push(id);
    throw new Error('Fixture dropped the request before committing');
  };
  const result = await repair(api, items, source, target);
  assert.equal(result.updated, 1);
  assert.deepEqual(result.failedIds, ['two']);
  assert.match(result.failedReasons.two, /did not confirm/);
  assert.deepEqual(submissions, ['one', 'two']);
  assert.equal(normal.trigger.uri, `homey:device:${target}`);
  assert.deepEqual((await plan(api, snapshot, target, true)).map(item => item.id), ['two']);
});
