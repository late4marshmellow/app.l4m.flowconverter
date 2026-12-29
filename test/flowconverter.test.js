'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runFlowConverter } = require('../flowconverter');

test('maps capability tokens in standard mode for normal and advanced flows', async () => {
  const oldId = '2f5d10e8-94a2-4e88-be79-effdd7c3818c';
  const newId = 'a7e60b7e-8f3b-49b9-83d3-121b0e8fbe8b';
  const oldToken = ['homey:device:', oldId, '|button_up'].join('');

  const flows = {
    normal: {
      id: 'normal',
      name: 'Normal flow',
      trigger: { args: { token: oldToken } },
      conditions: [],
      actions: [],
    },
  };
  const advancedFlows = {
    advanced: {
      id: 'advanced',
      name: 'Advanced flow',
      cards: { card: { args: { token: oldToken } } },
    },
  };

  const Homey = {
    devices: {
      getDevices: async () => ({
        [oldId]: { id: oldId, class: 'button', capabilities: ['button_up'] },
        [newId]: { id: newId, class: 'button', capabilities: ['button_1'] },
      }),
    },
    flow: {
      getFlows: async () => flows,
      getAdvancedFlows: async () => advancedFlows,
    },
  };

  const result = await runFlowConverter({
    Homey,
    oldIds: [oldId],
    newIds: [newId],
    repairMode: 'standard',
    capabilityMapping: { button_up: 'button_1' },
    softRun: true,
  });

  assert.equal(result.totalUpdated, 2);
  assert.equal(result.totalVariableTokenReplacements, 2);
  assert.equal(result.updatedFlows[0].variableTokenReplacements, 1);
  assert.equal(result.updatedAdvancedFlows[0].variableTokenReplacements, 1);
});

function createConverterHomey({ oldId, newId, oldCapabilities, newCapabilities, flows, advancedFlows = {}, updates }) {
  return {
    devices: {
      getDevices: async () => ({
        [oldId]: { id: oldId, class: 'button', capabilities: oldCapabilities },
        [newId]: { id: newId, class: 'button', capabilities: newCapabilities },
      }),
    },
    flow: {
      getFlows: async () => flows,
      getAdvancedFlows: async () => advancedFlows,
      updateFlow: async payload => updates.push({ type: 'flow', payload }),
      updateAdvancedFlow: async payload => updates.push({ type: 'advanced', payload }),
    },
  };
}

test('full swap with mapping keeps matching capabilities and moves ordinary device references', async () => {
  const oldId = '2f5d10e8-94a2-4e88-be79-effdd7c3818c';
  const newId = 'a7e60b7e-8f3b-49b9-83d3-121b0e8fbe8b';
  const oldOnOffToken = `homey:device:${oldId}|onoff`;
  const oldMappedToken = `homey:device:${oldId}|button_up`;
  const updates = [];
  const flows = {
    normal: {
      id: 'normal',
      name: 'Normal flow',
      trigger: {
        deviceId: oldId,
        tokens: [oldOnOffToken, oldMappedToken],
      },
      conditions: [],
      actions: [],
    },
  };

  const result = await runFlowConverter({
    Homey: createConverterHomey({
      oldId,
      newId,
      oldCapabilities: ['onoff', 'button_up'],
      newCapabilities: ['onoff', 'button_1'],
      flows,
      updates,
    }),
    oldIds: [oldId],
    newIds: [newId],
    repairMode: 'standard',
    conversionMode: 'full_swap_with_mapping',
    capabilityMapping: { button_up: 'button_1' },
    softRun: false,
  });

  assert.equal(result.totalUpdated, 1);
  assert.equal(result.totalVariableTokenReplacements, 2);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].payload.flow.trigger.deviceId, newId);
  assert.deepEqual(updates[0].payload.flow.trigger.tokens, [
    `homey:device:${newId}|onoff`,
    `homey:device:${newId}|button_1`,
  ]);
});

