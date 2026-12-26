'use strict';

const { createCipheriv, createDecipheriv, randomBytes, randomUUID } = require('node:crypto');
const { supportedSettings } = require('./snapshot');

const prefix = 'diagnostic_snapshot_';
const maxSnapshots = 50;
const maxBytes = 64 * 1024;
const writing = new WeakSet();
const creatingKey = new WeakMap();
const keyName = '_snapshot_key_v1';
const sealedFormat = 'flowconverter-sealed-v1';

const matches = pattern => value => typeof value === 'string' && pattern.test(value);
const uuid = matches(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
const identifier = matches(/^[a-z0-9_][a-z0-9_.-]{0,95}$/i);
const text = value => typeof value === 'string' && value.length <= 512 && value.trim().length > 0;
const nullable = check => value => value === null || check(value);
const array = (check, limit) => value => Array.isArray(value) && value.length <= limit
  && Object.keys(value).length === value.length && value.every(check);

function record(fields) {
  const keys = Object.keys(fields);
  return value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key) && fields[key](value[key]));
}

const flowList = nullable(array(record({ id: uuid, name: text }), 1024));
const metadata = nullable(value => typeof value === 'string' && value.length <= 512);
const diagnostic = version => record({
  format: value => value === 'flowconverter-device-diagnostic',
  version: value => value === version,
  createdAt: value => text(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
  device: record({
    id: uuid,
    name: text,
    driverId: metadata,
    driverUri: metadata,
    zone: nullable(uuid),
    class: metadata,
    virtualClass: metadata,
    iconOverride: metadata,
    uiIndicator: metadata,
    capabilities: array(identifier, 512),
    settingsSchema: nullable(array(record({ id: identifier, type: identifier }), 512)),
    ...(version === 2 ? { settings: value => value != null && Object.getPrototypeOf(value) === Object.prototype } : {}),
    dataKeys: array(identifier, 512),
    matchCandidates: array(record({ key: identifier, sha256: matches(/^[a-f0-9]{64}$/) }), 64),
  }),
  flows: flowList,
  advancedFlows: flowList,
  warnings: array(matches(/^(Settings|Flows|Advanced Flows) (could not be read|returned no data)\.$/), 3),
});

const versionOne = diagnostic(1);
const versionTwo = diagnostic(2);

function validSettings(device) {
  const keys = Object.keys(device.settings);
  const eligible = supportedSettings(device, device.settingsSchema, { validateLegacy: true });
  return keys.every(key => Object.hasOwn(eligible, key));
}

function validate(snapshot) {
  if (!versionOne(snapshot) && !(versionTwo(snapshot) && validSettings(snapshot.device))) {
    throw new Error('Expected a complete Flow Converter device diagnostic file in version 1 or 2 format.');
  }
  const json = JSON.stringify(snapshot);
  if (Buffer.byteLength(json) > maxBytes) {
    throw new Error('Snapshot exceeds the 64 KiB limit.');
  }
  return JSON.parse(json);
}

function readKey(settings) {
  const hex = settings.get(keyName);
  if (typeof hex !== 'string' || !/^[a-f0-9]{64}$/.test(hex)) {
    throw new Error('Snapshot key unavailable.');
  }
  return Buffer.from(hex, 'hex');
}

async function ensureKey(settings) {
  if (!creatingKey.has(settings) && settings.get(keyName) == null) {
    const creation = Promise.resolve().then(() => settings.set(keyName, randomBytes(32).toString('hex')))
      .finally(() => creatingKey.delete(settings));
    creatingKey.set(settings, creation);
  }
  await creatingKey.get(settings);
  return readKey(settings);
}

async function seal(settings, snapshot, validateValue = validate) {
  const json = JSON.stringify(validateValue(snapshot));
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await ensureKey(settings), iv);
  const bytes = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
  return {
    format: sealedFormat,
    iv: iv.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
    ciphertext: bytes.toString('base64url'),
  };
}

const sealed = limit => record({
  format: value => value === sealedFormat,
  iv: matches(/^[a-f0-9]{24}$/),
  tag: matches(/^[a-f0-9]{32}$/),
  ciphertext: value => typeof value === 'string' && value.length <= Math.ceil(limit * 4 / 3) && /^[\w-]+$/.test(value),
});

function unseal(settings, envelope, validateValue = validate, limit = maxBytes) {
  if (!sealed(limit)(envelope)) {
    throw new Error('Invalid sealed snapshot.');
  }
  try {
    const bytes = Buffer.from(envelope.ciphertext, 'base64url');
    if (bytes.toString('base64url') !== envelope.ciphertext) {
      throw new Error('Invalid encoding.');
    }
    const decipher = createDecipheriv('aes-256-gcm', readKey(settings), Buffer.from(envelope.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'hex'));
    const plaintext = Buffer.concat([decipher.update(bytes), decipher.final()]);
    return validateValue(JSON.parse(plaintext.toString('utf8')));
  } catch {
    throw new Error('Cannot open this snapshot. It may be damaged or belong to another installation.');
  }
}

function storageKey(id) {
  if (!uuid(id)) {
    throw new Error('Invalid snapshot ID.');
  }
  return `${prefix}${id}`;
}

function ids(settings) {
  return settings.getKeys().filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)).filter(uuid);
}

function load(settings, id) {
  const snapshot = settings.get(storageKey(id));
  if (snapshot == null) {
    throw new Error('Snapshot not found.');
  }
  return snapshot.version === 1 ? validate(snapshot) : unseal(settings, snapshot);
}

function list(settings) {
  return ids(settings).map(id => {
    try {
      const { device, createdAt } = load(settings, id);
      return { id, name: device.name, createdAt };
    } catch {
      return { id, name: 'Unreadable snapshot', createdAt: '' };
    }
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function save(settings, snapshot) {
  if (writing.has(settings)) {
    throw new Error('Another snapshot is being saved. Try again.');
  }
  const existing = ids(settings);
  if (existing.length >= maxSnapshots) {
    throw new Error(`Snapshot library full. Export and remove a snapshot before saving more than ${maxSnapshots}.`);
  }
  const id = randomUUID();
  if (existing.includes(id)) {
    throw new Error('Snapshot ID already exists. Try again.');
  }
  writing.add(settings);
  try {
    await settings.set(storageKey(id), await seal(settings, snapshot));
    return { id };
  } finally {
    writing.delete(settings);
  }
}

async function remove(settings, id) {
  const key = storageKey(id);
  if (!ids(settings).includes(id)) {
    throw new Error('Snapshot not found.');
  }
  await settings.unset(key);
  return { removed: true };
}

module.exports = { list, save, load, remove, validate, seal, unseal };
