'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const api = require('../api');
const { runFlowConverter } = require('../flowconverter');

const html = fs.readFileSync(require.resolve('../settings/index.html'), 'utf8');
const script = html.split('<script>')[1].split('</script>')[0];
const oldId = '2f5d10e8-94a2-4e88-be79-effdd7c3818c';
const newId = 'a7e60b7e-8f3b-49b9-83d3-121b0e8fbe8b';
const oldToken = `homey:device:${oldId}|button_up`;
const newToken = `homey:device:${newId}|button_1`;
const normalUpdate = { id: 'normal', name: 'Regular Flow', replacements: 2, variableTokenReplacements: 1 };
const advancedUpdate = { id: 'advanced', name: 'Advanced Flow', replacements: 3, variableTokenReplacements: 2 };
const errors = {
  normal: 'Write denied\nAuthorization: Bearer private-bearer',
  advanced: 'Request timed out at /flow?api_key=private-key&scope=flow\nx-api-key: private-header {"personal_api_token":"private-json"}',
};
const failures = {
  normal: { id: 'normal', name: 'Regular Flow', type: 'flow', error: 'Write denied Authorization: Bearer [REDACTED]' },
  advanced: {
    id: 'advanced', name: 'Advanced Flow', type: 'advanced',
    error: 'Request timed out at /flow?api_key=[REDACTED]&scope=flow x-api-key: [REDACTED] {"personal_api_token":[REDACTED]}',
  },
};

async function runFromSettings({
  soft = false, reject = [], expireOnRejection = false, rejectWith = id => new Error(errors[id]),
  prepare = () => {}, reply = result => result, configure = () => {},
} = {}) {
  const normal = { id: 'normal', name: 'Regular Flow', trigger: { deviceId: oldId, token: oldToken }, conditions: [], actions: [] };
  const advanced = { id: 'advanced', name: 'Advanced Flow', cards: { start: { deviceId: oldId, tokens: [oldToken, oldToken] } } };
  prepare(normal, advanced);
  const writes = [];
  let sessionExpired = false;
  const write = async (id, payload) => {
    writes.push({ id, payload });
    if (sessionExpired) {
      throw new Error('Personal API session expired');
    }
    if (reject.includes(id)) {
      sessionExpired = expireOnRejection;
      throw rejectWith(id);
    }
  };
  const Homey = {
    devices: {
      getDevices: async () => ({
        old: { id: oldId, class: 'button', capabilities: ['button_up'] },
        new: { id: newId, class: 'button', capabilities: ['button_1'] },
      }),
    },
    flow: {
      getFlows: async () => ({ normal }),
      getAdvancedFlows: async () => {
        if (sessionExpired) {
          throw new Error('Personal API session expired');
        }
        return { advanced };
      },
      updateFlow: async ({ id, flow }) => write(id, flow),
      updateAdvancedFlow: async ({ id, advancedflow }) => write(id, advancedflow),
    },
  };
  const ui = {
    oldDeviceSearch: { value: oldId, classList: { remove() {} } },
    newDeviceSearch: { value: newId, classList: { remove() {} } },
    sameIdWarning: { style: {} },
    allowAmbiguousMerge: { checked: false },
    allowClassMismatch: { checked: false },
    repairMode: { value: 'standard' },
    conversionMode: { value: 'full_swap_with_mapping' },
    enableTargeting: { checked: true },
    runFeedback: {},
    log: { value: '' },
  };
  configure(Homey, ui);
  const run = vm.runInNewContext(`${script}
    loadedCapabilityPair = capabilityPair();
    availableOldCapabilityIds.add('button_up');
    availableNewCapabilities.push('button_1');
    userCapabilityMappings = document.getElementById('conversionMode').value === 'full_swap' ? [] : [{ oldCap: 'button_up', newCap: 'button_1' }];
    run`, {
    document: { getElementById: id => ui[id] },
  });
  let request;
  run({
    api(method, path, body, callback) {
      assert.equal(method, 'POST');
      assert.equal(path, '/run/');
      assert.equal(body.softRun, soft);
      request = runFlowConverter({ ...structuredClone(body), Homey }).then(result => {
        callback(null, reply(result));
        return result;
      }, error => callback(error));
    },
  }, soft);
  assert.ok(request);
  assert.equal(ui.runFeedback.className, 'run-feedback info');
  const result = await request;
  return { result, writes, banner: ui.runFeedback, log: ui.log.value };
}

