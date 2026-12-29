'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../settings/index.html'), 'utf8');
const script = html.split('<script>')[1].split('</script>')[0];

function element() {
  const attributes = new Map();
  return {
    options: [],
    value: '',
    classList: { toggle() {} },
    get selectedOptions() {
      return this.options.filter(option => option.value === this.value);
    },
    add(item) {
      this.options.push(item);
    },
    append(...children) {
      for (const child of children.filter(item => typeof item === 'object')) {
        child.parentElement = this;
      }
    },
    appendChild(child) {
      this.append(child);
      return child;
    },
    replaceChildren(...items) {
      this.options = items;
    },
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    getAttribute(name) {
      return attributes.get(name) || null;
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    focus() {},
  };
}

async function setup(legacy = false) {
  const device = {
    id: 'old',
    name: 'Switch',
    driverId: 'original',
    matchCandidates: legacy ? [] : [{ key: 'zb_ieee_address' }],
    settingsSchema: [{ id: 'zb_ieee_address' }],
  };
  const elements = Object.fromEntries([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id, element()]));
  element().append(elements.singleDeviceSearch, elements.singleDeviceOptions);
  const calls = [];
  const responses = {
    '/backup-devices/': [{ id: 'new', name: 'Replacement' }],
    '/snapshots/': [{ id: 'test', name: 'Switch', createdAt: '2026-01-01' }],
    '/batch-list/': [],
    '/snapshot/?id=test': { device },
    '/zigbee-check/': { status: 'missing', canStart: true },
    '/zigbee-start/': { status: 'waiting', sessionId: 'session' },
    '/zigbee-cancel/': { status: 'cancelled' },
  };
  const homey = {
    api(method, path, body, callback) {
      calls.push({ path, body });
      const response = responses[path];
      if (response instanceof Error) {
        callback(response);
      } else {
        callback(null, response);
      }
    },
  };
  let timer;
  const init = vm.runInNewContext(`${script}\ninitBackupSection`, {
    document: { getElementById: id => elements[id], createElement: element, addEventListener() {} },
    Option: class {
      constructor(label, value) {
        this.value = value;
      }
    },
    setTimeout(callback, delay) {
      assert.equal(delay, 3000);
      timer = callback;
    },
    clearTimeout() {
      timer = null;
    },
  });
  const reset = init(homey);
  await elements.restoreTab.onclick();
  elements.restoreSaved.value = 'single:test';
  elements.restoreSaved.onchange();
  await elements.loadBackup.onclick();
  return { elements, calls, responses, reset, poll: () => timer() };
}

test('single restore shows deferred Flow reasons with and without other changes', async () => {
  const { elements, calls, responses } = await setup();
  elements.restoreTarget.value = 'new';
  const deferred = { deferredIds: ['one'], deferredReasons: { one: 'Heating lacks measure_temperature.' } };
  responses['/restore-preview/'] = { changed: false, flowPlan: { flows: 0, ...deferred } };
  await elements.previewRestore.onclick();
  assert.equal(elements.restoreConfirmation.hidden, true);
  assert.match(elements.restoreStatus.textContent, /1 Flow.*deferred/);
  assert.match(elements.restoreResult.textContent, /Heating.*measure_temperature/);
  responses['/restore-preview/'] = { changed: true, before: { name: 'New' }, flowPlan: { flows: 1, ...deferred } };
  await elements.previewRestore.onclick();
  assert.equal(elements.restoreConfirmation.hidden, false);
  assert.match(elements.restoreStatus.textContent, /1 Flow.*deferred/);
  assert.match(elements.restoreChanges.textContent, /Heating.*measure_temperature/);
  assert.equal(calls.some(call => call.path === '/restore-apply/'), false);
  responses['/restore-apply/'] = { name: 'New', flowResult: { updated: 1, failed: 0, ...deferred } };
  await elements.confirmRestore.onclick();
  assert.match(elements.restoreStatus.textContent, /succeeded for 1.*1 Flow.*deferred/);
  assert.match(elements.restoreResult.textContent, /Heating.*measure_temperature/);
});

