'use strict';

const { isDeepStrictEqual } = require('node:util');
const { readCardIds } = require('./flow-card-inventory');
const activeWrites = new Set();

function sections(flow, advanced) {
  if (advanced) {
    return { cards: flow.cards };
  }
  return { trigger: flow.trigger, conditions: flow.conditions, actions: flow.actions };
}

function transform(data, resolve) {
  const types = new Map([[data.trigger, 'trigger']]);
  for (const card of data.conditions || []) {
    types.set(card, 'condition');
  }
  for (const card of data.actions || []) {
    types.set(card, 'action');
  }
  for (const card of Object.values(data.cards || {})) {
    types.set(card, card?.type);
  }
  const direct = /^homey:device:([^|:\s]+)([|:][^\s]+)?$/i;
  const embedded = /(?<=\[\[)homey:device:([^|:\s\]]+)(\|[^\]\s]+)(?=\]\])/gi;
  function replace(match, id, suffix = '', card = null, cardType) {
    const token = suffix.startsWith('|') ? suffix.slice(1) : null;
    const cardId = suffix.startsWith(':') ? suffix.slice(1) : card;
    const target = resolve(id.toLowerCase(), { token, cardId, cardType });
    return target ? `homey:device:${target}${suffix}` : match;
  }
  return JSON.parse(JSON.stringify(data, function transformReference(key, value) {
    if (typeof value !== 'string') {
      return value;
    }
    const cardType = types.get(this);
    const card = typeof this.id === 'string' && !this.id.startsWith('homey:') ? this.id : null;
    if (key === 'deviceId') {
      const reference = types.has(this) && card ? { cardId: card, cardType } : undefined;
      return resolve(value.toLowerCase(), reference) || value;
    }
    if (direct.test(value) && (/^(uri|id|ownerUri|device|token|droptoken)$/i.test(key) || value.includes('|'))) {
      const cardId = /^(uri|ownerUri)$/i.test(key) || (key === 'device' && types.has(this)) ? card : null;
      return value.replace(direct, (match, id, suffix) => replace(match, id, suffix, cardId, cardType));
    }
    return value.replace(embedded, (match, id, suffix) => replace(match, id, suffix));
  }));
}

function remap(data, source, target) {
  return transform(data, id => id === source.toLowerCase() ? target : null);
}

function references(data, id) {
  if (!JSON.stringify(data).toLowerCase().includes(id.toLowerCase())) {
    return false;
  }
  return !isDeepStrictEqual(data, remap(data, id, 'replacement'));
}

function captured(flow, source, advanced) {
  return references(JSON.parse(JSON.stringify(sections(flow, advanced))), source);
}

function referenceCheck(api, devicesById) {
  const inventories = new Map();
  async function hasCard(id, type) {
    if (!inventories.has(type)) {
      inventories.set(type, readCardIds(api.flow, type).catch(() => null));
    }
    const ids = await inventories.get(type);
    return ids?.has(id);
  }
  return async references => {
    const reasons = new Set();
    for (const { target, token, cardId, cardType } of references) {
      const device = devicesById.get(target.toLowerCase());
      if (!device) {
        reasons.add(`Could not verify replacement device ${target}.`);
        continue;
      }
      if (token && !(Array.isArray(device.capabilities) && device.capabilities.includes(token))
        && !Object.hasOwn(device.capabilitiesObj || {}, token)) {
        reasons.add(`The replacement ${device.name || target} lacks ${token}.`);
      }
      if (cardId) {
        const id = `homey:device:${target}:${cardId}`;
        const types = cardType ? [cardType] : ['trigger', 'condition', 'action'];
        const matches = await Promise.all(types.map(type => hasCard(id, type)));
        if (!matches.some(Boolean)) {
          reasons.add(`Could not verify ${cardType || 'Flow'} card ${id} on the replacement.`);
        }
      }
    }
    return [...reasons];
  };
}

async function replacementInventory(api, source) {
  const devices = Object.values(await api.devices.getDevices({ $cache: false }));
  const devicesById = new Map(devices.map(device => [device.id.toLowerCase(), device]));
  if (devicesById.has(source.toLowerCase())) {
    throw new Error();
  }
  return devicesById;
}