test('settings show inventory and destination errors on preview and apply without reporting any writes', async () => {
  for (const soft of [true, false]) {
    for (const unavailable of [true, false]) {
      const { writes, banner, log } = await runFromSettings({
        soft,
        configure(Homey, ui) {
          if (unavailable) {
            ui.repairMode.value = 'unavailable';
            ui.conversionMode.value = 'full_swap';
            Homey.flow.getFlowCardTriggers = async () => [];
            Homey.flow.getFlowCardConditions = async () => [];
            Homey.flow.getFlowCardActions = async () => null;
          } else {
            Homey.devices.getDevices = async () => ({});
          }
        },
      });
      assert.deepEqual(writes, []);
      assert.equal(banner.className, 'run-feedback error');
      assert.match(banner.textContent, unavailable ? /action card inventory/i : /target device.*not found/i);
      assert.ok(log.includes(banner.textContent));
      assert.doesNotMatch(log, /Preview complete|Conversion applied/);
    }
  }
});

const scenarios = [
  {
    label: 'both writes succeed', reject: [], tone: 'success',
    summary: 'Conversion applied: 2 flow(s) updated successfully.',
    updated: [normalUpdate, advancedUpdate], tokens: 3,
  },
  {
    label: 'both writes reject', reject: ['normal', 'advanced'], tone: 'error',
    summary: 'Conversion failed: all 2 attempted flow write(s) failed. No updates were confirmed.',
    updated: [], tokens: 0,
  },
  {
    label: 'the regular Flow rejects and the Advanced Flow succeeds', reject: ['normal'], tone: 'warn',
    summary: 'Conversion partially applied: 1 flow(s) updated, 1 flow write(s) failed.',
    updated: [advancedUpdate], tokens: 2,
  },
  {
    label: 'the regular Flow succeeds and the Advanced Flow rejects', reject: ['advanced'], tone: 'warn',
    summary: 'Conversion partially applied: 1 flow(s) updated, 1 flow write(s) failed.',
    updated: [normalUpdate], tokens: 1,
  },
  {
    label: 'Soft run proposes both changes without writing', soft: true, reject: [], tone: 'info',
    summary: 'Preview complete: 2 flow(s) would be updated. No changes were applied.',
    updated: [normalUpdate, advancedUpdate], tokens: 3,
  },
];

for (const { label, soft = false, reject, tone, summary, updated, tokens } of scenarios) {
  test(label, async () => {
    const { result, writes, banner, log } = await runFromSettings({ soft, reject });
    assert.equal(result.totalUpdated, updated.length);
    assert.equal(result.totalVariableTokenReplacements, tokens);
    assert.deepEqual(result.updatedFlows, updated.filter(flow => flow.id === 'normal'));
    assert.deepEqual(result.updatedAdvancedFlows, updated.filter(flow => flow.id === 'advanced'));
    assert.deepEqual(result.failedUpdates, reject.map(id => failures[id]));
    assert.deepEqual(writes.map(write => write.id), soft ? [] : ['normal', 'advanced']);
    if (!soft) {
      assert.deepEqual(writes[0].payload.trigger, { deviceId: newId, token: newToken });
      assert.deepEqual(writes[1].payload.cards.start, { deviceId: newId, tokens: [newToken, newToken] });
    }

    assert.equal(banner.className, `run-feedback ${tone}`);
    assert.equal(banner.textContent, summary);
    assert.ok(log.split('\n').includes(summary));
    assert.ok(log.split('\n').includes(soft
      ? `Total variable tokens that would be converted: ${tokens}`
      : `Total variable tokens converted: ${tokens}`));
    for (const flow of [normalUpdate, advancedUpdate]) {
      const detail = `- ${flow.name} (${flow.id}) variableTokens=${flow.variableTokenReplacements}`;
      assert.equal(log.split('\n').includes(detail), updated.includes(flow));
    }
    for (const id of reject) {
      const { name, type, error } = failures[id];
      assert.ok(log.split('\n').includes(`- [${type}] ${name} (${id}): ${error}`));
    }
    assert.doesNotMatch(log, /private-bearer|private-key|private-header|private-json/);
    if (soft) {
      assert.match(log, /Flows that would be updated:/);
      assert.match(log, /Advanced flows that would be updated:/);
      assert.doesNotMatch(log, /Updated flows:|Updated advanced flows:|Total variable tokens converted:/);
    }
  });
}