test('Legacy Zigbee snapshots explain manual recovery and cannot start pairing', async () => {
  const { elements, calls } = await setup(true);
  assert.equal(elements.zigbeeSection.hidden, false);
  assert.equal(elements.zigbeeCheck.hidden, true);
  assert.match(elements.zigbeeGuide.textContent, /new backup/);
  await elements.zigbeeStart.onclick();
  assert.equal(calls.some(call => call.path.includes('zigbee')), false);
});

test('Polling errors retain the session and matching only preselects the target', async () => {
  const { elements, calls, responses, poll } = await setup();
  await elements.zigbeeCheck.onclick();
  assert.equal(elements.zigbeeOffer.hidden, false);
  await Promise.all([elements.zigbeeStart.onclick(), elements.zigbeeStart.onclick(), elements.zigbeeCheck.onclick()]);
  assert.equal(calls.filter(call => call.path === '/zigbee-start/').length, 1);
  assert.equal(calls.filter(call => call.path === '/zigbee-check/').length, 1);
  responses['/zigbee-status/'] = new Error('offline');
  await poll();
  assert.equal(elements.zigbeeRetry.hidden, false);
  assert.equal(elements.restoreControls.disabled, true);
  responses['/zigbee-status/'] = { status: 'matched', targetId: 'new' };
  await elements.zigbeeRetry.onclick();
  assert.equal(calls.at(-2).body.sessionId, 'session');
  assert.equal(elements.restoreTarget.value, 'new');
  assert.equal(elements.previewRestore.disabled, false);
  assert.equal(elements.restoreConfirmation.hidden, true);
  assert.equal(elements.restoreControls.disabled, false);
  assert.equal(calls.some(call => call.path.startsWith('/restore-')), false);
});

test('Lost start response directs the user to recover the session', async () => {
  const { elements, responses } = await setup();
  await elements.zigbeeCheck.onclick();
  responses['/zigbee-start/'] = new Error('offline');
  await elements.zigbeeStart.onclick();
  assert.match(elements.zigbeeStatus.textContent, /may still be active/);
  assert.equal(elements.zigbeeOffer.hidden, true);
  assert.equal(elements.zigbeeCheck.disabled, false);
});

test('single-device pairing shows the driver guide and keeps text if the illustration fails', async () => {
  const { elements, responses, poll } = await setup();
  const guide = { instruction: 'Hold the button.\nWait for the LED.', image: '/app/test.example/assets/guide.svg' };
  responses['/zigbee-start/'] = { status: 'waiting', sessionId: 'session', guide };
  responses['/zigbee-status/'] = responses['/zigbee-start/'];
  await elements.zigbeeCheck.onclick();
  await elements.zigbeeStart.onclick();
  assert.equal(elements.singlePairingGuide.hidden, false);
  assert.equal(elements.singlePairingInstruction.textContent, guide.instruction);
  assert.equal(elements.singlePairingImage.getAttribute('src'), guide.image);
  elements.singlePairingImage.onerror();
  await poll();
  assert.equal(elements.singlePairingGuide.hidden, false);
  assert.equal(elements.singlePairingImage.hidden, true);
  await elements.zigbeeCancel.onclick();
  assert.equal(elements.singlePairingGuide.hidden, true);
  assert.equal(elements.singlePairingImage.getAttribute('src'), null);
});

test('An existing pairing session can be cancelled explicitly or on access reset', async () => {
  const { elements, calls, responses, reset } = await setup();
  responses['/zigbee-check/'] = { status: 'waiting', sessionId: 'active' };
  await elements.zigbeeCheck.onclick();
  await elements.zigbeeCancel.onclick();
  assert.equal(calls.at(-1).path, '/zigbee-cancel/');
  assert.equal(calls.at(-1).body.sessionId, 'active');
  assert.equal(elements.restoreControls.disabled, false);
  await elements.zigbeeCheck.onclick();
  reset();
  assert.equal(calls.at(-1).path, '/zigbee-cancel/');
  assert.equal(elements.zigbeeSection.hidden, true);
});
