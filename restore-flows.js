'use strict';

const { isDeepStrictEqual } = require('node:util');
const activeWrites = new Set();

function sections(flow, advanced) {
  if (advanced) {
    return { cards: flow.cards };
  }
  return { trigger: flow.trigger, conditions: flow.conditions, actions: flow.actions };
}

function transform(data, resolve) {
  const direct = /^homey:device:([^|:\s]+)([|:][^\s]+)?$/i;
  const embedded = /(?<=\[\[)homey:device:([^|:\s\]]+)(\|[^\]\s]+)(?=\]\])/gi;
  function replace(match, id, suffix = '', card = null) {
    const token = suffix.startsWith('|') ? suffix.slice(1) : null;
    const cardId = suffix.startsWith(':') ? suffix.slice(1) : card;
    const target = resolve(id.toLowerCase(), { token, cardId });
    return target ? `homey:device:${target}${suffix}` : match;
  }
  return JSON.parse(JSON.stringify(data, function transformReference(key, value) {
    if (typeof value !== 'string') {
      return value;
    }
    if (key === 'deviceId') {
      return resolve(value.toLowerCase()) || value;
    }
    if (direct.test(value) && (/^(uri|id|ownerUri|device|token|droptoken)$/i.test(key) || value.includes('|'))) {
      const card = key === 'uri' && typeof this.id === 'string' && !this.id.startsWith('homey:') ? this.id : null;
      return value.replace(direct, (match, id, suffix) => replace(match, id, suffix, card));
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

async function plan(api, snapshot, targetId, enabled) {
  const source = snapshot.device.id;
  if (!enabled || targetId === source) {
    return [];
  }
  const items = [];
  try {
    const devices = await api.devices.getDevices({ $cache: false });
    if (Object.values(devices).some(device => device.id === source)) {
      throw new Error();
    }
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
          items.push({ id: flow.id, advanced, data });
        }
      }
    }
  } catch {
    throw new Error('Flow repair requires a missing source device and readable Flows. Check permissions or turn off Flow repair.');
  }
  return items.sort((a, b) => a.id.localeCompare(b.id));
}

async function repair(api, items, source, target) {
  return writeChanges(api, items.map(item => ({
    ...item,
    next: target && target !== source && !references(item.data, target) ? remap(item.data, source, target) : null,
  })));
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

module.exports = { plan, repair, captured, sections, transform, writeChanges };