test('session expiry on the first write still reports both attempted writes', async () => {
  const { result, writes, banner, log } = await runFromSettings({
    reject: ['normal'],
    expireOnRejection: true,
    rejectWith: () => new Error('Unauthorized'),
  });
  assert.deepEqual(writes.map(write => write.id), ['normal', 'advanced']);
  assert.equal(result.totalUpdated, 0);
  assert.equal(result.totalVariableTokenReplacements, 0);
  assert.deepEqual(result.failedUpdates.map(flow => flow.error), ['Unauthorized', 'Personal API session expired']);
  assert.equal(banner.className, 'run-feedback error');
  assert.match(log, /all 2 attempted flow write\(s\) failed/);
});

test('a rejection without a message is reported and the next Flow can succeed', async () => {
  const { result, writes, banner, log } = await runFromSettings({
    reject: ['normal'],
    rejectWith: () => Object.create(null),
  });
  assert.deepEqual(writes.map(write => write.id), ['normal', 'advanced']);
  assert.equal(result.totalUpdated, 1);
  assert.equal(result.totalVariableTokenReplacements, 2);
  assert.deepEqual(result.failedUpdates, [{ ...failures.normal, error: 'Unknown error' }]);
  assert.equal(banner.className, 'run-feedback warn');
  assert.match(log, /\[flow\] Regular Flow \(normal\): Unknown error/);
});

test('safety skips report their causes and remain distinct from an empty match', async () => {
  const { result, writes, banner, log } = await runFromSettings({
    prepare(normal, advanced) {
      normal.trigger.target = newId;
      advanced.cards.start.tokens.push(`homey:device:${oldId}|unsupported`);
    },
  });
  assert.equal(result.totalUpdated, 0);
  assert.equal(result.totalVariableTokenReplacements, 0);
  assert.deepEqual(result.failedUpdates, []);
  assert.deepEqual(writes, []);
  assert.equal(banner.className, 'run-feedback warn');
  assert.match(banner.textContent, /0 flow\(s\) updated\. 2 flow\(s\) skipped by safety checks/);
  assert.ok(log.includes(banner.textContent));
  assert.match(log, /Skipped flows because both old and new IDs were already present/);
  assert.match(log, /unresolved=unsupported/);
});

test('no matching references leaves the banner informational', async () => {
  const { result, writes, banner, log } = await runFromSettings({
    prepare(normal, advanced) {
      normal.trigger = {};
      advanced.cards = {};
    },
  });
  assert.equal(result.totalUpdated, 0);
  assert.deepEqual(writes, []);
  assert.equal(banner.className, 'run-feedback info');
  assert.equal(banner.textContent, 'No changes applied: no matching references were found.');
  assert.ok(log.includes(banner.textContent));
});

test('a count without a complete write outcome cannot show a green banner', async () => {
  const { banner, log } = await runFromSettings({ reply: () => ({ softRun: false, totalUpdated: 2 }) });
  assert.equal(banner.className, 'run-feedback error');
  assert.match(banner.textContent, /outcome could not be confirmed/);
  assert.ok(log.includes(banner.textContent));
  assert.doesNotMatch(log, /updated successfully/);
});

