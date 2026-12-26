'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../settings/index.html'), 'utf8');

function element() {
  return {
    options: [],
    children: [],
    value: '',
    textContent: '',
    get selectedIndex() {
      return this.options.findIndex(option => option.value === this.value);
    },
    get selectedOptions() {
      return this.options.slice(this.selectedIndex, this.selectedIndex + 1);
    },
    setAttribute() {},
    add(option) {
      this.options.push(option);
    },
    remove(index) {
      this.options.splice(index, 1);
    },
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren(...children) {
      this.options = children;
      this.children = [];
    },
  };
}

async function setup(onApply) {
  const ui = Object.fromEntries([...html.matchAll(/ id="([^"]+)"/g)].map(match => [match[1], element()]));
  const init = vm.runInNewContext(`${html.split('<script>')[1].split('</script>')[0]}\ninitBackupSection`, {
    document: { createElement: element, getElementById: id => ui[id] },
    Option: class {
      constructor(label, value) {
        this.textContent = label;
        this.value = value;
      }
    },
    clearTimeout() {},
    setTimeout() {},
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
  const state = { sessionId: 'session', rows };
  const responses = {
    '/backup-devices/': devices,
    '/snapshots/': [],
    '/batch-list/': ['session', 'other'].map(id => ({ id, count: 4, createdAt: '2026-01-01' })),
    '/batch-capture/': { batch: 'private', summary: { devices } },
    '/batch-open/': state,
    '/batch-state/?sessionId=session': state,
    '/batch-preview/': { confirmed: 'token', changes: { name: 'updated' } },
    '/batch-apply/': state,
    '/batch-flow-preview/': { confirmed: 'flow', ready: 1, deferredIds: ['later'] },
    '/batch-repair/': state,
    '/batch-pair-inspect/': { status: 'credentials', canCreate: true, fingerprint: 'proof' },
    '/batch-zigbee-start/': { status: 'waiting', sessionId: 'radio' },
    '/zigbee-cancel/': { status: 'cancelled' },
  };
  const calls = [];
  init({
    api(method, path, body, callback) {
      calls.push({ path, body: structuredClone(body) });
      if (path === '/batch-delete/') {
        responses['/batch-list/'] = responses['/batch-list/'].filter(file => file.id !== body.id);
        callback(null, { removed: true });
        return;
      }
      if (path === '/batch-apply/' && onApply) {
        onApply(body, callback, state);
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
  await ui.batchOpen.onclick();
  assert.equal(ui.batchSession.hidden, false);
  return { ui, calls };
}

test('Only confirmed ready devices are restored and Flow repair has its own confirmation', async () => {
  const { ui, calls } = await setup();
  ui.batchReady.onclick();
  await ui.batchPreview.onclick();
  assert.equal(calls.filter(call => call.path === '/batch-preview/').length, 2);
  assert.equal(calls.some(call => call.path === '/batch-apply/'), false);
  await ui.batchConfirm.onclick();
  assert.deepEqual(calls.filter(call => call.path === '/batch-apply/').map(call => call.body.sourceId), ['one', 'two']);
  await ui.batchRepair.onclick();
  assert.equal(calls.at(-1).path, '/batch-flow-preview/');
  assert.match(ui.batchChanges.textContent, /later/);
  await ui.batchConfirm.onclick();
  assert.equal(calls.at(-1).body.confirmed, 'flow');
});

test('stopping a batch preserves the in-flight checkpoint and resumes only remaining devices', async () => {
  let finish;
  const { ui, calls } = await setup((body, callback, state) => {
    finish = () => {
      state.rows.find(row => row.id === body.sourceId).status = 'restored';
      callback(null, state);
    };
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
  const { ui, calls } = await setup();
  ui.batchSource.value = 'three';
  ui.batchSource.onchange();
  await ui.batchInspect.onclick();
  await ui.batchPairPreview.onclick();
  assert.equal(ui.batchCredentials.hidden, false);
  assert.equal(calls.at(-1).body.credentials, undefined);
  ui.batchUsername.value = 'user';
  ui.batchCredential.value = 'password';
  await ui.batchConfirm.onclick();
  assert.equal(calls.at(-1).body.credentials.username, 'user');
  assert.equal(calls.at(-1).body.fingerprint, 'proof');
  assert.equal(ui.batchCredential.value, '');
});

test('Batch Zigbee pairing uses the selected source and cancels only the radio session', async () => {
  const { ui, calls } = await setup();
  ui.batchSource.value = 'four';
  ui.batchSource.onchange();
  assert.equal(ui.batchInspect.hidden, true);
  await ui.batchZigbee.onclick();
  assert.equal(calls.at(-1).body.sourceId, 'four');
  assert.equal(ui.batchControls.disabled, true);
  await ui.batchRadioCancel.onclick();
  assert.equal(calls.at(-1).body.sessionId, 'radio');
  assert.equal(ui.batchControls.disabled, false);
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

test('deleting requires confirmation for the selected backup and clears a deleted restore session', async () => {
  const { ui, calls } = await setup();
  assert.match(html, /id="batchZwaveWarning"><strong>Z-Wave public test\./);
  assert.match(html, /Physical inclusion and security prompts have not been tested\. Feedback/);
  assert.equal(ui.batchDelete.disabled, true);
  ui.batchSaved.value = 'other';
  ui.batchSaved.onchange();
  ui.batchDelete.onclick();
  assert.equal(ui.batchDeleteConfirmation.hidden, false);
  assert.match(ui.batchDeletePrompt.textContent, /other/);
  ui.batchDeleteCancel.onclick();
  await ui.batchDeleteConfirm.onclick();
  assert.equal(calls.some(call => call.path === '/batch-delete/'), false);
  ui.batchDelete.onclick();
  ui.batchSaved.value = 'session';
  ui.batchSaved.onchange();
  await ui.batchDeleteConfirm.onclick();
  assert.equal(calls.some(call => call.path === '/batch-delete/'), false);
  ui.batchDelete.onclick();
  await ui.batchDeleteConfirm.onclick();
  assert.deepEqual(calls.at(-1), { path: '/batch-delete/', body: { id: 'session' } });
  assert.deepEqual(ui.batchSaved.options.map(option => option.value), ['', 'other']);
  assert.equal(ui.batchLoaded.hidden, true);
  assert.equal(ui.batchSession.hidden, true);
  assert.equal(ui.batchDelete.disabled, true);
  await ui.batchList.onclick();
  assert.deepEqual(ui.batchSaved.options.map(option => option.value), ['', 'other']);
});
