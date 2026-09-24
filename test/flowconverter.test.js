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
