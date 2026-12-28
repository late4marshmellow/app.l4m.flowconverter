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
    disabled: false,
    hidden: false,
    value: '',
    addEventListener(event, handler) {
      this[`on${event}`] = handler;
    },
  };
}

function setup() {
  const ids = ['personalToken', 'saveTokenBtn', 'clearTokenBtn', 'apiBox', 'apiHint', 'appContent', 'apiKeyStatus'];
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
  return { ui, calls, reply: (err, result) => pending.shift()(err, result), resets: () => resets, converterLoads: () => converterLoads };
}

test('clearing the saved key waits for confirmation and hides every tool on this view and on reopen', () => {
  const { ui, calls, reply, resets } = setup();
  assert.deepEqual(calls[0], { method: 'GET', path: '/api-key/', body: null });
  reply(null, { active: true });
  assert.equal(ui.appContent.hidden, false);
  assert.equal(ui.apiBox.open, false);
  ui.clearTokenBtn.onclick();
  assert.deepEqual(calls[1], { method: 'POST', path: '/api-key/', body: { token: null } });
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
});

test('a failed clear leaves the saved-key state and shows a retry message', () => {
  const { ui, reply, resets } = setup();
  reply(null, { active: true });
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
});
