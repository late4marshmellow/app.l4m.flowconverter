'use strict';

const { createHash } = require('node:crypto');
const { captured } = require('./restore-flows');
const zigbee = require('./zigbee-identity');
const zwave = require('./zwave-recovery');

const identifier = /^[a-z0-9_][a-z0-9_.-]{0,95}$/i;
const candidateKey = /^(id|device_?id|uuid|serial(_?number)?|mac(_?address)?|ieee(_?addr(ess)?)?|eui64|zigbee_?id)$/i;
const technologyNames = new Map(Object.entries({
  zigbee: 'Zigbee',
  zwave: 'Z-Wave',
  matter: 'Matter',
  thread: 'Thread',
  ble: 'Bluetooth',
  bluetooth: 'Bluetooth',
  rf433: '433 MHz',
  rf868: '868 MHz',
  ir: 'Infrared',
  infrared: 'Infrared',
  lan: 'LAN',
  ethernet: 'Ethernet',
  wifi: 'Wi-Fi',
  cloud: 'Cloud',
  virtual: 'Virtual',
  software: 'Virtual',
}));

function metadata(value) {
  return typeof value === 'string' ? value : null;
}

function summary(item) {
  return { id: metadata(item.id), name: metadata(item.name) || item.id };
}

async function inventory(api) {
  try {
    return Object.values(await api.devices.getDevices());
  } catch (error) {
    const code = Number.isInteger(error?.statusCode) ? ` (HTTP ${error.statusCode})` : '';
    throw new Error(`Could not load devices. Check the Lab key and Devices permission.${code}`);
  }
}

function technologies(values) {
  return Array.isArray(values) ? values.flatMap(value => {
    const name = typeof value === 'string' && technologyNames.get(value.toLowerCase().replaceAll('-', ''));
    return name ? [name] : [];
  }) : [];
}

function appIdFromUri(uri) {
  return /^homey:app:([^:]+)(?::|$)/.exec(uri || '')?.[1];
}

function deviceTechnologies(device, driver, driverId) {
  const reported = new Set([...technologies(device.connectivity), ...technologies(device.flags)]);
  if (zigbee.fingerprint(device) || driverId === 'homey:virtualdriverzigbee:driver') {
    reported.add('Zigbee');
  }
  if (zwave.isZwave(device)) {
    reported.add('Z-Wave');
  }
  if (reported.size) {
    return [...reported].sort();
  }
  const declared = [...new Set(technologies(driver?.connectivity))].sort();
  if (declared.length) {
    return declared;
  }
  return [driverId?.startsWith('homey:virtualdriver') ? 'Virtual' : 'Unknown'];
}

