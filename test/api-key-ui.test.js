'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../settings/index.html'), 'utf8');
const script = html.split('<script>')[1].split('</script>')[0];

function element() {
  return {
    classList: { toggle() {} },
    dataset: {},
    disabled: false,
    hidden: false,
    value: '',
    addEventListener(event, handler) {
      this[`on${event}`] = handler;
    },
  };
}

function setup() {
  const ids = [
    'personalToken', 'saveTokenBtn', 'clearTokenBtn', 'apiBox', 'apiHint', 'appContent', 'apiKeyStatus',
    'apiKeyPermissions', 'apiKeyPermissionTitle', 'apiKeyPermissionDetails', 'apiKeyPermissionExtras',
  ];
  const ui = Object.fromEntries(ids.map(id => [id, element()]));
  ui.appContent.hidden = true;
  ui.apiBox.open = true;
  const calls = [];
  const pending = [];
  let resets = 0;
  let converterLoads = 0;
  const init = vm.runInNewContext(`${script}\ninitApiKey`, { document: { getElementById: id => ui[id] } });
  init({
    api(method, path, body, callback) {
      calls.push({ method, path, body: structuredClone(body) });
      pending.push(callback);
    },
  }, () => resets++, () => converterLoads++);
  return {
    ui,
    calls,
    reply: (err, result, index = 0) => pending.splice(index, 1)[0](err, result),
    resets: () => resets,
    converterLoads: () => converterLoads,
  };
}

const requiredAccess = { status: 'checked', missing: [], extra: [] };

test('clearing the saved key waits for confirmation and hides every tool on this view and on reopen', () => {
  const { ui, calls, reply, resets } = setup();
  assert.deepEqual(calls[0], { method: 'GET', path: '/api-key/', body: null });
  reply(null, { active: true });
  reply(null, requiredAccess);
  assert.equal(ui.appContent.hidden, false);
  assert.equal(ui.apiBox.open, false);
  ui.clearTokenBtn.onclick();
  assert.deepEqual(calls[2], { method: 'POST', path: '/api-key/', body: { token: null } });
  assert.equal(ui.appContent.hidden, false);
  reply(null, { active: false });
  assert.equal(ui.appContent.hidden, true);
  assert.equal(ui.apiBox.open, true);
  assert.equal(ui.clearTokenBtn.hidden, true);
  assert.equal(ui.saveTokenBtn.hidden, false);
  assert.equal(ui.personalToken.value, '');
  assert.equal(resets(), 1);
  const reopened = setup();
  reopened.reply(null, { active: false });
  assert.equal(reopened.ui.appContent.hidden, true);
  assert.equal(reopened.ui.apiBox.open, true);
  assert.equal(reopened.calls.length, 1);
});

test('a failed clear leaves the saved-key state and shows a retry message', () => {
  const { ui, reply, resets } = setup();
  reply(null, { active: true });
  reply(null, requiredAccess);
  ui.clearTokenBtn.onclick();
  reply(new Error('private backend details'));
  assert.equal(ui.appContent.hidden, false);
  assert.equal(ui.clearTokenBtn.disabled, false);
  assert.match(ui.apiKeyStatus.textContent, /Could not clear the API key/);
  assert.doesNotMatch(ui.apiKeyStatus.textContent, /private backend details/);
  assert.equal(resets(), 0);
});

test('saving the key exposes tools after encrypted storage confirms the write', () => {
  const { ui, calls, reply, converterLoads } = setup();
  reply(null, { active: false });
  ui.personalToken.value = ' test-key ';
  ui.saveTokenBtn.onclick();
  assert.deepEqual(calls[1], { method: 'POST', path: '/api-key/', body: { token: 'test-key' } });
  assert.equal(ui.appContent.hidden, true);
  assert.equal(converterLoads(), 0);
  reply(null, { active: true });
  assert.equal(ui.appContent.hidden, false);
  assert.equal(ui.apiBox.open, false);
  assert.equal(ui.personalToken.value, 'Token is saved and encrypted');
  assert.equal(converterLoads(), 1);
  assert.deepEqual(calls[2], { method: 'GET', path: '/api-key-access/', body: null });
  reply(null, requiredAccess);
  assert.equal(ui.apiBox.dataset.keyNotice, 'success');
  assert.equal(ui.apiKeyPermissionTitle.textContent, 'Devices and Flows permissions confirmed');
});

test('missing permissions show the error notice before setup instructions, with extra access listed separately', () => {
  const { ui, reply } = setup();
  assert.ok(html.indexOf('id="apiKeyPermissions"') < html.indexOf('Connect to Homey'));
  reply(null, { active: true });
  reply(null, { status: 'checked', missing: ['Flows'], extra: ['Apps'] });
  assert.equal(ui.apiBox.open, true);
  assert.equal(ui.apiBox.dataset.keyNotice, 'error');
  assert.equal(ui.apiKeyPermissions.hidden, false);
  assert.equal(ui.apiKeyPermissionTitle.textContent, 'Missing full access to Flows');
  assert.match(ui.apiKeyPermissionDetails.textContent, /use Clear token and save the new key/);
  assert.match(ui.apiKeyPermissionExtras.textContent, /Unused permissions include Apps/);
});

test('extra permissions appear as advice and the saved key remains usable', () => {
  const { ui, reply } = setup();
  reply(null, { active: true });
  reply(null, { status: 'checked', missing: [], extra: ['Apps', 'Insights'] });
  assert.equal(ui.apiBox.open, true);
  assert.equal(ui.apiBox.dataset.keyNotice, 'warning');
  assert.equal(ui.appContent.hidden, false);
  assert.equal(ui.clearTokenBtn.hidden, false);
  assert.equal(ui.apiKeyPermissionTitle.textContent, 'This key has extra permissions');
  assert.match(ui.apiKeyPermissionDetails.textContent, /Unused permissions include Apps, Insights/);
});

test('a revoked key is distinguished from a permissions check that could not complete', () => {
  const revoked = setup();
  revoked.reply(null, { active: true });
  revoked.reply(null, { status: 'invalid' });
  assert.equal(revoked.ui.apiBox.dataset.keyNotice, 'error');
  assert.equal(revoked.ui.apiKeyPermissionTitle.textContent, 'Homey rejected this API key');

  const unavailable = setup();
  unavailable.reply(null, { active: true });
  unavailable.reply(new Error('private backend details'));
  assert.equal(unavailable.ui.apiBox.dataset.keyNotice, 'warning');
  assert.equal(unavailable.ui.apiKeyPermissionTitle.textContent, 'Could not verify permissions');
  assert.doesNotMatch(unavailable.ui.apiKeyPermissionDetails.textContent, /private backend details/);
});

test('a late permissions result is ignored after the saved key is cleared', () => {
  const { ui, reply } = setup();
  reply(null, { active: true });
  ui.clearTokenBtn.onclick();
  reply(null, { active: false }, 1);
  reply(null, { status: 'checked', missing: ['Flows'], extra: [] });
  assert.equal(ui.apiKeyPermissions.hidden, true);
  assert.equal(ui.apiBox.dataset.keyNotice, '');
  assert.equal(ui.apiKeyPermissionTitle.textContent, '');
  assert.equal(ui.appContent.hidden, true);
});
