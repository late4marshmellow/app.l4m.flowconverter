'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../settings/index.html'), 'utf8');
const script = html.split('<script>')[1].split('</script>')[0];

async function setup(legacy = false) {
  const device = {
    id: 'old',
    name: 'Switch',
    driverId: 'original',
    matchCandidates: legacy ? [] : [{ key: 'zb_ieee_address' }],
    settingsSchema: [{ id: 'zb_ieee_address' }],
  };
  const elements = {};
  for (const [, id] of html.matchAll(/ id="([^"]+)"/g)) {
    elements[id] = {
      options: [],
      add(item) {
        this.options.push(item);
      },
      replaceChildren(...items) {
        this.options = items;
      },
      setAttribute() {},
    };
  }
  const calls = [];
  const responses = {
    '/backup-devices/': [{ id: 'new', name: 'Replacement' }],
    '/snapshots/': [],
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
    document: { getElementById: id => elements[id] },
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
  await elements.backupTab.onclick();
  elements.savedSnapshots.value = 'test';
  await elements.loadSnapshot.onclick();
  return { elements, calls, responses, reset, poll: () => timer() };
}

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
  await Promise.all([elements.zigbeeStart.onclick(), elements.zigbeeStart.onclick(), elements.pairingProbe.onclick()]);
  assert.equal(calls.filter(call => call.path === '/zigbee-start/').length, 1);
  assert.equal(calls.some(call => call.path === '/pairing-probe/'), false);
  responses['/zigbee-status/'] = new Error('offline');
  await poll();
  assert.equal(elements.zigbeeRetry.hidden, false);
  assert.equal(elements.backupControls.disabled, true);
  responses['/zigbee-status/'] = { status: 'matched', targetId: 'new' };
  await elements.zigbeeRetry.onclick();
  assert.equal(calls.at(-2).body.sessionId, 'session');
  assert.equal(elements.restoreTarget.value, 'new');
  assert.equal(elements.previewRestore.disabled, false);
  assert.equal(elements.restoreConfirmation.hidden, true);
  assert.equal(elements.backupControls.disabled, false);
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

test('An existing pairing session can be cancelled explicitly or on access reset', async () => {
  const { elements, calls, responses, reset } = await setup();
  responses['/zigbee-check/'] = { status: 'waiting', sessionId: 'active' };
  await elements.zigbeeCheck.onclick();
  await elements.zigbeeCancel.onclick();
  assert.equal(calls.at(-1).path, '/zigbee-cancel/');
  assert.equal(calls.at(-1).body.sessionId, 'active');
  assert.equal(elements.backupControls.disabled, false);
  await elements.zigbeeCheck.onclick();
  reset();
  assert.equal(calls.at(-1).path, '/zigbee-cancel/');
  assert.equal(elements.zigbeeSection.hidden, true);
});
