'use strict';

const { snapshotDevice } = require('./snapshot');
const store = require('./snapshot-store');
const { driverId } = require('./zigbee-identity');

const format = 'flowconverter-batch';
const maxDevices = 512;
const maxBytes = 4 * 1024 * 1024;
const uuidPattern = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const uuid = new RegExp(`^${uuidPattern}$`, 'i');
const groupDriver = 'homey:virtualdrivergroup:driver';

function validId(value) {
  return typeof value === 'string' && uuid.test(value);
}

function idList(ids) {
  return Array.isArray(ids) && ids.length <= maxDevices && Object.keys(ids).length === ids.length
    && ids.every(validId) && new Set(ids.map(id => id.toLowerCase())).size === ids.length;
}

function exactKeys(value, keys) {
  return value != null && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validate(value) {
  if (!exactKeys(value, ['format', 'version', 'createdAt', 'devices']) || value.format !== format || value.version !== 1
    || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))
    || new Date(value.createdAt).toISOString() !== value.createdAt || !Array.isArray(value.devices)
    || !value.devices.length || value.devices.length > maxDevices) {
    throw new Error('Expected a batch backup containing 1 to 512 devices.');
  }
  const seen = new Set();
  const batch = { format, version: 1, createdAt: value.createdAt, devices: [] };
  let bytes = Buffer.byteLength(JSON.stringify(batch));
  for (const item of value.devices) {
    const group = item?.dependencyKind === 'homey-group';
    const keys = group ? ['snapshot', 'dependencies', 'dependencyKind'] : ['snapshot', 'dependencies'];
    if (!exactKeys(item, keys) || !idList(item.dependencies) || item.snapshot?.format !== 'flowconverter-device-diagnostic') {
      throw new Error('Invalid batch entry.');
    }
    const snapshot = store.validate(item.snapshot);
    const id = snapshot.device.id.toLowerCase();
    const dependencies = item.dependencies.map(key => key.toLowerCase());
    if (seen.has(id) || dependencies.includes(id)) {
      throw new Error('Duplicate device or self-reference in the batch.');
    }
    if (group && (driverId(snapshot.device) !== groupDriver || !dependencies.length)) {
      throw new Error('Invalid Homey group membership.');
    }
    seen.add(id);
    const entry = { snapshot, dependencies };
    if (group) {
      entry.dependencyKind = 'homey-group';
    }
    bytes += Buffer.byteLength(JSON.stringify(entry)) + Number(batch.devices.length > 0);
    if (bytes > maxBytes) {
      throw new Error('Batch exceeds 4 MiB. Select fewer devices.');
    }
    batch.devices.push(entry);
  }
  return batch;
}

function dependenciesOf(device) {
  const sources = [device, device.group, device.data, device.settings];
  const group = driverId(device) === groupDriver;
  const lists = sources.map(source => source?.deviceIds).filter(value => value != null);
  if (group) {
    const [members] = lists;
    if (members?.length && lists.every(ids => idList(ids) && ids.length === members.length && ids.every(id => members.includes(id)))
      && !members.includes(device.id)) {
      return { dependencies: members, dependencyKind: 'homey-group' };
    }
    return { dependencies: [] };
  }
  const refs = lists.filter(Array.isArray).flat();
  for (const source of sources) {
    refs.push(source?.parentDeviceId, source?.sourceDeviceId, source?.targetDeviceId, source?.linkedDeviceId);
  }
  const dependencies = new Set(refs.filter(validId).map(id => id.toLowerCase()));
  dependencies.delete(device.id.toLowerCase());
  return { dependencies: [...dependencies] };
}

async function flowIndex(read) {
  try {
    const byDevice = new Map();
    const pattern = new RegExp(uuidPattern, 'g');
    for (const flow of Object.values(await read())) {
      const matches = JSON.stringify(flow).toLowerCase().match(pattern);
      for (const id of new Set(matches)) {
        if (!byDevice.has(id)) {
          byDevice.set(id, []);
        }
        byDevice.get(id).push(flow);
      }
    }
    return id => byDevice.get(id.toLowerCase()) || [];
  } catch {
    return () => {
      throw new Error('Could not read the Flow inventory.');
    };
  }
}

async function capture(api, ids, includeDependencies = false) {
  if (!idList(ids) || !ids.length || typeof includeDependencies !== 'boolean') {
    throw new Error('Select 1 to 512 distinct devices.');
  }
  let inventory;
  try {
    const devices = Object.values(await api.devices.getDevices({ $cache: false }));
    inventory = new Map(devices.map(device => [device.id.toLowerCase(), device]));
  } catch {
    throw new Error('Could not load devices. Check Devices access.');
  }
  const selected = new Map();
  const pending = new Set(ids.map(id => id.toLowerCase()));
  for (const key of pending) {
    const device = inventory.get(key);
    if (!device) {
      throw new Error('A selected device is missing. Refresh the device list.');
    }
    const links = dependenciesOf(device);
    selected.set(device, links);
    if (includeDependencies) {
      for (const id of links.dependencies) {
        if (inventory.has(id.toLowerCase())) {
          pending.add(id.toLowerCase());
        }
      }
      if (pending.size > maxDevices) {
        throw new Error('Including dependencies exceeds 512 devices. Select fewer devices.');
      }
    }
  }
  const [flows, advanced] = await Promise.all([
    flowIndex(() => api.flow.getFlows({ $cache: false })),
    flowIndex(() => api.flow.getAdvancedFlows({ $cache: false })),
  ]);
  const batch = { format, version: 1, createdAt: new Date().toISOString(), devices: [] };
  const entries = [...selected];
  for (let index = 0; index < entries.length; index += 6) {
    const rows = await Promise.all(entries.slice(index, index + 6).map(async ([device, links]) => {
      const snapshot = await snapshotDevice(api, device.id, { device, flows, advanced });
      return { snapshot, ...links };
    }));
    batch.devices.push(...rows);
  }
  return validate(batch);
}

module.exports = { capture, validate, dependenciesOf };
