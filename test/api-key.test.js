'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire, wrap } = require('node:module');
const test = require('node:test');
const { runInThisContext } = require('node:vm');
const api = require('../api');

const appPath = require.resolve('../app');
const appRequire = createRequire(appPath);
const appModule = { exports: {} };
const loadApp = runInThisContext(wrap(readFileSync(appPath, 'utf8')), { filename: appPath });
loadApp(appModule.exports, name => name === 'homey' ? { App: class {} } : appRequire(name), appModule);
const App = appModule.exports;

async function setup(initialSettings = {}) {
  const settings = new EventEmitter();
  const values = new Map(Object.entries(initialSettings));
  settings.get = key => values.get(key);
  settings.set = (key, value) => {
    values.set(key, value);
    settings.emit('set', key);
  };
  settings.unset = key => {
    if (values.delete(key)) {
      settings.emit('unset', key);
    }
  };
  const app = new App();
  app.homey = { settings };
  app.log = () => {};
  app.error = message => assert.fail(message);
  await app.onInit();
  return { app, settings, values };
}

test('the owner API saves and clears the encrypted key after plaintext is gone', async () => {
  const { app, settings, values } = await setup({ backup_fixture: 'saved backup' });
  assert.deepEqual(await api.apiKeyStatus(), { active: false });
  await assert.rejects(api.apiKeyUpdate(), /Enter a personal API key/);
  await assert.rejects(api.apiKeyUpdate({ body: { token: '  ' } }), /Enter a personal API key/);

  const token = 'fixture-token';
  assert.deepEqual(await api.apiKeyUpdate({ body: { token } }), { active: true });
  assert.deepEqual(await api.apiKeyStatus(), { active: true });
  assert.equal(settings.get('personal_api_token'), undefined);
  assert.equal(settings.get('personal_api_token_active'), true);
  assert.ok(settings.get('_tok_enc'));
  assert.ok(!Array.from(values.values()).includes(token));
  assert.equal(await app._withDecryptedToken(value => value), token);

  assert.deepEqual(await api.apiKeyUpdate({ body: { token: null } }), { active: false });
  assert.deepEqual(await api.apiKeyUpdate({ body: { token: null } }), { active: false });
  assert.deepEqual(await api.apiKeyStatus(), { active: false });
  assert.equal(settings.get('_tok_enc'), undefined);
  assert.equal(settings.get('personal_api_token_active'), undefined);
  assert.equal(settings.get('backup_fixture'), 'saved backup');
  await assert.rejects(app._withDecryptedToken(value => value), /No encrypted token/);
});

test('startup repairs stale status and migrates legacy plaintext settings', async () => {
  const stale = await setup({ personal_api_token_active: true });
  assert.deepEqual(await api.apiKeyStatus(), { active: false });
  assert.equal(stale.settings.get('personal_api_token_active'), undefined);

  const { app, settings, values } = await setup({ personal_api_token: 'legacy-token' });
  assert.deepEqual(await api.apiKeyStatus(), { active: true });
  assert.equal(settings.get('personal_api_token'), undefined);
  assert.equal(await app._withDecryptedToken(value => value), 'legacy-token');

  settings.set('personal_api_token', 'legacy-replacement');
  assert.deepEqual(await api.apiKeyStatus(), { active: true });
  assert.equal(settings.get('personal_api_token'), undefined);
  assert.equal(await app._withDecryptedToken(value => value), 'legacy-replacement');

  const restarted = await setup({ ...Object.fromEntries(values), personal_api_token_active: false });
  assert.deepEqual(await api.apiKeyStatus(), { active: true });
  assert.equal(restarted.settings.get('personal_api_token_active'), true);
});

test('clear waits for earlier persistence and status reflects the completed clear', async () => {
  const { settings } = await setup();
  const originalSet = settings.set;
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  settings.set = async (key, value) => {
    if (key === '_tok_enc') {
      writeStarted.resolve();
      await releaseWrite.promise;
    }
    originalSet(key, value);
  };

  const saved = api.apiKeyUpdate({ body: { token: 'queued-token' } });
  await writeStarted.promise;
  assert.equal(settings.get('_tok_enc'), undefined);
  const cleared = api.apiKeyUpdate({ body: { token: null } });
  const status = api.apiKeyStatus();
  releaseWrite.resolve();
  assert.deepEqual(await saved, { active: true });
  assert.deepEqual(await cleared, { active: false });
  assert.deepEqual(await status, { active: false });
  assert.equal(settings.get('_tok_enc'), undefined);
});

test('clear confirms encrypted storage removal even if the legacy flag cannot be removed', async () => {
  const { app, settings } = await setup();
  await api.apiKeyUpdate({ body: { token: 'fixture-token' } });
  const originalUnset = settings.unset;
  settings.unset = key => {
    if (key === 'personal_api_token_active') {
      throw new Error('Legacy setting write failed');
    }
    originalUnset(key);
  };
  const errors = [];
  app.error = message => errors.push(message);

  assert.deepEqual(await api.apiKeyUpdate({ body: { token: null } }), { active: false });
  assert.deepEqual(await api.apiKeyStatus(), { active: false });
  assert.equal(settings.get('_tok_enc'), undefined);
  assert.equal(settings.get('personal_api_token_active'), true);
  assert.deepEqual(errors, ['Failed to sync the legacy API key status']);
});