async function listDevices(api) {
  const devices = await inventory(api);
  const options = { $cache: false, $socket: false, $timeout: 5000 };
  const [driverResult, appResult] = await Promise.all([
    Promise.resolve().then(() => api.drivers?.getDrivers(options)).catch(() => null),
    Promise.resolve().then(() => api.apps?.getApps(options)).catch(() => null),
  ]);
  const drivers = new Map(Object.values(driverResult || {}).map(driver => [
    zigbee.driverId({ driverId: driver.id, driverUri: driver.ownerUri }) || driver.id, driver,
  ]));
  const apps = new Map(Object.values(appResult || {}).map(app => [app.id, metadata(app.name) || metadata(app.name?.en)]));
  return devices.map(device => {
    const driverId = zigbee.driverId(device);
    const driver = drivers.get(driverId);
    const appId = appIdFromUri(driverId) || appIdFromUri(device.ownerUri)
      || appIdFromUri(driver?.ownerUri) || (!driverId && appIdFromUri(device.driverUri));
    const homey = driverId?.startsWith('homey:virtualdriver');
    return {
      ...summary(device),
      appId: appId || (homey ? 'homey' : ''),
      appName: appId ? apps.get(appId) || metadata(device.ownerName) || metadata(driver?.ownerName) || appId
        : (homey ? 'Homey' : 'Unknown app'),
      technologies: deviceTechnologies(device, driver, driverId),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

function identity(device) {
  const { data } = device;
  const dataKeys = Object.keys(data || {}).filter(key => identifier.test(key)).sort();
  if (zwave.isZwave(device)) {
    return { dataKeys, matchCandidates: zwave.candidates(device) };
  }
  const matchCandidates = zigbee.candidates(device);
  for (const key of dataKeys) {
    const value = data[key];
    if (candidateKey.test(key) && (typeof value === 'string' || Number.isSafeInteger(value)) && String(value).trim()) {
      matchCandidates.push({ key, sha256: createHash('sha256').update(String(value)).digest('hex') });
    }
  }
  return { dataKeys, matchCandidates };
}

function zigbeePower(device, capabilities = device.capabilities) {
  if (device.zigbeePower === 'mains' || device.zigbeePower === 'battery') {
    return device.zigbeePower;
  }
  if (metadata(device.settings?.zb_device_type)?.trim().toLowerCase() === 'router') {
    return 'mains';
  }
  const batteries = device.energy?.batteries;
  if (capabilities.some(name => /^(measure|alarm)_battery(?:\.|$)/i.test(name))
    || (Array.isArray(batteries) && batteries.some(battery => typeof battery === 'string' && battery.length))) {
    return 'battery';
  }
  return 'unknown';
}

function matchesSavedIdentity(source, candidate) {
  const saved = source.matchCandidates || [];
  if (!saved.length || new Set(saved.map(item => item.key)).size !== saved.length) {
    return false;
  }
  const { matchCandidates } = identity({ data: candidate.data });
  return saved.every(({ key, sha256 }) => matchCandidates.some(item => item.key === key && item.sha256 === sha256));
}

function schemaItems(schema, inheritedReadOnly = false) {
  const settings = [];
  for (const [key, item] of Object.entries(schema || {})) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const readonly = inheritedReadOnly || item.readonly || item.readOnly || item.disabled || item.writable === false;
    if (item.type === 'group' && item.children) {
      settings.push(...schemaItems(item.children, readonly));
      continue;
    }
    const id = item.id || (!Array.isArray(schema) && key);
    if (typeof id === 'string' && identifier.test(id) && typeof item.type === 'string' && identifier.test(item.type)) {
      settings.push({ ...item, id, readonly });
    }
  }
  return settings;
}

function deviceSchema(device, schema) {
  const items = schemaItems(schema);
  const camera = device.driverId === 'homey:virtualdrivervirtualipcamera:driver'
    || (device.driverUri === 'homey:virtualdrivervirtualipcamera' && device.driverId === 'driver');
  if (camera && !items.some(item => item.id === 'url')) {
    items.push({ id: 'url', type: 'text' });
  }
  return items;
}

function acceptsValue(item, value) {
  if (item.readonly || /^zb_(ieee_address|product_id|manufacturer_name)$/i.test(item.id) || Object.hasOwn(Object.prototype, item.id)
    || /^(prototype)$|password|passwd|passphrase|secret|token|credential|api[_-]?key|private[_-]?key/i.test(item.id)) {
    return false;
  }
  switch (item.type) {
    case 'checkbox':
      return typeof value === 'boolean';
    case 'slider':
    case 'number':
      return Number.isFinite(value) && value >= (item.min ?? -Infinity) && value <= (item.max ?? Infinity);
    case 'radio':
    case 'dropdown':
      return typeof value === 'string' && value.length <= 512
        && (!Array.isArray(item.values) || item.values.some(option => option?.id === value || option === value));
    case 'color':
    case 'url':
    case 'text':
    case 'textarea':
      return typeof value === 'string' && value.length <= 8192;
    default:
      return false;
  }
}

function supportedSettings(device, schema, { validateLegacy = false } = {}) {
  const values = device.settings || {};
  const settings = {};
  for (const item of deviceSchema(device, schema)) {
    if (!validateLegacy && (zwave.blockedSetting(item.id, device) || /^(zb_device_type|zb_receive_when_idle)$/i.test(item.id))) {
      continue;
    }
    if (Object.hasOwn(values, item.id) && acceptsValue(item, values[item.id])) {
      settings[item.id] = values[item.id];
    }
  }
  return settings;
}

function references(flows, id, advanced = false) {
  return Object.values(flows).filter(flow => captured(flow, id, advanced)).map(summary);
}

async function snapshotDevice(api, id, batch) {
  if (typeof id !== 'string' || !id) {
    throw new Error('Select a device.');
  }
  const device = batch ? batch.device : (await inventory(api)).find(item => item.id === id);
  if (!device || device.id !== id) {
    throw new Error('The selected device no longer exists.');
  }
  const warnings = [];
  async function inspect(section, read) {
    try {
      const data = await read();
      if (data && typeof data === 'object') {
        return data;
      }
    } catch {
      warnings.push(`${section} could not be read.`);
      return null;
    }
    warnings.push(`${section} returned no data.`);
    return null;
  }

  const [settings, flows, advancedFlows] = await Promise.all([
    device.settingsObj === false ? [] : inspect('Settings', () => api.devices.getDeviceSettingsObj({ id })),
    inspect('Flows', () => batch ? batch.flows(id) : api.flow.getFlows()),
    inspect('Advanced Flows', () => batch ? batch.advanced(id) : api.flow.getAdvancedFlows()),
  ]);
  const capabilities = [...new Set([...(device.capabilities || []), ...Object.keys(device.capabilitiesObj || {})])]
    .filter(key => typeof key === 'string' && identifier.test(key)).sort();
  const deviceIdentity = identity(device);
  const power = zigbee.savedFingerprint(deviceIdentity) ? zigbeePower(device, capabilities) : 'unknown';
  const schema = deviceSchema(device, settings);
  return {
    format: 'flowconverter-device-diagnostic',
    version: 2,
    createdAt: new Date().toISOString(),
    device: {
      ...summary(device),
      driverId: metadata(device.driverId),
      driverUri: metadata(device.ownerUri ?? device.driverUri),
      zone: metadata(device.zone),
      class: metadata(device.class),
      virtualClass: metadata(device.virtualClass),
      iconOverride: metadata(device.iconOverride),
      uiIndicator: metadata(device.uiIndicator),
      capabilities,
      ...(power === 'unknown' ? {} : { zigbeePower: power }),
      settingsSchema: settings || schema.length ? schema.map(item => ({ id: item.id, type: item.type })) : null,
      settings: supportedSettings(device, settings),
      ...deviceIdentity,
    },
    flows: flows && references(flows, id),
    advancedFlows: advancedFlows && references(advancedFlows, id, true),
    warnings,
  };
}

module.exports = { listDevices, snapshotDevice, supportedSettings, deviceSchema, identity, matchesSavedIdentity, zigbeePower };
