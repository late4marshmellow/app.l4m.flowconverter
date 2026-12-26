'use strict';

const { sections, transform, writeChanges } = require('./restore-flows');

async function readCardIds(api) {
  const ids = new Set();
  const reads = ['getFlowCardTriggers', 'getFlowCardConditions', 'getFlowCardActions'];
  for (const result of await Promise.allSettled(reads.map(method => Promise.resolve().then(() => api.flow[method]({ $cache: false }))))) {
    if (result.status !== 'fulfilled' || !result.value) {
      continue;
    }
    for (const card of Object.values(result.value)) {
      if (typeof card.id !== 'string') {
        continue;
      }
      ids.add(card.id.startsWith('homey:') ? card.id : `${card.uri}:${card.id}`);
    }
  }
  return ids;
}

async function plan(api, backups, mappings, devices) {
  const sources = new Map(backups.map(({ device }) => [device.id.toLowerCase(), device.name || device.id]));
  const targets = new Map(Object.entries(mappings).map(([key, value]) => [key.toLowerCase(), value]));
  const devicesById = new Map((devices || []).map(device => [device.id.toLowerCase(), device]));
  const missingBySource = new Map();
  for (const { device } of backups) {
    const id = device.id.toLowerCase();
    const target = devicesById.get(targets.get(id)?.toLowerCase());
    if (target && targets.get(id).toLowerCase() !== id) {
      const capabilities = new Set([...(target.capabilities || []), ...Object.keys(target.capabilitiesObj || {})]);
      const missing = (device.capabilities || []).filter(capability => !capabilities.has(capability));
      if (missing.length) {
        missingBySource.set(id, new Set(missing));
      }
    }
  }
  let cardIds;
  const items = [];
  const deferredIds = [];
  const deferredReasons = {};
  for (const advanced of [false, true]) {
    const field = advanced ? 'advancedFlows' : 'flows';
    const ids = new Map(backups.flatMap(backup => (backup[field] || []).map(flow => [flow.id, flow.name || flow.id])));
    if (!ids.size) {
      continue;
    }
    const live = advanced ? await api.flow.getAdvancedFlows({ $cache: false }) : await api.flow.getFlows({ $cache: false });
    for (const flow of Object.values(live)) {
      const { id } = flow;
      if (!ids.delete(id)) {
        continue;
      }
      const data = JSON.parse(JSON.stringify(sections(flow, advanced)));
      let changed = false;
      const waitingFor = new Set();
      const missingOutsideBackup = new Set();
      const collisions = new Set();
      const requiredCards = new Set();
      const requiredTokens = new Set();
      const owners = new Map();
      const next = transform(data, (source, reference) => {
        const target = sources.has(source) ? targets.get(source) : source;
        if (!target) {
          waitingFor.add(source);
          return null;
        }
        if (devices && reference && !sources.has(source) && !devicesById.has(source)) {
          missingOutsideBackup.add(source);
          return null;
        }
        const key = target.toLowerCase();
        if (owners.has(key) && owners.get(key) !== source) {
          collisions.add(target);
        }
        owners.set(key, source);
        if (source === key) {
          return null;
        }
        const missing = missingBySource.get(source);
        if (missing?.has(reference?.token)) {
          requiredTokens.add(reference.token);
        }
        if (missing && reference?.cardId) {
          requiredCards.add(`homey:device:${target}:${reference.cardId}`);
        }
        changed = true;
        return target;
      });
      const reasons = [];
      if (waitingFor.size) {
        const names = [...waitingFor].map(deviceId => sources.get(deviceId)).sort();
        reasons.push(`Waiting for verified replacements for ${names.join(', ')}.`);
      }
      if (missingOutsideBackup.size) {
        reasons.push(`Missing devices outside this backup. Restore or replace ${[...missingOutsideBackup].sort().join(', ')} in Homey.`);
      }
      if (collisions.size) {
        reasons.push('Multiple device references would merge into one replacement.');
      }
      if (requiredTokens.size) {
        reasons.push(`The replacement lacks ${[...requiredTokens].sort().join(', ')}.`);
      }
      if (!reasons.length && requiredCards.size) {
        cardIds ||= await readCardIds(api);
        if ([...requiredCards].some(card => !cardIds.has(card))) {
          reasons.push('A Flow card could not be verified on the replacement.');
        }
      }
      if (reasons.length) {
        deferredIds.push(id);
        deferredReasons[id] = `${flow.name || id}. ${reasons.join(' ')}`;
      } else if (changed) {
        items.push({ id, advanced, data, next });
      }
    }
    for (const [id, name] of ids) {
      deferredIds.push(id);
      deferredReasons[id] = `${name}. This Flow no longer exists on Homey.`;
    }
  }
  items.sort((a, b) => a.id.localeCompare(b.id));
  const result = { items, deferredIds: deferredIds.sort() };
  if (Object.keys(deferredReasons).length) {
    result.deferredReasons = deferredReasons;
  }
  return result;
}

async function apply(api, { items, deferredIds, deferredReasons }) {
  const result = await writeChanges(api, items);
  return deferredReasons ? { ...result, deferredIds, deferredReasons } : { ...result, deferredIds };
}

module.exports = { plan, apply };
