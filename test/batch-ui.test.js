'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../settings/index.html'), 'utf8');

function element() {
  const attributes = new Map();
  const classes = new Set();
  return {
    options: [],
    children: [],
    value: '',
    textContent: '',
    disabled: false,
    hidden: false,
    classList: {
      toggle(name, enabled) {
        if (enabled) {
          classes.add(name);
        } else {
          classes.delete(name);
        }
        return enabled;
      },
      contains: name => classes.has(name),
    },
    get parentElement() {
      return this.parentNode;
    },
    get selectedIndex() {
      return this.options.findIndex(option => option.value === this.value);
    },
    get selectedOptions() {
      return this.options.slice(this.selectedIndex, this.selectedIndex + 1);
    },
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    getAttribute(name) {
      return attributes.get(name);
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    focus() {
      this.focused = true;
    },
    click() {
      this.pendingClick = this.onclick();
    },
    dispatchEvent(event) {
      this[`on${event.type}`]?.(event);
    },
    select() {},
    add(option) {
      this.options.push(option);
    },
    remove(index) {
      this.options.splice(index, 1);
    },
    append(...children) {
      for (const child of children) {
        if (typeof child === 'object') {
          if (child.parentNode) {
            const siblings = child.parentNode.children;
            siblings.splice(siblings.indexOf(child), 1);
          }
          child.parentNode = this;
        }
      }
      this.children.push(...children);
    },
    appendChild(child) {
      this.append(child);
      return child;
    },
    replaceChildren(...children) {
      this.options = children;
      this.children = [];
    },
  };
}

function markupAncestors(id) {
  const stack = [];
  for (const [, close, tag, attrs] of html.split('<script>')[0].matchAll(/<(\/?)(div|fieldset|section|details|button)\b([^>]*)>/g)) {
    if (close) {
      stack.pop();
    } else {
      const currentId = attrs.match(/\bid="([^"]+)"/)?.[1];
      if (currentId === id) {
        return stack;
      }
      stack.push({ tag, id: currentId });
    }
  }
  throw new Error(`Element ${id} is missing from the markup.`);
}

function renderedText(node) {
  if (typeof node === 'string') {
    return node;
  }
  return [node.textContent, ...[...node.children, ...node.options].map(renderedText)].join(' ');
}

