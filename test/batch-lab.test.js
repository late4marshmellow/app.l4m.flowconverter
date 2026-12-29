'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const lab = require('../api');

async function startLabFixture(t, routes, calls, password) {
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
    }
    const route = `${req.method} ${req.url.slice('/api/manager/'.length)}`;
    calls.push({ route, auth: req.headers.authorization, containsPassword: !!password && raw.includes(password) });
    const result = routes[route]?.(raw ? JSON.parse(raw) : {});
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = result === undefined ? 404 : 200;
    res.end(JSON.stringify(result ?? { error: 'not_found' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const settings = new Map();
  settings.getKeys = () => [...settings.keys()];
  settings.unset = key => settings.delete(key);
  const bind = () => lab.setApp({
    homey: { settings, api: { getLocalUrl: () => `http://127.0.0.1:${server.address().port}` } },
    _withDecryptedToken: callback => callback('test-key'),
  });
  bind();
  return { settings, bind };
}

test('batch routes recover a credential-paired device through the SDK and resume from saved progress', async t => {
  const password = 'synthetic-attempt-password';
  const ownerUri = 'homey:app:test.batch';
  const driverId = `${ownerUri}:switch`;
  const make = name => ({
    id: randomUUID(), name, driverId, driverUri: ownerUri, ownerUri, class: 'socket',
    settingsObj: false, capabilities: ['onoff'], zone: null, data: { id: name },
  });
  const [source, peer] = [make('Original switch'), make('Peer switch')];
  const targetId = randomUUID();
  const devices = new Map([source, peer].map(d => [d.id, d]));
  const flow = {
    id: randomUUID(), name: 'Both devices',
    cards: { first: { id: `homey:device:${source.id}:on` }, second: { id: `homey:device:${peer.id}:off` } },
  };
  const sessionId = randomUUID();
  const views = [
    { id: 'info' }, { id: 'start' },
    ...['login_credentials', 'list_devices', 'add_devices'].map(template => ({ id: template, template })),
  ];
  const calls = [];
  let sessionOpen = false;
  let authenticated = false;
  let flowWrites = 0;
  const routes = {
    'GET devices/device/': () => Object.fromEntries(devices),
    [`GET devices/device/${peer.id}`]: () => peer,
    [`GET devices/device/${targetId}`]: () => devices.get(targetId),
    'GET drivers/driver': () => ({ [driverId]: { id: driverId, ownerUri, pair: true, ready: true } }),
    'GET flow/flow': () => ({}),
    'GET flow/flowcardaction': () => [...devices.keys()].map(id => ({ id: `homey:device:${id}:on` })),
    'GET flow/advancedflow': () => ({ [flow.id]: flow }),
    [`GET flow/advancedflow/${flow.id}`]: () => flow,
    [`PUT flow/advancedflow/${flow.id}`]: body => {
      flowWrites++;
      return Object.assign(flow, body);
    },
    'POST drivers/pairsession': body => {
      sessionOpen = true;
      authenticated = false;
      return { ...body, id: sessionId, views };
    },
    [`GET drivers/pairsession/${sessionId}`]: () => sessionOpen ? { id: sessionId } : undefined,
    [`DELETE drivers/pairsession/${sessionId}`]: () => {
      sessionOpen = false;
      authenticated = false;
      return {};
    },
    [`POST drivers/pairsession/${sessionId}/emit`]: body => {
      if (body.event === 'login') {
        authenticated = body.data.password === password;
        return authenticated;
      }
      return authenticated ? [{ name: 'Discovered', data: source.data }] : [];
    },
    [`POST drivers/pairsession/${sessionId}/device`]: body => {
      const device = { ...source, ...body, id: targetId };
      if (authenticated) {
        devices.set(device.id, device);
      }
      return device;
    },
  };
  const { settings, bind } = await startLabFixture(t, routes, calls, password);
  const captured = await lab.batchCapture({ body: { ids: [source.id, peer.id] } });
  assert.equal(captured.summary.advancedFlows, 1);
  assert.equal(captured.summary.flows, 0);
  assert.ok(captured.summary.devices.every(device => device.settingsCount === 0 && !device.warnings.length));
  const { code } = await lab.batchExport({ body: { batch: captured.batch, password: 'transfer-password' } });
  const imported = await lab.batchImport({ body: { code, password: 'transfer-password' } });
  assert.equal(imported.summary.devices.length, 2);
  const opened = await lab.batchOpen({ body: { batch: imported.batch, name: 'Imported switches' } });
  assert.equal((await lab.batchLoad({ query: { id: opened.sessionId } })).backupName, 'Imported switches');
  devices.delete(source.id);
  const body = { sessionId: opened.sessionId, sourceId: source.id, targetId: 'pair' };
  const inspection = await lab.batchPairInspect({ body });
  assert.equal(inspection.status, 'credentials');
  assert.deepEqual(inspection.inspection.steps, views);
  assert.deepEqual(inspection.inspection.identityFields, ['id']);
  assert.match(inspection.inspection.reason, /standard sign-in and discovery after its opening screens/);
  body.fingerprint = inspection.fingerprint;
  const { confirmed } = await lab.batchPreview({ body });
  const credentials = { username: 'fixture', password };
  await assert.rejects(lab.batchApply({ body: { ...body, confirmed: 'stale', credentials } }), /Preview/);
  const rejected = { ...body, confirmed, credentials: { ...credentials, password: 'wrong' } };
  await assert.rejects(lab.batchApply({ body: rejected }), /Sign-in was unsuccessful/);
  assert.equal(sessionOpen, false);
  assert.equal(devices.has(targetId), false);
  await lab.batchApply({ body: { ...body, confirmed, credentials } });
  assert.equal(sessionOpen, false);
  assert.equal(calls.filter(call => call.containsPassword).length, 1);
  assert.ok(calls.every(call => call.auth === 'Bearer test-key'));
  assert.ok(!JSON.stringify([...settings]).includes(password));
  bind();
  const resumed = await lab.batchState({ query: { sessionId: body.sessionId } });
  assert.equal(resumed.rows.find(row => row.id === source.id).targetId, targetId);
  const deferred = await lab.batchFlowPreview({ body });
  assert.equal(deferred.ready, 0);
  assert.match(deferred.deferredReasons[flow.id], /Both devices.*Peer switch/);
  const peerBody = { sessionId: body.sessionId, sourceId: peer.id, targetId: peer.id };
  const peerPreview = await lab.batchPreview({ body: peerBody });
  await lab.batchApply({ body: { ...peerBody, confirmed: peerPreview.confirmed } });
  const flowPreview = await lab.batchFlowPreview({ body });
  assert.equal(flowPreview.ready, 1);
  const result = await lab.batchRepair({ body: { sessionId: body.sessionId, confirmed: flowPreview.confirmed } });
  assert.equal(result.flowResult.updated, 1);
  assert.equal(flowWrites, 1);
  assert.equal(flow.cards.first.id, `homey:device:${targetId}:on`);
  const other = await lab.batchSave({ body: { batch: imported.batch, name: 'Switch backup' } });
  assert.equal(other.backupName, 'Switch backup');
  const homeyCalls = calls.length;
  assert.deepEqual(await lab.batchDelete({ body: { id: opened.sessionId } }), { removed: true });
  assert.deepEqual((await lab.batchList()).map(({ id, backupName }) => ({ id, backupName })), [other]);
  await assert.rejects(lab.batchState({ query: { sessionId: opened.sessionId } }), /Backup not found/);
  assert.equal(calls.length, homeyCalls);
});

test('Z-Wave handoff verifies secure inclusion evidence through the Lab API before restoration', async t => {
  const ownerUri = 'homey:app:test.zwave';
  const driverId = `${ownerUri}:switch`;
  const original = {
    id: randomUUID(), name: 'Secure switch', driverId, driverUri: ownerUri, class: 'socket',
    flags: ['zwave'], capabilities: ['onoff'], zone: null,
    settings: {
      zw_node_id: '12', zw_manufacturer_id: '45', zw_product_type_id: '4', zw_product_id: '33',
      zw_secure: 'Authenticated', delay: 5,
    },
  };
  const replacement = { ...original, id: randomUUID(), name: 'New switch', settings: { ...original.settings, delay: 1, zw_node_id: '19' } };
  const schema = [{ id: 'zw_secure', type: 'label' }, { id: 'delay', type: 'number' }];
  const calls = [];
  const sessionId = randomUUID();
  const devices = new Map([[original.id, original]]);
  const flow = { id: randomUUID(), name: 'Switch routine', cards: { start: { id: `homey:device:${original.id}:on` } } };
  let open = false;
  const routes = {
    'GET devices/device/': () => Object.fromEntries(devices),
    [`GET devices/device/${original.id}/settings_obj`]: () => schema,
    [`GET devices/device/${replacement.id}/settings_obj`]: () => schema,
    [`GET devices/device/${replacement.id}`]: () => devices.get(replacement.id),
    [`PUT devices/device/${replacement.id}`]: body => Object.assign(replacement, body),
    [`PUT devices/device/${replacement.id}/settings`]: body => {
      assert.deepEqual(body, { delay: 5 });
      return Object.assign(replacement.settings, body);
    },
    'GET drivers/driver': () => ({ [driverId]: {
      id: driverId, ownerUri, pair: true, ready: true, connectivity: ['zwave'], userPath: '/pair/vdevice/virtualdriverzwave/',
    } }),
    'POST drivers/pairsession': body => {
      assert.equal(body.driverId, driverId);
      open = true;
      return {
        ...body, id: sessionId, driverId: 'homey:virtualdriverzwave:driver', views: [{ id: 'add_node' }],
        zwave: { manufacturerId: 45, productTypeId: 4, productId: [33], security: ['private-fixture-options'] },
      };
    },
    [`GET drivers/pairsession/${sessionId}`]: () => open ? { id: sessionId } : undefined,
    [`DELETE drivers/pairsession/${sessionId}`]: () => {
      open = false;
      return {};
    },
    'GET flow/flow': () => ({}),
    'GET flow/flowcardaction': () => [...devices.keys()].map(id => ({ id: `homey:device:${id}:on` })),
    'GET flow/advancedflow': () => ({ [flow.id]: flow }),
    [`GET flow/advancedflow/${flow.id}`]: () => flow,
    [`PUT flow/advancedflow/${flow.id}`]: body => Object.assign(flow, body),
  };
  await startLabFixture(t, routes, calls);
  const captured = await lab.batchCapture({ body: { ids: [original.id] } });
  devices.delete(original.id);
  const state = await lab.batchOpen({ body: { batch: captured.batch } });
  const body = { sessionId: state.sessionId, sourceId: original.id, targetId: replacement.id };
  assert.match(state.rows[0].zwaveGuide.steps.join(' '), /Authenticated/);
  const inspected = await lab.batchPairInspect({ body });
  assert.equal(inspected.status, 'native');
  assert.equal(inspected.canCreate, false);
  assert.equal(open, false);
  assert.doesNotMatch(JSON.stringify(inspected), /private-fixture-options/);
  assert.ok(!calls.some(call => /\/emit|\/device$/.test(call.route)));
  devices.set(replacement.id, replacement);
  const preview = await lab.batchPreview({ body });
  replacement.settings.zw_secure = 'Unauthenticated';
  await assert.rejects(lab.batchApply({ body: { ...body, confirmed: preview.confirmed } }), /Authenticated or stronger/);
  assert.deepEqual(calls.filter(call => call.route.startsWith('PUT ')), []);
  replacement.settings.zw_secure = 'Authenticated';
  await lab.batchApply({ body: { ...body, confirmed: preview.confirmed } });
  assert.equal(replacement.settings.zw_node_id, '19');
  const flows = await lab.batchFlowPreview({ body });
  assert.equal(flows.ready, 1);
  const result = await lab.batchRepair({ body: { sessionId: state.sessionId, confirmed: flows.confirmed } });
  assert.equal(result.flowResult.updated, 1);
  assert.equal(flow.cards.start.id, `homey:device:${replacement.id}:on`);
});