async function prepare(api, items, source, target, devicesById) {
  const check = referenceCheck(api, devicesById);
  const prepared = [];
  for (const item of items) {
    if (item.deferredReason) {
      prepared.push(item);
      continue;
    }
    const required = [];
    const next = transform(item.data, (id, reference) => {
      if (id !== source.toLowerCase()) {
        return null;
      }
      required.push({ target, ...reference });
      return target;
    });
    const reasons = !target || target === source || references(item.data, target)
      ? ['The source and replacement references would merge.']
      : await check(required);
    prepared.push(reasons.length ? { ...item, deferredReason: `${item.name || item.id}. ${reasons.join(' ')}` } : { ...item, next });
  }
  return prepared;
}

function deferredFlows(items) {
  const deferred = items.filter(item => item.deferredReason);
  return {
    deferredIds: deferred.map(item => item.id),
    deferredReasons: Object.fromEntries(deferred.map(item => [item.id, item.deferredReason])),
  };
}

async function plan(api, snapshot, targetId, enabled) {
  const source = snapshot.device.id;
  if (!enabled || targetId === source) {
    return [];
  }
  const items = [];
  let devices;
  try {
    devices = await replacementInventory(api, source);
    for (const advanced of [false, true]) {
      const saved = advanced ? snapshot.advancedFlows : snapshot.flows;
      if (!saved?.length) {
        continue;
      }
      const ids = new Set(saved.map(item => item.id));
      const live = advanced ? await api.flow.getAdvancedFlows({ $cache: false }) : await api.flow.getFlows({ $cache: false });
      for (const flow of Object.values(live)) {
        if (!ids.has(flow.id)) {
          continue;
        }
        const data = JSON.parse(JSON.stringify(sections(flow, advanced)));
        if (references(data, source)) {
          items.push({ id: flow.id, name: flow.name, advanced, data });
        }
      }
    }
  } catch {
    throw new Error('Flow repair requires a missing source device and readable Flows. Check permissions or turn off Flow repair.');
  }
  items.sort((a, b) => a.id.localeCompare(b.id));
  if (targetId === 'recreate') {
    return items;
  }
  return prepare(api, items, source, targetId, devices);
}

async function repair(api, items, source, target) {
  if (!items.length) {
    return writeChanges(api, []);
  }
  let devices;
  try {
    devices = await replacementInventory(api, source);
  } catch {
    devices = new Map();
  }
  const checked = await prepare(api, items, source, target, devices);
  const result = await writeChanges(api, checked.filter(item => !item.deferredReason));
  return { ...result, ...deferredFlows(checked) };
}

async function writeChanges(api, items) {
  const result = { updated: 0, failed: 0, failedIds: [] };
  const fail = (id, reason) => {
    result.failed++;
    result.failedIds.push(id);
    result.failedReasons ??= {};
    result.failedReasons[id] = reason;
  };
  for (const { id, advanced, data, next } of items) {
    const key = `${advanced ? 'advanced' : 'standard'}:${id}`;
    if (activeWrites.has(key)) {
      fail(id, 'Another restore is updating this Flow. Preview again after it finishes.');
      continue;
    }
    activeWrites.add(key);
    try {
      const read = async () => {
        const options = { id, $cache: false };
        const flow = advanced ? await api.flow.getAdvancedFlow(options) : await api.flow.getFlow(options);
        return JSON.parse(JSON.stringify(sections(flow, advanced)));
      };
      if (!next || !isDeepStrictEqual(await read(), data)) {
        fail(id, 'The Flow or its mapping changed. Preview again before applying.');
        continue;
      }
      try {
        if (advanced) {
          await api.flow.updateAdvancedFlow({ id, advancedflow: next });
        } else {
          await api.flow.updateFlow({ id, flow: next });
        }
      } catch {}
      if (isDeepStrictEqual(await read(), next)) {
        result.updated++;
      } else {
        fail(id, 'Homey did not confirm the expected Flow. Check it and preview again.');
      }
    } catch {
      fail(id, 'The Flow could not be read for verification. Check Homey and preview again.');
    } finally {
      activeWrites.delete(key);
    }
  }
  return result;
}

module.exports = { plan, repair, captured, sections, transform, writeChanges, referenceCheck, deferredFlows };
