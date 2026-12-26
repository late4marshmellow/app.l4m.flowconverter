'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fingerprint, candidates, savedFingerprint, driverId, match } = require('../zigbee-identity');
const { snapshotDevice } = require('../snapshot');
const { validate } = require('../snapshot-store');

const settings = {
  zb_ieee_address: '01:23:45:67:89:AB:CD:EF',
  zb_product_id: 'Widget-123',
  zb_manufacturer_name: 'Manufacturer ABC',
};
const device = {
  id: 'ffea3c62-ee69-4a00-911e-d2c8ed9ce078',
  name: 'Kitchen',
  class: 'light',
  driverUri: 'homey:app:test.example',
  driverId: 'bulb',
  settings,
};
const source = { ...device, settings: {}, matchCandidates: candidates(device) };
const target = { ...device, id: '60066b1a-9de9-4838-a093-760f922508ae', driverUri: null, driverId: 'homey:app:test.example:bulb' };

test('normalizes IEEE addresses and rejects placeholders, malformed octets and lossy numbers', () => {
  for (const zb_ieee_address of ['0x0123456789abcdef', ' 01-23-45-67-89-ab-cd-ef ', '0123456789ABCDEF']) {
    assert.equal(fingerprint({ settings: { zb_ieee_address } }), savedFingerprint(source));
  }
  for (const zb_ieee_address of [null, 123, '0x0000000000000000', 'ff:ff:ff:ff:ff:ff:ff:ff', '123', '01:23456789abcdef', 'x123456789abcdef']) {
    assert.equal(fingerprint({ settings: { zb_ieee_address } }), null);
  }
});

test('v2 captures identity hashes without exporting raw values as writable settings', async () => {
  const snapshot = await snapshotDevice({
    devices: {
      getDevices: async () => [device],
      getDeviceSettingsObj: async () => Object.keys(settings).map(id => ({ id, type: 'text' })),
    },
  }, device.id);
  assert.deepEqual(validate(snapshot).device.settings, {});
  assert.deepEqual(snapshot.device.matchCandidates.map(item => item.key), Object.keys(settings));
  for (const value of Object.values(settings)) {
    assert.ok(!JSON.stringify(snapshot).includes(value));
  }
  assert.ok(savedFingerprint(snapshot.device));
});

test('matches a unique physical device across normalized driver IDs without relying on flags or names', () => {
  assert.equal(driverId(source), driverId(target));
  assert.deepEqual(match(source, [device]), { status: 'matched', targetId: device.id });
  assert.deepEqual(match(source, [{ ...target, name: 'New' }]), { status: 'matched', targetId: target.id });
  assert.deepEqual(match(source, []), { status: 'missing' });
  assert.deepEqual(match(source, [device, target]), { status: 'ambiguous' });
  assert.deepEqual(match(source, [{ ...target, driverId: 'homey:app:other:bulb' }]), { status: 'wrong-driver' });
  assert.deepEqual(match(source, [{ ...target, class: 'socket' }]), { status: 'mismatch' });
  assert.deepEqual(match(source, [{ ...device, settings: {} }, target]), { status: 'mismatch' });
  for (const key of ['zb_product_id', 'zb_manufacturer_name']) {
    assert.deepEqual(match(source, [{ ...target, settings: { ...settings, [key]: 'other' } }]), { status: 'mismatch' });
  }
});

test('refuses missing or contradictory saved fingerprints', () => {
  for (const matchCandidates of [[], null, [{ key: 'zb_ieee_address', sha256: 'bad' }], [...candidates(device), ...candidates(device)]]) {
    assert.deepEqual(match({ ...source, matchCandidates }, [target]), { status: 'invalid' });
  }
});