test('mapped-capabilities-only moves only explicitly mapped capability tokens', async () => {
  const oldId = '2f5d10e8-94a2-4e88-be79-effdd7c3818c';
  const newId = 'a7e60b7e-8f3b-49b9-83d3-121b0e8fbe8b';
  const updates = [];
  const flows = {
    normal: {
      id: 'normal',
      name: 'Mapped only',
      trigger: {
        deviceId: oldId,
        tokens: [
          `homey:device:${oldId}|onoff`,
          `homey:device:${oldId}|button_up`,
        ],
      },
      conditions: [],
      actions: [],
    },
  };

  const result = await runFlowConverter({
    Homey: createConverterHomey({
      oldId,
      newId,
      oldCapabilities: ['onoff', 'button_up'],
      newCapabilities: ['onoff', 'button_1'],
      flows,
      updates,
    }),
    oldIds: [oldId],
    newIds: [newId],
    repairMode: 'standard',
    conversionMode: 'mapped_capabilities_only',
    capabilityMapping: { button_up: 'button_1' },
    softRun: false,
  });

  assert.equal(result.totalUpdated, 1);
  assert.equal(result.totalVariableTokenReplacements, 1);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].payload.flow.trigger.deviceId, oldId);
  assert.deepEqual(updates[0].payload.flow.trigger.tokens, [
    `homey:device:${oldId}|onoff`,
    `homey:device:${newId}|button_1`,
  ]);
});

test('full swap with mapping skips a flow when any old-device capability remains unresolved', async () => {
  const oldId = '2f5d10e8-94a2-4e88-be79-effdd7c3818c';
  const newId = 'a7e60b7e-8f3b-49b9-83d3-121b0e8fbe8b';
  const updates = [];
  const flows = {
    normal: {
      id: 'normal',
      name: 'Needs review',
      trigger: {
        tokens: [
          `homey:device:${oldId}|button_up`,
          `homey:device:${oldId}|unsupported_cap`,
        ],
      },
      conditions: [],
      actions: [],
    },
  };

  const result = await runFlowConverter({
    Homey: createConverterHomey({
      oldId,
      newId,
      oldCapabilities: ['button_up', 'unsupported_cap'],
      newCapabilities: ['button_1'],
      flows,
      updates,
    }),
    oldIds: [oldId],
    newIds: [newId],
    repairMode: 'standard',
    conversionMode: 'full_swap_with_mapping',
    capabilityMapping: { button_up: 'button_1' },
    softRun: false,
  });

  assert.equal(result.totalUpdated, 0);
  assert.equal(result.totalVariableTokenReplacements, 0);
  assert.equal(updates.length, 0);
  assert.deepEqual(result.skippedUnresolvedFlows, [{
    id: 'normal',
    name: 'Needs review',
    type: 'flow',
    capabilities: ['unsupported_cap'],
  }]);
});

function safetyFixture() {
  const oldId = '2f5d10e8-94a2-4e88-be79-effdd7c3818c';
  const newId = 'a7e60b7e-8f3b-49b9-83d3-121b0e8fbe8b';
  const uri = `homey:device:${oldId}`;
  const updates = [];
  const Homey = createConverterHomey({
    oldId,
    newId,
    flows: { normal: { id: 'normal', actions: [{ uri, id: 'on' }] } },
    advancedFlows: { advanced: { id: 'advanced', cards: { lamp: { type: 'action', id: `${uri}:on` } } } },
    updates,
  });
  Homey.flow.getFlowCardTriggers = async () => ({});
  Homey.flow.getFlowCardConditions = async () => [];
  Homey.flow.getFlowCardActions = async () => ({ lamp: { id: 'on', uri } });
  const run = options => runFlowConverter({ Homey, oldIds: [oldId], newIds: [newId], ...options });
  return { Homey, oldId, newId, updates, run };
}

test('unavailable mode keeps healthy actions and repairs missing actions with a verified empty inventory', async () => {
  const { Homey, newId, updates, run } = safetyFixture();
  const repairMode = 'unavailable';
  for (const softRun of [true, false]) {
    assert.equal((await run({ repairMode, softRun })).totalUpdated, 0);
  }
  Homey.flow.getFlowCardActions = async () => ({});
  assert.equal((await run({ repairMode, softRun: true })).totalUpdated, 2);
  Homey.flow.getFlowCardActions = async () => null;
  await assert.rejects(run({ repairMode, softRun: false }), /action card inventory/i);
  Homey.flow.getFlowCardActions = async () => [];
  assert.deepEqual(updates, []);
  assert.equal((await run({ repairMode, softRun: false })).totalUpdated, 2);
  assert.equal(updates[0].payload.flow.actions[0].uri, `homey:device:${newId}`);
  assert.equal(updates[1].payload.advancedflow.cards.lamp.id, `homey:device:${newId}:on`);
});

