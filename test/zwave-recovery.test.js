'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isZwave, blockedSetting, candidates, guide, assertTarget, inspect } = require('../zwave-recovery');

const driver = { driverUri: 'homey:app:test.example', driverId: 'door', class: 'sensor' };
const settings = { zw_node_id: '15', zw_manufacturer_id: '271', zw_product_type_id: 3074, zw_product_id: '4099' };
const original = { ...driver, settings };
const source = { ...driver, matchCandidates: candidates(original) };

test('inspects and closes the original Z-Wave wizard without sending pairing events or returning security data', async () => {
  const id = guide(source).driverId;
  const calls = [];
  const handlers = {
    getDrivers: async () => [{
      id, ready: true, pair: true, connectivity: ['zwave'], userPath: '/pair/vdevice/virtualdriverzwave/',
    }],
    createPairSession: async ({ pairsession }) => {
      calls.push(pairsession);
      return {
        id: 'session', type: 'pair', driverId: 'homey:virtualdriverzwave:driver', views: [{ id: 'add_node' }],
        zwave: { manufacturerId: '0x010f', productTypeId: [3074], productId: 4099, security: ['private security info'] },
      };
    },
  };
  const api = { drivers: handlers };
  const close = async (manager, session) => {
    assert.equal(manager, handlers);
    assert.equal(session, 'session');
    calls.push('closed');
    return true;
  };
  const result = await inspect(api, source, close);
  assert.equal(result.status, 'native');
  assert.equal(result.canCreate, false);
  assert.doesNotMatch(JSON.stringify(result), /private security info/);
  assert.deepEqual(calls, [{ type: 'pair', driverId: id }, 'closed']);
  assert.equal((await inspect(api, source, async () => false)).status, 'unconfirmed');
  const mismatch = { ...source, matchCandidates: candidates({ ...original, settings: { ...settings, zw_product_id: 42 } }) };
  assert.equal((await inspect(api, mismatch, close)).status, 'mismatch');
});

test('uses known protocol metadata and offers only manual secure inclusion in Homey', () => {
  assert.equal(isZwave({ flags: ['zwave'] }), true);
  assert.equal(isZwave({ driverId: 'homey:virtualdriverzwave:driver' }), true);
  assert.equal(isZwave({ settingsSchema: [{ id: 'zw_node_id' }] }), true);
  assert.equal(isZwave({ matchCandidates: candidates(driver, { connectivity: ['z-wave'] }) }), true);
  assert.equal(guide({ ...driver, settings: { nodeId: 15, zb_product_id: 'door' } }), null);
  const guidance = guide(source);
  assert.equal(guidance.driverId, 'homey:app:test.example:door');
  assert.equal(guidance.manualSelection, true);
  assert.match(guidance.steps.join(' '), /security PIN .*only in Homey/);
  assert.equal(assertTarget(driver, driver), false);
});

test('accepts changed node numbers and equivalent model numbers but refuses mismatched or incomplete models', () => {
  const target = {
    class: driver.class, driverId: 'homey:app:test.example:door',
    settings: { ...settings, zw_node_id: '29', zw_manufacturer_id: '0x010f', zw_product_id: 4099 },
  };
  assert.deepEqual(candidates(target), source.matchCandidates);
  assert.equal(assertTarget(source, target), true);
  assert.throws(() => assertTarget(source, { ...original, driverId: 'another' }), /driver/);
  assert.throws(() => assertTarget(source, { ...original, class: 'light' }), /class/);
  for (const value of [null, '4098', '', false, '1024junk', 70000]) {
    assert.throws(() => assertTarget(source, { ...driver, settings: { ...settings, zw_product_id: value } }), /model/);
  }
  const duplicate = { ...source, matchCandidates: [...source.matchCandidates, source.matchCandidates.at(-1)] };
  assert.throws(() => assertTarget(duplicate, target), /model/);
});

test('preserves confirmed Z-Wave security and skips unknown security labels', () => {
  const secured = { ...original, settings: { ...settings, zw_secure: 'Authenticated' } };
  const saved = { ...source, matchCandidates: candidates(secured) };
  const replacement = label => ({ ...original, settings: { ...settings, zw_secure: label } });
  assert.equal(assertTarget(saved, secured), true);
  assert.equal(assertTarget(saved, replacement('Access')), true);
  for (const label of ['Unauthenticated', 'S0', '', 'manufacturer secret']) {
    assert.throws(() => assertTarget(saved, replacement(label)), /confirm Authenticated or stronger/);
  }
  assert.equal(assertTarget(source, replacement('Unauthenticated')), true);
  assert.match(guide(saved).steps.join(' '), /original used Authenticated/);
  assert.deepEqual(candidates(replacement('manufacturer secret')), source.matchCandidates);
  assert.equal(blockedSetting('zw_secure', secured), true);
});

test('never includes node numbers or credentials in matching data and blocks topology restoration', () => {
  const privateSettings = { ...settings, dsk: 'secret', zw_security: 'secret', association_group_1: '15,17' };
  assert.deepEqual(candidates({ settings: privateSettings }), source.matchCandidates);
  assert.doesNotMatch(JSON.stringify(guide({ settings: privateSettings })), /secret/);
  for (const id of [...Object.keys(privateSettings), 'nodeId', 'network_key', 'groupAssociation', 'pin', 'secure_inclusion']) {
    assert.equal(blockedSetting(id, original), true, id);
  }
  assert.equal(blockedSetting('report_interval', original), false);
  assert.equal(blockedSetting('controller', driver), false);
});