function converterUI() {
  const ui = {};
  const requests = [];
  const capabilityRequests = [];
  const capabilityResponses = [];
  const element = id => ({
    id, value: '', style: {}, classList: { remove() {} }, children: [],
    appendChild(child) {
      this.children.push(child);
    },
    addEventListener(event, listener) {
      this[event] = listener;
    },
    querySelectorAll() {
      return [];
    },
    set innerHTML(value) {
      this.children = [];
    },
  });
  const getElementById = id => {
    ui[id] ||= element(id);
    return ui[id];
  };
  getElementById('oldDeviceSearch').value = oldId;
  getElementById('newDeviceSearch').value = newId;
  getElementById('repairMode').value = 'standard';
  getElementById('conversionMode').value = 'full_swap_with_mapping';
  getElementById('softRun').checked = true;
  getElementById('allowAmbiguousMerge').checked = false;
  getElementById('allowClassMismatch').checked = false;
  const state = vm.runInNewContext(`${script}
    initApiKey = initBackupSection = () => {};
    loadedCapabilityPair = capabilityPair();
    availableOldCapabilityIds = new Set(['dim', 'button_up']);
    repairableCapabilityIds = new Set(['dim']);
    availableNewCapabilities = ['level', 'dim', 'button_1'];
    onHomeyReady(Homey);
    ({ flowSelectedIds, capabilitySelectedIds, userCapabilityMappings, updateConfigurationHint })`, {
    URLSearchParams,
    document: { getElementById, createElement: element, addEventListener() {} },
    Homey: { api(method, path, body, callback) {
      if (path === '/run/') {
        requests.push(structuredClone(body));
      } else if (path.startsWith('/capability-list/')) {
        capabilityRequests.push(path);
        capabilityResponses.push(callback);
      }
    } },
  });
  return { ui, requests, capabilityRequests, capabilityResponses, ...state };
}

test('Converter explains each mode and requires confirmation only for Apply changes', () => {
  const { ui, requests } = converterUI();
  assert.match(ui.repairHint.textContent, /cards and variables/);
  ui.repairMode.value = 'unavailable';
  ui.repairMode.change();
  assert.match(ui.repairHint.textContent, /unavailable Flow cards/);
  ui.repairMode.value = 'broken';
  ui.repairMode.change();
  assert.match(ui.repairHint.textContent, /no longer provides/);
  ui.repairMode.value = 'standard';
  ui.repairMode.change();
  ui.conversionMode.value = 'full_swap';
  ui.conversionMode.change();
  assert.match(ui.modeHint.textContent, /original capability IDs/);
  assert.equal(ui.runLabel.textContent, 'Preview changes');
  ui.runBtn.click();
  assert.equal(requests[0].softRun, true);
  ui.softRun.checked = false;
  ui.softRun.change();
  assert.equal(ui.runLabel.textContent, 'Apply changes');
  ui.runBtn.click();
  assert.equal(ui.applyConfirmBox.style.display, 'block');
  ui.cancelApplyBtn.click();
  ui.runBtn.click();
  ui.softRun.checked = true;
  ui.softRun.change();
  assert.equal(ui.applyConfirmBox.style.display, 'none');
  assert.equal(ui.runFeedback.textContent, '');
  assert.equal(ui.runLabel.textContent, 'Preview changes');
  assert.equal(requests.length, 1);
  ui.softRun.checked = false;
  ui.softRun.change();
  ui.runBtn.click();
  assert.equal(requests.length, 1);
  ui.confirmApplyBtn.click();
  assert.equal(requests[1].softRun, false);
});

test('Converter shows only applicable controls and submits only their settings across mode changes', () => {
  const {
    ui, requests, flowSelectedIds, capabilitySelectedIds, userCapabilityMappings,
  } = converterUI();
  assert.equal(ui.targetingPanel.hidden, true);
  assert.equal(ui.conversionModeField.hidden, false);
  assert.equal(ui.classMismatchOption.hidden, false);
  ui.enableTargeting.checked = true;
  ui.enableTargeting.change();
  ui.allowClassMismatch.checked = true;
  ui.allowAmbiguousMerge.checked = true;
  flowSelectedIds.add('normal');
  capabilitySelectedIds.add('dim');
  userCapabilityMappings.push({ oldCap: 'button_up', newCap: 'button_1' });
  for (const mode of ['full_swap_with_mapping', 'full_swap', 'mapped_capabilities_only']) {
    ui.conversionMode.value = mode;
    ui.conversionMode.change();
    for (const repair of ['standard', 'unavailable', 'broken', 'standard']) {
      const standard = repair === 'standard';
      const broken = repair === 'broken';
      const mapping = standard && mode !== 'full_swap';
      ui.repairMode.value = repair;
      ui.repairMode.change();
      assert.equal(ui.targetingPanel.hidden, false);
      assert.equal(ui.advancedOption.hidden, standard && mode === 'mapped_capabilities_only');
      assert.equal(ui.conversionModeField.hidden, !standard);
      assert.equal(ui.classMismatchOption.hidden, broken);
      assert.equal(ui.capabilityMappingPanel.hidden, !mapping);
      assert.equal(ui.capabilityTargetingPanel.hidden, !broken);
      assert.equal(ui.runBtn.disabled, false);
      ui.runBtn.click();
      assert.deepEqual(requests.pop(), {
        oldIds: [oldId], newIds: [newId], flowIds: ['normal'], softRun: true,
        repairMode: repair, conversionMode: standard ? mode : 'full_swap',
        allowAmbiguousMerge: true, allowClassMismatch: !broken,
        capabilityMapping: mapping ? { button_up: 'button_1' } : {},
        capabilityFilters: broken ? ['dim'] : [],
      });
    }
  }
});