test('unavailable mode recognizes a healthy split card ID with an owner URI and a fully qualified inventory ID', async () => {
  const { Homey, oldId, updates, run } = safetyFixture();
  const ownerUri = `homey:device:${oldId}`;
  const card = { id: 'on', ownerUri, type: 'action' };
  Homey.flow.getFlowCardActions = async () => [{ id: `${ownerUri}:on` }];
  Homey.flow.getFlows = async () => [{ id: 'normal', actions: [card] }];
  Homey.flow.getAdvancedFlows = async () => [{ id: 'advanced', cards: { lamp: card } }];
  assert.equal((await run({ repairMode: 'unavailable', softRun: false })).totalUpdated, 0);
  assert.deepEqual(updates, []);
});

for (const type of ['Trigger', 'Condition', 'Action']) {
  test(`unavailable mode blocks preview and apply when the ${type} inventory request fails`, async () => {
    const { Homey, updates, run } = safetyFixture();
    const reads = [];
    Homey.flow[`getFlowCard${type}s`] = async options => {
      reads.push(options);
      throw new Error('Private API failure');
    };
    for (const softRun of [true, false]) {
      await assert.rejects(run({ repairMode: 'unavailable', softRun }), new RegExp(`${type} card inventory`, 'i'));
    }
    assert.deepEqual(reads, [{ $cache: false }, { $cache: false }]);
    assert.deepEqual(updates, []);
  });
}

test('unavailable mode blocks incomplete or malformed inventories', async () => {
  const { Homey, updates, run } = safetyFixture();
  for (const invalid of [
    undefined, null, 'invalid', 42, { lamp: null }, [{ id: 'other' }, {}], [{ id: ' ' }], [{ id: 1 }],
    [{ id: 'on', uri: null }], [{ id: 'on', ownerUri: false }], new Map(),
  ]) {
    Homey.flow.getFlowCardActions = async () => invalid;
    for (const softRun of [true, false]) {
      await assert.rejects(run({ repairMode: 'unavailable', softRun }), /action card inventory/i);
    }
  }
  delete Homey.flow.getFlowCardActions;
  await assert.rejects(run({ repairMode: 'unavailable', softRun: false }), /action card inventory/i);
  assert.deepEqual(updates, []);
});

test('all targets must exist before conversion even when a later pair has the missing target', async () => {
  const { oldId, newId, updates, run } = safetyFixture();
  const missing = '0c65d98b-dab2-4d2c-a832-129a6f31e3c9';
  const oldIds = [oldId, 'dba5bca6-4f4c-4f05-8a6f-b42c28400b90'];
  for (const softRun of [true, false]) {
    for (const repairMode of ['standard', 'unavailable', 'broken']) {
      await assert.rejects(run({ softRun, repairMode, newIds: [missing], allowClassMismatch: true }), /target device.*not found/i);
    }
    await assert.rejects(run({ softRun, oldIds, newIds: [newId, missing] }), /target device.*not found/i);
    for (const invalid of [null, '', 'not-a-uuid', [newId]]) {
      await assert.rejects(run({ softRun, oldIds, newIds: [newId, invalid] }), /invalid target device/i);
    }
  }
  assert.deepEqual(updates, []);
});

test('a deleted source can be replaced but the target must still exist on apply', async () => {
  const { Homey, newId, updates, run } = safetyFixture();
  const devices = { [newId]: { id: newId } };
  const reads = [];
  Homey.devices.getDevices = async options => {
    reads.push(options);
    return devices;
  };
  assert.equal((await run({ softRun: true })).totalUpdated, 2);
  delete devices[newId];
  await assert.rejects(run({ softRun: false }), /target device.*not found/i);
  assert.deepEqual(reads, [{ $cache: false }, { $cache: false }]);
  assert.deepEqual(updates, []);
  devices[newId] = { id: newId };
  assert.equal((await run({ softRun: false })).totalUpdated, 2);
  assert.deepEqual(updates.map(write => write.type), ['flow', 'advanced']);
});

test('a device inventory failure blocks conversion before writes', async () => {
  const { Homey, updates, run } = safetyFixture();
  Homey.devices.getDevices = async () => {
    throw new Error('Private API failure');
  };
  for (const softRun of [true, false]) {
    await assert.rejects(run({ softRun }), /device inventory/i);
  }
  assert.deepEqual(updates, []);
});
