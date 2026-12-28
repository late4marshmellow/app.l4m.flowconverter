'use strict';

const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const cryptoStore = require('./snapshot-store');
const { validate } = require('./batch-backup');

const limit = 4 * 1024 * 1024;
const prefix = 'flowconverter_batch_';
const chunkSize = 48000;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function key(id) {
  if (typeof id !== 'string' || !uuid.test(id)) {
    throw new Error('Invalid backup ID.');
  }
  return `${prefix}${id}`;
}

function entry(settings, id) {
  const record = settings.get(key(id));
  if (!record || !Number.isInteger(record.parts) || record.parts < 1 || record.parts > 120) {
    throw new Error('Backup not found.');
  }
  if (!Number.isInteger(record.count) || record.count < 1 || record.count > 512
    || typeof record.createdAt !== 'string' || !Number.isFinite(Date.parse(record.createdAt))) {
    throw new Error('The backup metadata could not be read.');
  }
  return record;
}

function list(settings) {
  return settings.getKeys().flatMap(name => {
    const id = name.slice(prefix.length);
    if (name.startsWith(prefix) && uuid.test(id)) {
      try {
        const { count, createdAt, backupName } = entry(settings, id);
        return [{ id, count, createdAt, ...cryptoStore.backupNameFields(backupName, { ignoreInvalid: true }) }];
      } catch {
        return [{ id, count: null, createdAt: '', unreadable: true }];
      }
    }
    return [];
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function seal(settings, batch) {
  return cryptoStore.seal(settings, batch, validate);
}

function unseal(settings, batch) {
  return cryptoStore.unseal(settings, batch, validate, limit);
}

async function save(settings, batch, backupName) {
  const label = cryptoStore.backupNameFields(backupName);
  const clean = validate(batch);
  const id = randomUUID();
  const name = key(id);
  const { ciphertext, ...header } = await seal(settings, clean);
  const parts = Math.ceil(ciphertext.length / chunkSize);
  const saved = [];
  try {
    for (let index = 0; index < parts; index++) {
      const part = `${name}_${index}`;
      saved.push(part);
      const value = ciphertext.slice(index * chunkSize, (index + 1) * chunkSize);
      await settings.set(part, value);
      if (settings.get(part) !== value) {
        throw new Error('Backup part failed readback.');
      }
    }
    const metadata = { ...header, parts, count: clean.devices.length, createdAt: clean.createdAt, ...label };
    saved.push(name);
    await settings.set(name, metadata);
    if (!isDeepStrictEqual(settings.get(name), metadata)) {
      throw new Error('Backup metadata failed readback.');
    }
    return { id, ...label };
  } catch {
    for (const part of saved.reverse()) {
      try {
        await settings.unset(part);
      } catch {}
    }
    throw new Error('Could not save the complete backup.');
  }
}

function loadEntry(settings, id) {
  const { parts, format, iv, tag, backupName } = entry(settings, id);
  const ciphertext = [];
  for (let index = 0; index < parts; index++) {
    const value = settings.get(`${key(id)}_${index}`);
    if (typeof value !== 'string' || !value.length || value.length > chunkSize) {
      throw new Error('Part of the saved backup could not be read.');
    }
    ciphertext.push(value);
  }
  return {
    batch: unseal(settings, { format, iv, tag, ciphertext: ciphertext.join('') }),
    ...cryptoStore.backupNameFields(backupName, { ignoreInvalid: true }),
  };
}

function load(settings, id) {
  return loadEntry(settings, id).batch;
}

async function remove(settings, id) {
  const name = key(id);
  const prefixWithSeparator = `${name}_`;
  const parts = settings.getKeys().filter(part => part.startsWith(prefixWithSeparator)
    && /^(?:\d+|progress)$/.test(part.slice(prefixWithSeparator.length)));
  for (const part of [...parts, name]) {
    if (!settings.getKeys().includes(part)) {
      continue;
    }
    await settings.unset(part);
    if (settings.getKeys().includes(part)) {
      throw new Error('Could not delete the complete backup. Try again.');
    }
  }
  return { removed: true };
}

function progress(settings, id) {
  entry(settings, id);
  return settings.get(`${key(id)}_progress`) || { targets: {} };
}

async function checkpoint(settings, id, state) {
  entry(settings, id);
  await settings.set(`${key(id)}_progress`, state);
}

module.exports = { list, load, loadEntry, save, remove, seal, unseal, progress, checkpoint, limit };