async function setup({ configureRows, onApply, onRadioStatus, radioGuide, inspectResponse, openRestore = true, clipboard, execCommand } = {}) {
  const ui = Object.fromEntries([...html.matchAll(/ id="([^"]+)"/g)].map(match => [match[1], element()]));
  element().append(ui.singleDeviceSearch, ui.singleDeviceOptions);
  const timers = new Map();
  let timerId = 0;
  const init = vm.runInNewContext(`${html.split('<script>')[1].split('</script>')[0]}\ninitBackupSection`, {
    document: { createElement: element, getElementById: id => ui[id], addEventListener() {}, execCommand },
    Event,
    navigator: { clipboard },
    Blob,
    ClipboardItem: class {
      constructor(data) {
        this.data = data;
      }
    },
    Option: class {
      constructor(label, value) {
        this.textContent = label;
        this.value = value;
      }
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setTimeout(callback) {
      timers.set(++timerId, callback);
      return timerId;
    },
  });
  const devices = [
    { id: 'one', appId: 'lighting', appName: 'Lighting App', technologies: ['Zigbee'] },
    { id: 'two', appId: 'lighting', appName: 'Lighting App', technologies: ['Z-Wave'] },
    { id: 'three', appId: 'plugs', appName: 'Plug App', technologies: ['LAN', 'Cloud'] },
    { id: 'four', appId: 'plugs', appName: 'Plug App', technologies: ['Zigbee'] },
  ].map(device => ({ ...device, name: device.id, driverId: 'original' }));
  const rows = devices.map((device, index) => ({
    ...device,
    status: index < 2 ? 'ready' : 'manual',
    zigbee: index === 3,
    targetId: index < 2 ? device.id : undefined,
  }));
  configureRows?.(rows);
  const state = { sessionId: 'session', rows };
  const createdAt = '2026-01-01';
  const snapshot = {
    device: { ...devices[0], name: 'Desk light', savedSettingKeys: ['brightness', 'delay'] },
    version: 2,
    createdAt,
    flows: [],
    advancedFlows: null,
    warnings: ['Advanced Flows could not be read.'],
  };
  const responses = {
    '/backup-devices/': devices,
    '/backup-device/?id=one': snapshot,
    '/export-snapshot/': { code: 'single transfer code' },
    '/snapshots/': [{ id: 'single-backup', name: snapshot.device.name, createdAt, backupName: 'Desk setup' }],
    '/batch-list/': [{ id: 'session', count: 4, createdAt, backupName: 'Whole floor' }, { id: 'other', count: 4, createdAt }],
    '/batch-capture/': { batch: 'private', summary: { devices } },
    '/batch-export/': { code: 'mock transfer code' },
    '/batch-open/': state,
    '/batch-state/?sessionId=session': state,
    '/batch-preview/': { confirmed: 'token', changes: { name: 'updated' } },
    '/batch-apply/': state,
    '/batch-flow-preview/': { confirmed: 'flow', ready: 1, deferredIds: ['later'] },
    '/batch-repair/': state,
    '/batch-pair-inspect/': inspectResponse || { status: 'credentials', canCreate: true, fingerprint: 'proof' },
    '/batch-zigbee-start/': { status: 'waiting', sessionId: 'radio', message: 'Waiting for Homey', guide: radioGuide },
    '/zigbee-cancel/': { status: 'cancelled', message: 'Pairing cancelled' },
  };
  const calls = [];
  init({
    api(method, path, body, callback) {
      calls.push({ path, body: structuredClone(body) });
      if (path === '/snapshots/' && method === 'POST') {
        const id = 'new-snapshot';
        responses['/snapshots/'].push({ id, name: body.snapshot.device.name, createdAt, backupName: body.name });
        callback(null, { id, backupName: body.name });
        return;
      }
      if (path === '/batch-save/') {
        const id = 'new-backup';
        responses['/batch-list/'].push({ id, count: devices.length, createdAt, backupName: body.name });
        callback(null, { id, backupName: body.name });
        return;
      }
      if (path.startsWith('/snapshot/?id=')) {
        const id = path.split('=')[1];
        const file = responses['/snapshots/'].find(item => item.id === id);
        callback(null, { ...snapshot, backupName: file?.backupName });
        return;
      }
      if (path.startsWith('/batch-load/?id=')) {
        const id = path.split('=')[1];
        const file = responses['/batch-list/'].find(item => item.id === id);
        callback(null, { id, batch: `backup-${id}`, summary: { devices }, backupName: file?.backupName });
        return;
      }
      if (path === '/batch-open/' && body.id) {
        callback(null, { ...state, sessionId: body.id });
        return;
      }
      if (path === '/batch-delete/') {
        responses['/batch-list/'] = responses['/batch-list/'].filter(file => file.id !== body.id);
        callback(null, { removed: true });
        return;
      }
      if (path === '/remove-snapshot/') {
        responses['/snapshots/'] = responses['/snapshots/'].filter(file => file.id !== body.id);
        callback(null, { removed: true });
        return;
      }
      if (path === '/restore-import/') {
        const result = body.code === 'single code'
          ? { kind: 'single', snapshot }
          : { kind: 'multiple', batch: 'imported backup', summary: { devices: devices.slice(0, 1) } };
        callback(null, result);
        return;
      }
      if (path === '/batch-apply/' && onApply) {
        onApply(body, callback, state);
        return;
      }
      if (path === '/zigbee-status/' && onRadioStatus) {
        onRadioStatus(body, callback, state, devices);
        return;
      }
      const response = responses[path];
      callback(null, path === '/batch-preview/' ? { ...response, targetId: body.targetId } : response);
    },
  });
  await ui.backupTab.onclick();
  await ui.batchMode.onclick();
  ui.batchSelect.onclick();
  ui.batchDependencies.checked = true;
  await ui.batchCapture.onclick();
  assert.equal(calls.at(-1).body.ids.length, 4);
  assert.equal(calls.at(-1).body.includeDependencies, true);
  if (openRestore) {
    await ui.restoreTab.onclick();
    ui.restoreSaved.value = 'multiple:session';
    ui.restoreSaved.onchange();
    await ui.loadBackup.onclick();
    assert.equal(ui.batchSession.hidden, false);
  }
  function runPoll() {
    const next = timers.entries().next().value;
    assert.ok(next, 'a pairing status poll was scheduled');
    const [id, callback] = next;
    timers.delete(id);
    return callback();
  }
  return { ui, calls, devices, state, runPoll };
}

test('Only confirmed ready devices are restored and Flow repair has its own confirmation', async () => {
  const { ui, calls } = await setup();
  ui.batchReady.onclick();
  await ui.batchState.onclick();
  await ui.batchPreview.onclick();
  assert.equal(ui.batchOperation.parentNode, ui.batchDeviceReview);
  assert.equal(calls.filter(call => call.path === '/batch-preview/').length, 2);
  assert.equal(calls.some(call => call.path === '/batch-apply/'), false);
  await ui.batchConfirm.onclick();
  assert.deepEqual(calls.filter(call => call.path === '/batch-apply/').map(call => call.body.sourceId), ['one', 'two']);
  await ui.batchRepair.onclick();
  assert.equal(ui.batchOperation.parentNode, ui.batchFlowReview);
  assert.equal(calls.at(-1).path, '/batch-flow-preview/');
  assert.match(ui.batchChanges.textContent, /later/);
  await ui.batchConfirm.onclick();
  assert.equal(calls.at(-1).body.confirmed, 'flow');
});

test('stopping a batch preserves the in-flight checkpoint and resumes only remaining devices', async () => {
  let finish;
  const { ui, calls } = await setup({
    onApply(body, callback, state) {
      finish = () => {
        state.rows.find(row => row.id === body.sourceId).status = 'restored';
        callback(null, state);
      };
    },
  });
  ui.batchReady.onclick();
  await ui.batchPreview.onclick();
  const pending = ui.batchConfirm.onclick();
  assert.equal(ui.batchStopControls.hidden, false);
  ui.batchStop.onclick();
  finish();
  await pending;
  assert.match(ui.batchStatus.textContent, /Stopped after 1 of 2/);
  assert.equal(ui.batchStopControls.hidden, true);
  await ui.batchState.onclick();
  ui.batchReady.onclick();
  await ui.batchPreview.onclick();
  const resumed = ui.batchConfirm.onclick();
  finish();
  await resumed;
  assert.deepEqual(calls.filter(call => call.path === '/batch-apply/').map(call => call.body.sourceId), ['one', 'two']);
});

test('Pairing credentials are restricted to the confirmed apply and cleared', async () => {
  const reason = 'Sign in before the original driver can discover devices.';
  const { ui, calls } = await setup({
    inspectResponse: {
      status: 'credentials', canCreate: true, fingerprint: 'proof',
      inspection: { reason, identityFields: ['serialNumber'], steps: [{ id: 'sign_in', template: 'login_credentials' }] },
    },
  });
  ui.batchSource.value = 'three';
  ui.batchSource.onchange();
  await ui.batchPairDevice.onclick();
  assert.equal(ui.batchPairInspection.hidden, false);
  assert.match(renderedText(ui.batchInspectionReason), /Sign in before the original driver can discover devices/);
  assert.equal(ui.batchCredentials.hidden, false);
  assert.equal(calls.at(-1).body.credentials, undefined);
  assert.equal(calls.some(call => call.path === '/batch-apply/'), false);
  ui.batchUsername.value = 'user';
  ui.batchCredential.value = 'password';
  await ui.batchConfirm.onclick();
  assert.equal(calls.at(-1).body.credentials.username, 'user');
  assert.equal(calls.at(-1).body.fingerprint, 'proof');
  assert.equal(ui.batchUsername.value, '');
  assert.equal(ui.batchCredential.value, '');
});

test('Pair device prepares the original driver preview without applying changes', async () => {
  const inspection = {
    reason: 'Found one device that matches the backup.',
    identityFields: ['serialNumber', 'deviceId'],
    steps: [{ id: 'find_devices', template: 'list_devices' }, { id: 'add_device', template: 'add_devices' }],
    discovery: { count: 5, matches: 1 },
  };
  const { ui, calls } = await setup({ inspectResponse: { status: 'ready', canCreate: true, fingerprint: 'proof', inspection } });
  ui.batchSource.value = 'three';
  ui.batchSource.onchange();
  assert.equal(ui.batchPairDevice.hidden, false);
  assert.equal(ui.batchPairInspection.hidden, true);
  assert.equal(ui.batchInspect.hidden, true);
  assert.equal(ui.batchRadio.hidden, true);
  await ui.batchPairDevice.onclick();
  assert.deepEqual(calls.slice(-2), [
    { path: '/batch-pair-inspect/', body: { sessionId: 'session', sourceId: 'three' } },
    { path: '/batch-preview/', body: { sessionId: 'session', sourceId: 'three', targetId: 'pair', fingerprint: 'proof' } },
  ]);
  assert.equal(ui.batchOperation.parentNode, ui.batchPairReview);
  assert.equal(ui.batchPairInspection.hidden, false);
  assert.match(renderedText(ui.batchInspectionReason), /Found one device that matches the backup/);
  assert.match(renderedText(ui.batchInspectionIdentity), /serialNumber/);
  assert.match(renderedText(ui.batchInspectionIdentity), /deviceId/);
  assert.match(renderedText(ui.batchInspectionSteps), /list_devices[\s\S]*add_devices/);
  assert.match(renderedText(ui.batchInspectionDiscovery), /\b5\b/);
  assert.match(renderedText(ui.batchInspectionDiscovery), /\b1\b/);
  assert.equal(ui.batchReview.hidden, false);
  assert.equal(ui.batchCredentials.hidden, true);
  assert.equal(calls.some(call => call.path === '/batch-apply/'), false);
  await ui.batchConfirm.onclick();
  assert.deepEqual(calls.at(-1), {
    path: '/batch-apply/',
    body: { sessionId: 'session', sourceId: 'three', targetId: 'pair', fingerprint: 'proof', confirmed: 'token' },
  });
});

test('Pair device opens the Homey handoff for drivers that require their own setup', async () => {
  const { ui, calls } = await setup({
    inspectResponse: {
      status: 'native', canCreate: false, driverId: 'homey:app:test.example:bulb', message: 'Use the original app.',
      inspection: {
        reason: 'The original driver uses custom setup.',
        identityFields: ['serialNumber'],
        steps: [{ id: 'vendor_setup' }],
      },
    },
  });
  ui.batchSource.value = 'three';
  ui.batchSource.onchange();
  await ui.batchPairDevice.onclick();
  assert.deepEqual(calls.at(-1), { path: '/batch-pair-inspect/', body: { sessionId: 'session', sourceId: 'three' } });
  assert.equal(ui.batchPairInspection.hidden, false);
  assert.match(renderedText(ui.batchInspectionReason), /The original driver uses custom setup/);
  assert.match(renderedText(ui.batchInspectionSteps), /vendor_setup/);
  assert.equal(ui.batchPairHandoff.hidden, false);
  assert.equal(ui.batchExisting.open, true);
  assert.equal(ui.batchReview.hidden, true);
  assert.equal(calls.some(call => ['/batch-preview/', '/batch-apply/'].includes(call.path)), false);
  await ui.batchRefreshPair.onclick();
  assert.equal(ui.batchPairHandoff.hidden, false);
  assert.equal(ui.batchExisting.open, true);
  ui.batchSource.value = 'four';
  ui.batchSource.onchange();
  assert.equal(ui.batchPairHandoff.hidden, true);
  assert.equal(ui.batchPairInspection.hidden, true);
});

test('Pair device leaves an active or unconfirmed session as status only', async () => {
  for (const status of ['busy', 'unconfirmed']) {
    const message = 'Check the existing Homey pairing session.';
    const { ui, calls } = await setup({ inspectResponse: { status, message } });
    ui.batchSource.value = 'three';
    ui.batchSource.onchange();
    await ui.batchPairDevice.onclick();
    assert.equal(calls.at(-1).path, '/batch-pair-inspect/');
    assert.equal(ui.batchPairStatus.textContent.includes(message), true);
    assert.equal(ui.batchPairInspection.hidden, true);
    assert.equal(ui.batchPairHandoff.hidden, true);
    assert.equal(ui.batchExisting.open, false);
    assert.equal(ui.batchReview.hidden, true);
  }
});

test('Z-Wave retains original-driver inspection without the generic pairing action', async () => {
  const { ui, calls } = await setup({
    configureRows(rows) {
      Object.assign(rows[1], { status: 'manual', targetId: undefined, zwaveGuide: { steps: ['Include through the original app.'] } });
    },
    inspectResponse: { status: 'native', canCreate: false, message: 'Continue inclusion in Homey.' },
  });
  ui.batchSource.value = 'two';
  ui.batchSource.onchange();
  assert.equal(ui.batchInspect.hidden, false);
  assert.equal(ui.batchPairDevice.hidden, true);
  assert.equal(ui.batchRadio.hidden, true);
  await ui.batchInspect.onclick();
  assert.deepEqual(calls.at(-1), { path: '/batch-pair-inspect/', body: { sessionId: 'session', sourceId: 'two' } });
  assert.match(ui.batchPairStatus.textContent, /Include through the original app/);
  assert.equal(ui.batchPairInspection.hidden, true);
  assert.equal(ui.batchPairHandoff.hidden, true);
  assert.equal(ui.batchReview.hidden, true);
});

test('Batch Zigbee pairing uses the selected source and cancels only the radio session', async () => {
  const radioGuide = { instruction: 'Hold the pairing button.', image: '/app/test.driver/assets/guide.svg' };
  const { ui, calls } = await setup({ radioGuide });
  ui.batchSource.value = 'four';
  ui.batchSource.onchange();
  assert.equal(ui.batchInspect.hidden, true);
  assert.equal(ui.batchPairDevice.hidden, true);
  await ui.batchZigbee.onclick();
  assert.equal(calls.at(-1).body.sourceId, 'four');
  assert.equal(ui.batchPairActions.disabled, true);
  assert.equal(ui.batchRadioControls.hidden, false);
  assert.equal(ui.batchPairInspection.hidden, true);
  assert.equal(ui.batchRadioWaiting.hidden, false);
  assert.equal(ui.batchRadioCancel.disabled, false);
  assert.match(ui.batchRadioTitle.textContent, /four/);
  assert.match(ui.batchRadioStatus.textContent, /Waiting for Homey/);
  assert.equal(ui.batchPairingGuide.hidden, false);
  assert.equal(ui.batchPairingInstruction.textContent, radioGuide.instruction);
  assert.equal(ui.batchPairingImage.getAttribute('src'), radioGuide.image);
  await ui.batchRadioCancel.onclick();
  assert.equal(calls.at(-1).body.sessionId, 'radio');
  assert.equal(ui.batchPairActions.disabled, false);
  assert.equal(ui.batchRadioWaiting.hidden, true);
  assert.equal(ui.batchPairingGuide.hidden, true);
  assert.match(ui.batchRadioStatus.textContent, /cancelled/i);
});

test('the inline cancel control is reachable while other restore controls are disabled', () => {
  const ancestors = markupAncestors('batchRadioCancel');
  assert.ok(ancestors.some(node => node.id === 'batchRadioControls'));
  assert.ok(ancestors.some(node => node.id === 'batchSession'));
  assert.equal(ancestors.some(node => node.tag === 'fieldset'), false);
  assert.ok(markupAncestors('batchZigbee').some(node => node.id === 'batchPairActions' && node.tag === 'fieldset'));
});

test('cancelling during a status poll closes the same session without leaving a waiting status', async () => {
  let finishPoll;
  const { ui, calls, runPoll } = await setup({
    onRadioStatus(body, callback) {
      assert.equal(body.sessionId, 'radio');
      finishPoll = () => callback(null, { status: 'waiting', message: 'Waiting for Homey' });
    },
  });
  await ui.batchZigbee.onclick();
  assert.equal(ui.batchPairingGuide.hidden, true);
  const pending = runPoll();
  assert.equal(ui.batchRadioCancel.disabled, false);
  const cancelling = ui.batchRadioCancel.onclick();
  assert.equal(calls.some(call => call.path === '/zigbee-cancel/'), false);
  finishPoll();
  await Promise.all([pending, cancelling]);
  assert.deepEqual(calls.at(-1), { path: '/zigbee-cancel/', body: { sessionId: 'radio' } });
  assert.equal(ui.batchRadioWaiting.hidden, true);
  assert.match(ui.batchRadioStatus.textContent, /cancelled/i);
});

test('guided Zigbee pairing prioritizes mains power and previews the matched device before applying', async () => {
  const { ui, calls, runPoll } = await setup({
    configureRows(rows) {
      for (const [index, row] of rows.entries()) {
        Object.assign(row, {
          status: index === 2 ? 'waiting' : 'manual',
          zigbee: true,
          targetId: undefined,
          power: ['battery', 'unknown', 'mains', 'mains'][index],
        });
      }
    },
    onRadioStatus(body, callback, state, devices) {
      const row = state.rows.find(entry => entry.id === 'four');
      const device = devices.find(entry => entry.id === row.id);
      const targetId = 'four-rejoined';
      devices.splice(devices.indexOf(device), 1, { ...device, id: targetId });
      Object.assign(row, { status: 'ready', targetId, zigbee: undefined });
      callback(null, { status: 'matched', targetId, message: 'Original hardware matched' });
    },
    onApply(body, callback, state) {
      state.rows.find(row => row.id === body.sourceId).status = 'restored';
      callback(null, state);
    },
  });
  assert.equal(ui.batchRestoreProgress.max, 4);
  assert.equal(ui.batchRestoreProgress.value, 0);
  assert.equal(ui.batchSource.value, 'four');
  ui.batchSource.value = 'one';
  ui.batchSource.onchange();
  assert.equal(ui.batchZigbee.disabled, true);
  assert.equal(ui.batchNextControls.hidden, false);
  await ui.batchNext.onclick();
  assert.deepEqual(calls.at(-1), { path: '/batch-zigbee-start/', body: { sessionId: 'session', sourceId: 'four' } });
  await runPoll();
  assert.equal(ui.batchRadioWaiting.hidden, true);
  assert.equal(ui.batchPreviewMatch.hidden, false);
  assert.match(ui.batchRadioStatus.textContent, /matched/i);
  await ui.batchPreviewMatch.onclick();
  assert.equal(ui.batchOperation.parentNode, ui.batchPairReview);
  assert.equal(calls.at(-1).body.targetId, 'four-rejoined');
  assert.equal(calls.some(call => call.path === '/batch-apply/'), false);
  await ui.batchConfirm.onclick();
  assert.equal(ui.batchRestoreProgress.value, 1);
  assert.match(ui.batchProgressStatus.textContent, /restored/i);
  assert.equal(ui.batchSource.value, 'two');
});

test('a missing mains device can be set aside without opening pairing or changing restore progress', async () => {
  const { ui, calls } = await setup({
    configureRows(rows) {
      Object.assign(rows[0], { status: 'manual', zigbee: true, targetId: undefined, power: 'battery' });
      rows[3].power = 'mains';
    },
  });
  assert.equal(ui.batchSource.value, 'four');
  ui.batchDefer.onclick();
  assert.equal(ui.batchSource.value, 'one');
  assert.equal(ui.batchZigbee.disabled, false);
  assert.equal(ui.batchRestoreProgress.value, 0);
  assert.equal(calls.some(call => call.path === '/batch-zigbee-start/'), false);
  ui.batchSource.value = 'four';
  ui.batchSource.onchange();
  assert.equal(ui.batchZigbee.disabled, true);
  ui.batchDefer.onclick();
  assert.equal(ui.batchZigbee.disabled, false);
});

test('refresh beside the manual picker keeps the source and offers its verified match', async () => {
  const { ui, calls, devices, state } = await setup();
  ui.batchExisting.open = true;
  await ui.batchRefreshPair.onclick();
  assert.equal(ui.batchExisting.open, true);
  const targetId = 'four-added-through-homey';
  devices.push({ name: 'Added in Homey', id: targetId });
  Object.assign(state.rows[3], { status: 'ready', targetId, zigbee: undefined });
  await ui.batchRefreshPair.onclick();
  assert.equal(ui.batchSource.value, 'four');
  assert.equal(ui.batchPreviewMatch.hidden, false);
  await ui.batchPreviewMatch.onclick();
  assert.deepEqual(calls.at(-1).body, { sessionId: 'session', sourceId: 'four', targetId });
});

test('app, technology and search filters combine and keep devices selected across filters and refresh', async () => {
  const { ui, calls } = await setup();
  ui.batchClear.onclick();
  const shown = () => ui.batchDevices.children.flatMap((label, index) => label.hidden ? [] : [index]);
  assert.match(ui.batchDevices.children[0].children.at(-1).textContent, /Lighting App · Zigbee · one/);
  assert.match(ui.batchDevices.children[2].children.at(-1).textContent, /Plug App · LAN, Cloud · three/);
  assert.deepEqual(ui.batchAppFilter.options.map(option => option.value), ['', 'lighting', 'plugs']);
  assert.deepEqual(ui.batchTechFilter.options.map(option => option.value), ['', 'Cloud', 'LAN', 'Z-Wave', 'Zigbee']);
  ui.batchAppFilter.value = 'lighting';
  ui.batchAppFilter.onchange();
  assert.deepEqual(shown(), [0, 1]);
  ui.batchTechFilter.value = 'Zigbee';
  ui.batchTechFilter.onchange();
  assert.deepEqual(shown(), [0]);
  ui.batchSelect.onclick();
  ui.batchFilter.value = 'missing';
  ui.batchFilter.oninput();
  assert.equal(ui.batchEmpty.hidden, false);
  assert.equal(ui.batchSelect.disabled, true);
  ui.batchAppFilter.value = 'plugs';
  ui.batchFilter.value = 'FOUR';
  ui.batchFilter.oninput();
  assert.deepEqual(shown(), [3]);
  ui.batchSelect.onclick();
  await ui.batchRefresh.onclick();
  assert.deepEqual(shown(), [3]);
  assert.equal(ui.batchCount.textContent, '2 selected');
  await ui.batchCapture.onclick();
  assert.deepEqual(calls.at(-1).body.ids, ['one', 'four']);
});

test('main navigation marks the active sheet and Backup alone has Single and Multiple scopes', async () => {
  const { ui, calls } = await setup({ openRestore: false });
  for (const id of ['converterTab', 'backupTab', 'restoreTab']) {
    const tag = html.match(new RegExp(`<button\\b[^>]*\\bid="${id}"[^>]*>`))[0];
    assert.match(tag, /role="tab"/);
  }
  for (const id of ['singleMode', 'batchMode', 'saveSnapshot', 'batchSave']) {
    assert.ok(markupAncestors(id).some(node => node.id === 'backupSection'));
  }
  assert.ok(markupAncestors('loadBackup').every(node => node.id !== 'backupSection'));
  assert.equal(ui.backupTab.getAttribute('aria-selected'), 'true');
  assert.equal(ui.batchMode.getAttribute('aria-selected'), 'true');
  assert.equal(ui.singleMode.getAttribute('aria-selected'), 'false');
  await ui.converterTab.onclick();
  assert.equal(ui.converterTab.getAttribute('aria-selected'), 'true');
  assert.equal(ui.backupSection.hidden, true);
  let prevented = false;
  ui.converterTab.onkeydown({
    key: 'End',
    preventDefault() {
      prevented = true;
    },
  });
  await ui.restoreTab.pendingClick;
  assert.equal(prevented, true);
  assert.equal(ui.restoreTab.focused, true);
  assert.equal(ui.restoreTab.tabIndex, 0);
  assert.equal(ui.converterTab.tabIndex, -1);
  assert.equal(ui.restoreTab.getAttribute('aria-selected'), 'true');
  assert.equal(ui.converterTab.getAttribute('aria-selected'), 'false');
  assert.equal(ui.backupSection.hidden, true);
  assert.equal(calls.some(call => call.path === '/batch-open/'), false);
});

test('name and save a multiple-device draft beside Create, then open it in Restore', async () => {
  assert.ok(markupAncestors('batchSave').some(node => node.id === 'batchBackups'));
  const { ui, calls } = await setup({ openRestore: false });
  ui.batchName.value = 'Kitchen and Hall';
  assert.equal(ui.batchSave.disabled, false);
  await ui.batchSave.onclick();
  assert.equal(ui.batchSave.disabled, true);
  assert.deepEqual(calls.find(call => call.path === '/batch-save/').body, { batch: 'private', name: 'Kitchen and Hall' });
  assert.match(ui.batchCaptureStatus.textContent, /Saved on Homey/);
  await ui.restoreTab.onclick();
  const option = ui.restoreSaved.options.find(item => item.value === 'multiple:new-backup');
  assert.match(option.textContent, /Kitchen and Hall/);
  ui.restoreSaved.value = option.value;
  ui.restoreSaved.onchange();
  await ui.loadBackup.onclick();
  assert.equal(calls.findLast(call => call.path === '/batch-open/').body.id, 'new-backup');
  assert.equal(ui.batchSession.hidden, false);
});

test('name and save a single-device draft, then open the single-device menu from Restore', async () => {
  const { ui, calls } = await setup({ openRestore: false });
  await ui.singleMode.onclick();
  ui.singleDeviceSearch.value = 'one';
  ui.singleDeviceSearch.oninput();
  assert.equal(ui.singleDeviceOptions.children.length, 1);
  ui.singleDeviceOptions.children[0].click();
  assert.equal(ui.backupDevice.value, 'one');
  assert.equal(ui.singleDeviceSearch.getAttribute('aria-expanded'), 'false');
  await ui.inspectDevice.onclick();
  assert.equal(ui.snapshotSettings.textContent, '2');
  assert.equal(ui.snapshotFlows.textContent, '0');
  assert.equal(ui.snapshotAdvanced.textContent, '—');
  assert.equal(ui.snapshotWarnings.textContent, 'Advanced Flows could not be read.');
  ui.snapshotName.value = 'Reading light';
  await ui.saveSnapshot.onclick();
  const save = calls.find(call => call.path === '/snapshots/' && call.body);
  assert.equal(save.body.name, 'Reading light');
  assert.equal(save.body.snapshot.device.id, 'one');
  await ui.restoreTab.onclick();
  assert.equal(ui.snapshotWarnings.textContent, '');
  const option = ui.restoreSaved.options.find(item => item.value === 'single:new-snapshot');
  assert.match(option.textContent, /Reading light/);
  ui.restoreSaved.value = option.value;
  ui.restoreSaved.onchange();
  await ui.loadBackup.onclick();
  assert.ok(calls.some(call => call.path === '/snapshot/?id=new-snapshot'));
  assert.equal(ui.snapshotWarnings.textContent, 'Advanced Flows could not be read.');
  assert.equal(calls.some(call => call.path === '/batch-open/'), false);
  assert.equal(ui.restoreSection.hidden, false);
  assert.equal(ui.batchSession.hidden, true);
});

test('opening a saved multiple backup uses the selected record without replacing the Backup draft', async () => {
  const { ui, calls } = await setup({ openRestore: false });
  await ui.restoreTab.onclick();
  ui.restoreSaved.value = 'multiple:other';
  ui.restoreSaved.onchange();
  assert.equal(ui.loadBackup.disabled, false);
  await ui.loadBackup.onclick();
  assert.ok(calls.some(call => call.path === '/batch-load/?id=other'));
  const open = calls.findLast(call => call.path === '/batch-open/');
  assert.equal(open.body.id, 'other');
  assert.equal(ui.batchSession.hidden, false);
  assert.equal(ui.restoreSection.hidden, true);
  ui.batchConsent.checked = true;
  await ui.batchExport.onclick();
  assert.equal(calls.findLast(call => call.path === '/batch-export/').body.batch, 'backup-other');
  await ui.backupTab.onclick();
  assert.equal(ui.batchSave.disabled, false);
  ui.batchConsent.checked = true;
  await ui.batchExport.onclick();
  assert.equal(calls.findLast(call => call.path === '/batch-export/').body.batch, 'private');
});

test('single export starts the clipboard write during confirmation and supplies the generated text', async () => {
  let pending;
  const clipboard = {
    async write([item]) {
      pending = item.data['text/plain'];
      await pending;
    },
  };
  const { ui, calls } = await setup({ clipboard, openRestore: false });
  await ui.singleMode.onclick();
  ui.backupDevice.value = 'one';
  await ui.inspectDevice.onclick();
  ui.copySnapshot.onclick();
  assert.equal(pending, undefined);
  assert.equal(ui.confirmExportBox.hidden, false);
  const exporting = ui.confirmExport.onclick();
  assert.ok(pending);
  await exporting;
  assert.equal(await (await pending).text(), 'single transfer code');
  assert.equal(ui.exportStatus.textContent, 'Transfer code copied.');
  assert.equal(calls.filter(call => call.path === '/export-snapshot/').length, 1);
});

test('a blocked batch copy selects the code, retries without another export and clears it when the password changes', async () => {
  const commands = [];
  const clipboard = {
    async write() {
      throw new Error('Blocked');
    },
    async writeText() {
      throw new Error('Blocked');
    },
  };
  const { ui, calls } = await setup({
    clipboard,
    execCommand(command) {
      commands.push(command);
      return commands.length > 1;
    },
  });
  ui.batchPassword.value = 'private';
  await ui.batchExport.onclick();
  assert.equal(ui.batchCode.value, 'mock transfer code');
  assert.equal(ui.batchCode.focused, true);
  assert.equal(ui.batchBackupFile.disabled, false);
  assert.match(ui.batchFileStatus.textContent, /blocked/);
  await ui.batchExport.onclick();
  assert.deepEqual(commands, ['copy', 'copy']);
  assert.equal(ui.batchFileStatus.textContent, 'Transfer code copied.');
  assert.equal(calls.filter(call => call.path === '/batch-export/').length, 1);
  ui.batchPassword.value = 'changed';
  ui.batchPassword.oninput();
  assert.equal(ui.batchCode.value, '');
  assert.equal(ui.batchCodeBox.hidden, true);
});

test('a text-only clipboard receives the code after explicit batch consent', async () => {
  const writes = [];
  const { ui } = await setup({ clipboard: { writeText: text => writes.push(text) }, openRestore: false });
  await ui.batchExport.onclick();
  assert.equal(writes.length, 0);
  ui.batchConsent.checked = true;
  await ui.batchExport.onclick();
  assert.deepEqual(writes, ['mock transfer code']);
  assert.equal(ui.batchFileStatus.textContent, 'Transfer code copied.');
  ui.batchHideCode.onclick();
  assert.equal(ui.batchCode.value, '');
  assert.equal(ui.batchFileStatus.textContent, '');
});

test('import detects single and multiple formats and keeps a one-device batch in batch recovery', async () => {
  const { ui, calls } = await setup({ openRestore: false });
  await ui.restoreTab.onclick();
  ui.restoreImportText.value = 'single code';
  ui.restoreImportPassword.value = 'one-time password';
  await ui.importBackup.onclick();
  assert.deepEqual(calls.findLast(call => call.path === '/restore-import/').body, { code: 'single code', password: 'one-time password' });
  assert.equal(ui.restoreImportPassword.value, '');
  assert.equal(ui.restoreSection.hidden, false);
  assert.equal(ui.batchSession.hidden, true);
  ui.restoreImportText.value = 'one-device batch';
  await ui.importBackup.onclick();
  assert.equal(ui.restoreSection.hidden, true);
  assert.equal(ui.batchOpen.hidden, false);
  assert.equal(ui.batchOpen.disabled, false);
  assert.equal(calls.some(call => ['/batch-open/', '/batch-save/', '/batch-apply/', '/restore-apply/'].includes(call.path)), false);
  ui.importedBackupName.value = 'Imported kitchen';
  await ui.batchOpen.onclick();
  const save = calls.findLast(call => call.path === '/batch-save/');
  const open = calls.findLast(call => call.path === '/batch-open/');
  assert.deepEqual(save.body, { batch: 'imported backup', name: 'Imported kitchen' });
  assert.equal(open.body.id, 'new-backup');
  assert.equal(open.body.batch, 'imported backup');
  assert.equal(ui.batchSession.hidden, false);
});

test('deleting requires confirmation for the selected backup and clears a deleted restore session', async () => {
  const { ui, calls } = await setup();
  const warning = html.match(/<p\b[^>]*id="batchZwaveWarning"[^>]*>([\s\S]*?)<\/p>/)?.[1] || '';
  assert.match(warning, /Physical inclusion and security prompts have not been tested/);
  assert.match(warning, /Feedback on Z-Wave pairing and restore is welcome/);
  ui.restoreSaved.value = '';
  ui.restoreSaved.onchange();
  assert.equal(ui.removeBackup.disabled, true);
  ui.restoreSaved.value = 'multiple:session';
  ui.restoreSaved.onchange();
  ui.removeBackup.onclick();
  assert.equal(ui.removeConfirmation.hidden, false);
  assert.match(ui.removePrompt.textContent, /Whole floor/);
  ui.cancelRemoval.onclick();
  await ui.confirmRemoval.onclick();
  assert.equal(calls.some(call => call.path === '/batch-delete/'), false);
  ui.removeBackup.onclick();
  ui.restoreSaved.value = 'multiple:other';
  ui.restoreSaved.onchange();
  await ui.confirmRemoval.onclick();
  assert.equal(calls.some(call => call.path === '/batch-delete/'), false);
  ui.restoreSaved.value = 'multiple:session';
  ui.restoreSaved.onchange();
  ui.removeBackup.onclick();
  await ui.confirmRemoval.onclick();
  assert.deepEqual(calls.findLast(call => call.path === '/batch-delete/').body, { id: 'session' });
  assert.ok(!ui.restoreSaved.options.some(option => option.value === 'multiple:session'));
  assert.equal(ui.batchSession.hidden, true);
  ui.restoreSaved.value = 'single:single-backup';
  ui.restoreSaved.onchange();
  await ui.loadBackup.onclick();
  ui.removeBackup.onclick();
  await ui.confirmRemoval.onclick();
  assert.deepEqual(calls.findLast(call => call.path === '/remove-snapshot/').body, { id: 'single-backup' });
  assert.equal(ui.restoreSection.hidden, true);
  await ui.reloadBackups.onclick();
  assert.deepEqual(ui.restoreSaved.options.map(option => option.value), ['', 'multiple:other']);
});
