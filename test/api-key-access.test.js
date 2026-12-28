'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const summarizeApiKeyAccess = require('../api-key-access');
const api = require('../api');

test('recognizes the full Devices and Flows permissions without flagging their implied scopes', () => {
  assert.deepEqual(summarizeApiKeyAccess({ intersectedScopes: [
    'homey.device', 'homey.device.readonly', 'homey.flow', 'homey.flow.start',
  ] }), {
    status: 'checked', missing: [], extra: [],
  });
});

test('reports limited Devices and Flows access as missing and lists distinct extra permission groups', () => {
  const session = {
    scopes: ['homey'],
    intersectedScopes: [
      'homey.device.control', 'homey.device.readonly', 'homey.flow.readonly', 'homey.flow.start',
      'homey.insights.readonly', 'homey.app.control', 'homey.app.readonly',
      'homey.zone', 'homey.logic', 'homey.future.readonly',
    ],
  };

  assert.deepEqual(summarizeApiKeyAccess(session), {
    status: 'checked', missing: ['Devices', 'Flows'], extra: ['Apps', 'Insights', 'Other Homey permissions', 'Variables', 'Zones'],
  });
});

test('reports an unrestricted Homey key as broader than required', () => {
  assert.deepEqual(summarizeApiKeyAccess({ intersectedScopes: ['homey'] }), {
    status: 'checked', missing: [], extra: ['Full Access to Homey'],
  });
});

test('distinguishes no effective access from absent or invalid scopes', () => {
  assert.deepEqual(summarizeApiKeyAccess({ intersectedScopes: [] }), {
    status: 'checked', missing: ['Devices', 'Flows'], extra: [],
  });
  assert.deepEqual(summarizeApiKeyAccess({ scopes: ['homey'] }), { status: 'unavailable' });
  assert.deepEqual(summarizeApiKeyAccess({ intersectedScopes: [null] }), { status: 'unavailable' });
});

test('checks the authenticated Homey session with the saved key and never retries the Converter as owner', async t => {
  const requests = [];
  const sessionPath = '/api/manager/sessions/session/me';
  const devicesPath = '/api/manager/devices/device/';
  let key = 'saved-key';
  let responseStatus = 200;
  let ownerRequests = 0;
  const server = http.createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization !== 'Bearer saved-key') {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 'denied', token: 'private-session-token' }));
      return;
    }
    res.statusCode = responseStatus;
    res.end(JSON.stringify({
      type: 'PAT', token: 'private-session-token', intersectedScopes: ['homey.device', 'homey.insights.readonly'],
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  api.setApp({
    homey: {
      api: {
        getLocalUrl: () => `http://127.0.0.1:${server.address().port}`,
        getOwnerApiToken: () => {
          ownerRequests++;
          return 'owner';
        },
      },
    },
    _withDecryptedToken: callback => callback(key),
    getApiKeyStatus: () => ({ active: true }),
  });

  assert.deepEqual(await api.apiKeyAccess(), { status: 'checked', missing: ['Flows'], extra: ['Insights'] });
  responseStatus = 404;
  assert.deepEqual(await api.apiKeyAccess(), { status: 'unavailable' });
  key = 'revoked-key';
  assert.deepEqual(await api.apiKeyAccess(), { status: 'invalid' });
  await assert.rejects(api.getDevices(), /Failed to fetch devices: denied/);
  assert.deepEqual(await api.apiKeyStatus(), { active: true });
  assert.equal(ownerRequests, 0);
  assert.deepEqual(requests, [
    ['GET', sessionPath, 'Bearer saved-key'],
    ['GET', sessionPath, 'Bearer saved-key'],
    ['GET', sessionPath, 'Bearer revoked-key'],
    ['GET', devicesPath, 'Bearer revoked-key'],
  ]);
});