test('Converter keeps a selected Flow scope when advanced settings are turned off and back on', () => {
  const { ui, requests, flowSelectedIds } = converterUI();
  ui.enableTargeting.checked = true;
  ui.enableTargeting.change();
  flowSelectedIds.add('normal');
  ui.enableTargeting.checked = false;
  ui.enableTargeting.change();
  assert.equal(ui.targetingPanel.hidden, true);
  assert.match(ui.configurationHint.textContent, /back on/);
  ui.runBtn.click();
  assert.equal(requests.length, 0);
  ui.enableTargeting.checked = true;
  ui.enableTargeting.change();
  ui.runBtn.click();
  assert.deepEqual(requests[0].flowIds, ['normal']);
});

test('Converter validates required and incomplete mappings only while they apply', () => {
  const { ui, requests, userCapabilityMappings, updateConfigurationHint } = converterUI();
  ui.conversionMode.value = 'mapped_capabilities_only';
  ui.conversionMode.change();
  assert.match(ui.configurationHint.textContent, /at least one complete mapping/);
  assert.equal(ui.advancedOption.hidden, true);
  assert.equal(ui.targetingPanel.hidden, false);
  assert.equal(ui.capabilityMappingPanel.open, true);
  userCapabilityMappings.push({ oldCap: 'dim', newCap: ' ' });
  assert.match(updateConfigurationHint(), /both capabilities/);
  ui.runBtn.click();
  assert.equal(requests.length, 0);
  ui.conversionMode.value = 'full_swap';
  ui.conversionMode.change();
  assert.equal(ui.advancedOption.hidden, false);
  assert.equal(ui.targetingPanel.hidden, true);
  assert.equal(ui.runBtn.disabled, false);
  ui.runBtn.click();
  assert.deepEqual(requests[0].capabilityMapping, {});
  ui.conversionMode.value = 'mapped_capabilities_only';
  ui.conversionMode.change();
  assert.match(ui.configurationHint.textContent, /both capabilities/);
  userCapabilityMappings[0].newCap = 'level';
  updateConfigurationHint();
  ui.runBtn.click();
  assert.deepEqual(requests[1].capabilityMapping, { dim: 'level' });
});

test('Converter loads capabilities only for the active tool and isolates the broken variable search', () => {
  const { ui, capabilityRequests } = converterUI();
  ui.conversionMode.value = 'full_swap';
  ui.conversionMode.change();
  ui.enableTargeting.checked = true;
  ui.enableTargeting.change();
  ui.repairMode.value = 'unavailable';
  ui.repairMode.change();
  ui.refreshBtn.click();
  assert.deepEqual(capabilityRequests, []);
  ui.capabilitySearch.value = 'dim';
  ui.repairMode.value = 'broken';
  ui.repairMode.change();
  assert.doesNotMatch(capabilityRequests.pop(), /&q=/);
  ui.repairMode.value = 'standard';
  ui.repairMode.change();
  assert.deepEqual(capabilityRequests, []);
  ui.conversionMode.value = 'full_swap_with_mapping';
  ui.conversionMode.change();
  assert.doesNotMatch(capabilityRequests.pop(), /&q=/);
  ui.refreshBtn.click();
  assert.doesNotMatch(capabilityRequests.pop(), /&q=/);
});

