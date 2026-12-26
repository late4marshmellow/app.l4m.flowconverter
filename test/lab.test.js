'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const api = require('../api');
const { snapshotDevice } = require('../snapshot');

test('Lab uses the saved key for discovery and never retries as owner', async t => {
  const requests = [];
  let ownerRequests = 0;
  let key = 'rejected';
  const device = {
    id: 'b567da31-e864-4787-95ea-f19a91abb187', name: 'Original', class: 'light',
    driverId: 'lamp', driverUri: 'homey:app:test', settingsObj: false, zone: null,
  };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    const data = body ? JSON.parse(body) : {};
    requests.push([req.method, req.url, req.headers.authorization, data]);
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization !== 'Bearer lab') {
      res.statusCode = 401;
      res.end('{"error":"denied"}');
    } else if (req.url.endsWith(device.id)) {
      if (req.method === 'PUT') {
        device.name = data.name;
      }
      res.end(JSON.stringify(device));
    } else if (req.method === 'GET') {
      res.statusCode = 404;
      res.end('{"error":"not_found"}');
    } else if (req.method === 'DELETE') {
      res.statusCode = 204;
      res.end();
    } else if (req.url.endsWith('/emit')) {
      res.end('[{"name":"Test","data":{"secret":"excluded"}}]');
    } else {
      res.end(JSON.stringify({ ...data, id: 'session', views: [{ id: 'list_devices' }] }));
    }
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
  });
  await assert.rejects(api.pairingProbe(), /401/);
  assert.equal(ownerRequests, 0);
  assert.equal(requests.length, 1);
  await assert.rejects(api.backupDevices(), /Devices permission.*401/);
  requests.pop();
  key = 'lab';
  const result = await api.pairingProbe();
  assert.equal(result.closed, true);
  assert.deepEqual(result.devices, ['Test']);
  const path = '/api/manager/drivers/pairsession';
  assert.deepEqual(requests.slice(1).map(row => row.slice(0, 3)), [
    ['POST', path, 'Bearer lab'],
    ['POST', `${path}/session/emit`, 'Bearer lab'],
    ['DELETE', `${path}/session`, 'Bearer lab'],
    ['GET', `${path}/session`, 'Bearer lab'],
  ]);
  assert.equal(requests[2][3].event, 'list_devices');
  const snapshot = await snapshotDevice({
    devices: { getDevices: async () => [{ ...device, name: 'Restored' }] },
    flow: { getFlows: async () => ({}), getAdvancedFlows: async () => ({}) },
  }, device.id);
  const body = { snapshot, targetId: device.id };
  const { previewId, before } = await api.previewRestore({ body });
  const confirmed = { ...body, previewId, before };
  await assert.rejects(api.applyRestore({ body: { ...confirmed, targetId: 'other' } }), /Preview/);
  snapshot.device.name = 'Changed';
  await assert.rejects(api.applyRestore({ body: confirmed }), /Preview/);
  snapshot.device.name = 'Restored';
  assert.equal((await api.applyRestore({ body: confirmed })).name, 'Restored');
  assert.equal(requests.filter(([method]) => method === 'PUT').length, 1);
});
