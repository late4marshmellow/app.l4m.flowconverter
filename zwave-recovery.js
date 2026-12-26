'use strict';

const { createHash } = require('node:crypto');
const { driverId } = require('./zigbee-identity');

const modelKeys = ['zw_manufacturer_id', 'zw_product_type_id', 'zw_product_id'];
const technology = 'zw_protocol';
const securityKey = 'zw_security_level';
const securityLevels = ['S0', 'Unauthenticated', 'Authenticated', 'Access'];
const sharedDriver = 'homey:virtualdriverzwave:driver';
const request = { $cache: false, $socket: false, $timeout: 5000 };
const sessionFields = ['manufacturerId', 'productTypeId', 'productId'];

function isZwave(device, driver) {
  const markers = [technology, 'zw_node_id', ...modelKeys];
  return driverId(device) === sharedDriver
    || [device?.flags, device?.connectivity, driver?.connectivity].some(values => Array.isArray(values)
      && values.some(value => /^z-?wave$/i.test(value)))
    || markers.some(key => Object.hasOwn(device?.settings || {}, key))
    || [device?.settingsSchema, device?.matchCandidates].some(items => Array.isArray(items)
      && items.some(item => markers.includes(item?.key ?? item?.id)));
}

function blockedSetting(id, device) {
  if (/^(zw_|zwave_|z-wave_)|^(pin|dsk|security_pin|inclusion_pin)$/i.test(id)) {
    return true;
  }
  const topology = /associat|node.?id|home.?id|network|route|neighbou?r|controller/i;
  const inclusion = /security|secure|inclusion|exclusion|dsk|provision|(?:^|_)pin/i;
  return isZwave(device) && (topology.test(id) || inclusion.test(id));
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function securityLevel(device) {
  const label = typeof device.settings?.zw_secure === 'string' ? device.settings.zw_secure.trim().toLowerCase() : '';
  return securityLevels.findIndex(level => level.toLowerCase() === label);
}

function savedSecurity(device) {
  const recorded = device.matchCandidates?.filter(item => item.key === securityKey) || [];
  if (recorded.length > 1) {
    throw new Error('The saved Z-Wave security level is ambiguous. Check the original device in Homey.');
  }
  return recorded.length
    ? securityLevels.findIndex(level => hash(level) === recorded[0].sha256)
    : securityLevel(device);
}

function modelHash(raw) {
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    return null;
  }
  const value = String(raw).trim();
  return /^(?:0x[a-f0-9]{1,4}|[0-9]{1,5})$/i.test(value) && Number(value) <= 65535 ? hash(String(Number(value))) : null;
}

function candidates(device, driver) {
  if (!isZwave(device, driver)) {
    return [];
  }
  const result = [{ key: technology, sha256: hash('zwave') }];
  const security = securityLevel(device);
  if (security >= 0) {
    result.push({ key: securityKey, sha256: hash(securityLevels[security]) });
  }
  for (const key of modelKeys) {
    const sha256 = modelHash(device.settings?.[key]);
    if (sha256) {
      result.push({ key, sha256 });
    }
  }
  return result;
}

async function inspect(api, source, closePairingSession) {
  const driver = driverId(source);
  const response = (status, message) => ({ status, driverId: driver, message, canCreate: false });
  let session;
  try {
    const drivers = Object.values(await api.drivers.getDrivers(request));
    const original = drivers.find(item => item.id === driver || `${item.ownerUri || item.uri}:${item.id}` === driver);
    if (!original?.ready || !original.pair || original.deprecated || !isZwave({}, original)
      || original.userPath !== '/pair/vdevice/virtualdriverzwave/') {
      return response('unavailable', 'Install or enable the original driver before including this device in Homey.');
    }
    const pairsession = { type: 'pair', driverId: driver };
    if (source.zone) {
      pairsession.zoneId = source.zone;
    }
    session = await api.drivers.createPairSession({ ...request, pairsession });
    if (typeof session?.id !== 'string' || !session.id) {
      return response('unconfirmed', 'Homey did not confirm the inspection session. Check Homey before starting inclusion.');
    }
  } catch (error) {
    return error?.statusCode === 409
      ? response('busy', 'Finish the active pairing session before checking this driver.')
      : response('unconfirmed', 'Could not confirm the Z-Wave inspection. Check Homey before starting inclusion.');
  }
  let outcome;
  try {
    const matchesView = session.type === 'pair' && [sharedDriver, driver].includes(driverId(session))
      && session.views?.some(view => view.id === 'add_node');
    const matchesModel = modelKeys.every((key, index) => {
      const expected = (source.matchCandidates || []).filter(item => item.key === key);
      const offered = [session.zwave?.[sessionFields[index]]].flat(Infinity).map(modelHash).filter(Boolean);
      return !expected.length || (expected.length === 1 && offered.includes(expected[0].sha256));
    });
    outcome = !matchesView || !matchesModel
      ? response('mismatch', 'The session did not confirm the saved Z-Wave model. Check the original app and model in Homey.')
      : response('native', 'The original driver opened the Z-Wave wizard. Follow the inclusion and security prompts in Homey.');
  } finally {
    if (!(await closePairingSession(api.drivers, session.id))) {
      outcome = response('unconfirmed', 'The inspection session may still be open. Check Homey before starting inclusion.');
    }
  }
  return outcome;
}

function guide(source, driver) {
  if (!isZwave(source, driver)) {
    return null;
  }
  const security = savedSecurity(source);
  const securityInstruction = security >= 0
    ? `The original used ${securityLevels[security]} security. Keep that level or stronger during inclusion.`
    : 'Confirm the required security level in Homey before continuing.';
  return {
    driverId: driverId(source),
    manualSelection: true,
    steps: [
      'If the original device tile remains, check its Maintenance menu for Repair before adding another device.',
      'For a missing device, open Add Device in Homey and select the original app and model. Follow the inclusion instructions there.',
      `Enter any requested security PIN or scan the device QR code only in Homey. ${securityInstruction}`,
      'Refresh devices here and identify the physical device and endpoint yourself. A model match or reused node ID cannot identify it.',
      'Select the target and review the restore preview. Check associations separately in Homey.',
    ],
  };
}

function assertTarget(source, target) {
  if (!isZwave(source) && !isZwave(target)) {
    return false;
  }
  const driver = driverId(source);
  if (!driver || driver !== driverId(target) || !source.class || source.class !== target.class) {
    throw new Error('Select a Z-Wave target with the original driver and class.');
  }
  const required = savedSecurity(source);
  if (required >= 0 && securityLevel(target) < required) {
    const level = securityLevels[required];
    throw new Error(`Homey did not confirm ${level} or stronger Z-Wave security. Check the replacement’s inclusion in Homey.`);
  }
  const current = candidates(target);
  const legacy = candidates(source);
  for (const key of modelKeys) {
    const saved = source.matchCandidates?.filter(item => item.key === key) || [];
    const expected = saved.length ? saved : legacy.filter(item => item.key === key);
    if (expected.length && (expected.length !== 1 || expected[0].sha256 !== current.find(item => item.key === key)?.sha256)) {
      throw new Error('The Z-Wave model does not match or could not be verified. Check the selected device in Homey.');
    }
  }
  return true;
}

module.exports = { isZwave, blockedSetting, candidates, guide, assertTarget, inspect };