test('Broken variables only lists repairable tokens before applying the result limit and keeps the full mapping inventory', async () => {
  const oldCapabilities = Array.from({ length: 205 }, (_, i) => `active_${i}`);
  const devices = [
    { id: oldId, capabilities: oldCapabilities },
    { id: newId, capabilities: ['active_0', 'dim', 'temperature'] },
  ];
  const token = id => `homey:device:${oldId}|${id}`;
  const client = {
    devices: { getDevices: async () => devices },
    flow: {
      getFlows: async () => [{ tokens: [token('active_0'), token('dim'), token('unsupported')] }],
      getAdvancedFlows: async () => [{ cards: { start: { value: token('temperature') } } }],
    },
  };
  api.setApp({ _withDecryptedToken: async () => client });
  const query = { oldId, newId };
  const results = await api.getCapabilityList({ query });
  assert.equal(results.capabilities.length, 200);
  assert.deepEqual(results.repairableCapabilities, ['dim', 'temperature']);
  assert.ok(results.oldCapabilities.includes('unsupported'));
  const search = await api.getCapabilityList({ query: { ...query, q: 'temp' } });
  assert.deepEqual(search.capabilities.map(item => item.id), ['temperature']);
  assert.deepEqual(search.repairableCapabilities, results.repairableCapabilities);
});

test('Capability search preserves selections but a previously broken variable on another device cannot silently restrict repairs', () => {
  const { ui, requests, capabilityResponses, capabilitySelectedIds } = converterUI();
  ui.repairMode.value = 'broken';
  ui.repairMode.change();
  ui.enableTargeting.checked = true;
  ui.enableTargeting.change();
  const ids = ['dim', 'temperature'];
  const inventory = { oldCapabilities: ids, newDeviceCapabilities: ids, repairableCapabilities: ids };
  capabilityResponses.pop()(null, inventory);
  capabilitySelectedIds.add('dim');
  ui.capabilitySearch.value = 'TEMP';
  ui.capabilitySearch.input();
  assert.deepEqual(ui.capabilitySelect.children.map(row => row.children[0].value), ['temperature']);
  ui.runBtn.click();
  assert.deepEqual(requests[0].capabilityFilters, ['dim']);
  ui.oldDeviceSearch.value = '46c0fbe6-3697-4a87-9d8c-9cb6b820e1f4';
  ui.refreshBtn.click();
  capabilityResponses.pop()(null, { ...inventory, repairableCapabilities: ['temperature'] });
  assert.match(ui.configurationHint.textContent, /Clear all selected/);
  ui.runBtn.click();
  assert.equal(requests.length, 1);
  ui.capabilityClearBtn.click();
  assert.equal(ui.runBtn.disabled, false);
});

test('Converter cancels pending Apply when switching to a different scope', () => {
  const { ui, requests, capabilitySelectedIds } = converterUI();
  ui.enableTargeting.checked = true;
  ui.enableTargeting.change();
  ui.allowClassMismatch.checked = true;
  ui.softRun.checked = false;
  ui.softRun.change();
  ui.runBtn.click();
  assert.equal(ui.applyConfirmBox.style.display, 'block');
  ui.repairMode.value = 'broken';
  ui.repairMode.change();
  assert.equal(ui.applyConfirmBox.style.display, 'none');
  ui.confirmApplyBtn.click();
  assert.equal(requests.length, 0);
  capabilitySelectedIds.add('dim');
  ui.runBtn.click();
  ui.confirmApplyBtn.click();
  assert.equal(requests[0].softRun, false);
  assert.deepEqual(requests[0].capabilityFilters, ['dim']);
  assert.equal(requests[0].allowClassMismatch, false);
  assert.equal(requests[0].conversionMode, 'full_swap');
});

test('Converter keeps unsupported selections blocked when devices change', () => {
  const { ui, requests, userCapabilityMappings, updateConfigurationHint } = converterUI();
  ui.enableTargeting.checked = true;
  userCapabilityMappings.push({ oldCap: 'dim', newCap: 'missing' });
  assert.match(updateConfigurationHint(), /missing from the selected devices/);
  ui.newDeviceSearch.value = oldId;
  assert.match(updateConfigurationHint(), /Wait for capabilities/);
  ui.runBtn.click();
  assert.equal(userCapabilityMappings[0].newCap, 'missing');
  assert.equal(requests.length, 0);
});
