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
