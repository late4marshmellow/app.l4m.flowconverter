'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const lab = require('../api');

test('Lab pairs with the saved driver and confirms hardware before restoring settings and an Advanced Flow', async t => {
  const driver = {
    id: 'homey:app:test.original:sensor', ownerUri: 'homey:app:test.original', ready: true,
    pair: true, connectivity: ['zigbee'], userPath: '/pair/vdevice/virtualdriverzigbee/',
  };
  const source = {
    id: randomUUID(), name: 'Indoor', zone: randomUUID(), class: 'sensor',
    driverId: driver.id, driverUri: driver.ownerUri, flags: ['zigbee'],
    settings: { zb_ieee_address: '0011223344556677', zb_product_id: 'Sensor', zb_manufacturer_name: 'Example', offset: 2 },
  };
  const target = { ...source, id: randomUUID(), name: 'New', settings: { ...source.settings, offset: 0 } };
  const flow = { id: randomUUID(), name: 'Temp', cards: { start: { type: 'trigger', id: `homey:device:${source.id}:changed` } } };
  const session = {
    id: randomUUID(), type: 'pair', driverId: 'homey:virtualdriverzigbee:driver', views: [{ id: 'add_node' }],
    zigbee: {
      driverName: 'Climate',
      manufacturerName: ['Example'],
      productId: ['Sensor'],
      learnmode: { instruction: { en: 'Hold the button.', nl: 'Houd de knop ingedrukt.' }, image: '/drivers/sensor/assets/learnmode.svg' },
    },
  };
  let inventory = [source];
  const calls = [];
  const writes = [];
  const replies = {
    'GET drivers/driver': () => ({ [driver.id]: driver }),
    'GET devices/device/': () => Object.fromEntries(inventory.map(d => [d.id, d])),
    [`GET devices/device/${target.id}`]: () => target,
    'GET flow/flowcardtrigger': () => [{ id: `homey:device:${target.id}:changed` }],
    'GET flow/flow': () => ({}),
    'GET flow/advancedflow': () => ({ [flow.id]: flow }),
    [`GET flow/advancedflow/${flow.id}`]: () => flow,
    'POST drivers/pairsession': () => session,
    [`POST drivers/pairsession/${session.id}/emit`]: () => ({}),
    [`DELETE drivers/pairsession/${session.id}`]: () => ({}),
    [`PUT devices/device/${target.id}`]: body => Object.assign(target, body),
    [`PUT devices/device/${target.id}/settings`]: body => Object.assign(target.settings, body),
    [`PUT flow/advancedflow/${flow.id}`]: body => Object.assign(flow, body),
  };
  for (const device of [source, target]) {
    replies[`GET devices/device/${device.id}/settings_obj`] = () => [{ id: 'offset', type: 'number' }];
  }
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) {
      text += chunk;
    }
    const body = text ? JSON.parse(text) : {};
    const route = `${req.method} ${req.url.slice('/api/manager/'.length)}`;
    calls.push({ route, body, auth: req.headers.authorization });
    if (req.method === 'PUT') {
      writes.push(route);
    }
    res.setHeader('Content-Type', 'application/json');
    if (!replies[route]) {
      res.statusCode = 404;
      res.end('{"error":"not_found"}');
      return;
    }
    res.end(JSON.stringify(replies[route](body)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await lab.closeZigbee();
    server.close();
  });
  const settings = new Map();
  lab.setApp({
    homey: {
      settings, setTimeout, clearTimeout, i18n: { getLanguage: () => 'nl' },
      api: { getLocalUrl: () => `http://127.0.0.1:${server.address().port}` },
    },
    _withDecryptedToken: callback => callback('test-key'),
  });
  const snapshot = await lab.backupDevice({ query: { id: source.id } });
  assert.ok(!JSON.stringify(snapshot).includes(source.settings.zb_ieee_address));
  const body = { snapshot, targetId: target.id, repairFlows: true };
  assert.equal((await lab.zigbeeStart({ body })).status, 'matched');
  assert.equal(calls.some(c => c.route.startsWith('POST')), false);
  inventory = [];
  assert.equal((await lab.zigbeeCheck({ body })).canStart, true);
  const started = await lab.zigbeeStart({ body });
  assert.equal(started.status, 'waiting');
  assert.deepEqual(started.guide, {
    instruction: 'Houd de knop ingedrukt.',
    image: '/app/test.original/drivers/sensor/assets/learnmode.svg',
  });
  assert.notEqual(started.sessionId, session.id);
  assert.equal(calls.find(c => c.route === 'POST drivers/pairsession').body.driverId, driver.id);
  assert.equal(calls.find(c => c.route.endsWith('/emit')).body.event, 'options');
  inventory = [target];
  const found = await lab.zigbeeStatus({ body: { sessionId: started.sessionId } });
  assert.equal(found.targetId, target.id);
  flow.cards.start.args = { token: `homey:device:${source.id}|measure_temperature` };
  const blocked = await lab.previewRestore({ body });
  assert.equal(blocked.flowPlan.advancedFlows, 0);
  assert.equal(blocked.flowPlan.missingOrNoLongerReferencing, 0);
  assert.match(blocked.flowPlan.deferredReasons[flow.id], /Temp.*measure_temperature/);
  target.capabilities = ['measure_temperature'];
  await assert.rejects(lab.applyRestore({ body: { ...body, before: blocked.before, previewId: blocked.previewId } }), /Preview/);
  assert.deepEqual(writes, []);
  const plan = await lab.previewRestore({ body });
  assert.equal(plan.flowPlan.advancedFlows, 1);
  const confirmed = { ...body, before: plan.before, previewId: plan.previewId };
  target.driverId = 'homey:app:other:sensor';
  await assert.rejects(lab.applyRestore({ body: confirmed }), /Zigbee/);
  target.driverId = source.driverId;
  target.settings.zb_ieee_address = 'aaaaaaaaaaaaaaaa';
  await assert.rejects(lab.applyRestore({ body: confirmed }), /Zigbee/);
  assert.deepEqual(writes, []);
  target.settings.zb_ieee_address = source.settings.zb_ieee_address;
  const result = await lab.applyRestore({ body: confirmed });
  assert.equal(result.flowResult.updated, 1);
  assert.equal(flow.cards.start.id, `homey:device:${target.id}:changed`);
  assert.equal(target.name, source.name);
  assert.equal(target.settings.offset, 2);
  assert.equal(writes.length, 3);
  assert.ok(calls.every(call => call.auth === 'Bearer test-key'));
});
