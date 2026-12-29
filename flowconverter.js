'use strict';

// Replaces device references in flows and advanced flows.

function redactSecrets(value) {
  const text = String(value || '');
  return text
    .replace(/(authorization["']?\s*[:=]\s*["']?(?:bearer|basic)\s+)[^\s,"';]+/ig, '$1[REDACTED]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+\/-]+=*/g, '$1[REDACTED]')
    .replace(/((?<![?&])\b(?:personal_api_token|(?:x[-_])?api[-_ ]?key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/ig, '$1[REDACTED]')
    .replace(/([?&](?:token|personal_api_token|api[_-]?key|authorization)=)[^&\s]+/ig, '$1[REDACTED]');
}

function safeErrorMessage(err) {
  const raw = typeof err === 'string' ? err : err?.message;
  if (typeof raw !== 'string') {
    return 'Unknown error';
  }
  return redactSecrets(raw).replace(/\s+/g, ' ').trim() || 'Unknown error';
}

function deepReplace(obj, oldId, newId) {
  let changed = false;
  let replacements = 0;
  const visited = new WeakSet();
  function walk(value) {
    if (value !== null && typeof value === 'object') {
      if (visited.has(value)) {
        return value;
      }
      visited.add(value);
    }
    if (typeof value === 'string') {
      if (value.includes(oldId)) {
        const count = value.split(oldId).length - 1;
        replacements += count;
        changed = true;
        return value.replaceAll(oldId, newId);
      }
      return value;
    }
    if (Array.isArray(value)) {
      return value.map(v => walk(v));
    }
    if (value && typeof value === 'object') {
      const newObj = {};
      for (const key of Object.keys(value)) {
        newObj[key] = walk(value[key]);
      }
      return newObj;
    }
    return value;
  }
  const result = walk(obj);
  return { result, changed, replacements };
}

function buildDeviceCapabilityMap(devices) {
  const out = new Map();
  for (const d of devices || []) {
    if (!d || !d.id) {
      continue;
    }
    const caps = new Set();
    if (Array.isArray(d.capabilities)) {
      d.capabilities.forEach(c => caps.add(String(c)));
    }
    if (d.capabilitiesObj && typeof d.capabilitiesObj === 'object') {
      Object.keys(d.capabilitiesObj).forEach(c => caps.add(String(c)));
    }
    out.set(String(d.id).toLowerCase(), caps);
  }
  return out;
}

function replaceDeviceTokens(obj, oldId, newId, deviceCapabilityMap, capabilityFilterSet, options = {}) {
  const onlyBrokenVariables = !!options.onlyBrokenVariables;
  const capabilityMapping = options.capabilityMapping || {};
  const oldIdStr = String(oldId || '').toLowerCase();
  const newIdStr = String(newId || '').toLowerCase();
  if (!oldIdStr || !newIdStr || oldIdStr === newIdStr) {
    return { changed: false, replacements: 0, result: obj };
  }

  const tokenRegex = /homey:device:([0-9a-f-]{36})\|([a-z0-9_.\-]+)/gi;
  const oldCaps = deviceCapabilityMap.get(oldIdStr);
  const newCaps = deviceCapabilityMap.get(newIdStr);

  let changed = false;
  let replacements = 0;
  const visited = new WeakSet();

  function walk(value) {
    if (value !== null && typeof value === 'object') {
      if (visited.has(value)) {
        return value;
      }
      visited.add(value);
    }
    if (typeof value === 'string') {
      tokenRegex.lastIndex = 0;
      let localChanges = 0;
      const replaced = value.replace(tokenRegex, (full, deviceId, capability) => {
        const sourceId = String(deviceId || '').toLowerCase();
        if (sourceId !== oldIdStr.toLowerCase()) {
          return full;
        }

        const capabilityId = String(capability || '');
        if (capabilityFilterSet && capabilityFilterSet.size && !capabilityFilterSet.has(capabilityId)) {
          return full;
        }

        const targetCapabilityId = capabilityMapping[capabilityId] || capabilityId;

        const isBroken = !oldCaps || !oldCaps.has(capabilityId);
        const targetSupportsCapability = !!newCaps && newCaps.has(targetCapabilityId);
        if (!targetSupportsCapability) {
          return full;
        }
        if (onlyBrokenVariables && !isBroken) {
          return full;
        }

        localChanges += 1;
        return `homey:device:${newIdStr}|${targetCapabilityId}`;
      });

      if (localChanges > 0) {
        changed = true;
        replacements += localChanges;
        return replaced;
      }
      return value;
    }

    if (Array.isArray(value)) {
      return value.map(v => walk(v));
    }

    if (value && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value)) {
        out[key] = walk(value[key]);
      }
      return out;
    }

    return value;
  }

  const result = walk(obj);
  return { changed, replacements, variableTokenReplacements: replacements, result };
}

function collectDeviceTokens(obj, options = {}) {
  const tokenRegex = /homey:device:([0-9a-f-]{36})\|([a-z0-9_.\-]+)/gi;
  const matches = [];
  const maxMatches = typeof options.maxMatches === 'number' ? options.maxMatches : 100;
  const visited = new WeakSet();

  function walk(value, path) {
    if (matches.length >= maxMatches) {
      return;
    }
    if (value !== null && typeof value === 'object') {
      if (visited.has(value)) {
        return;
      }
      visited.add(value);
    }
    if (typeof value === 'string') {
      tokenRegex.lastIndex = 0;
      let m;
      while ((m = tokenRegex.exec(value)) !== null) {
        matches.push({
          token: m[0],
          deviceId: String(m[1] || '').toLowerCase(),
          capability: String(m[2] || ''),
          path,
        });
        if (matches.length >= maxMatches) {
          break;
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}[${index}]`));
      return;
    }
    if (value && typeof value === 'object') {
      Object.keys(value).forEach(key => walk(value[key], path ? `${path}.${key}` : key));
    }
  }

  walk(obj, '');
  return matches;
}

function buildCardIdentitySet(items) {
  const set = new Set();
  for (const item of items || []) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    if (item.id) {
      set.add(String(item.id));
    }
    if (item.uri && item.id) {
      set.add(`${item.uri}:${item.id}`);
    }
  }
  return set;
}

async function getAvailabilityMap(flowApi) {
  try {
    const [triggersRaw, conditionsRaw, actionsRaw] = await Promise.all([
      flowApi.getFlowCardTriggers().catch(() => ({})),
      flowApi.getFlowCardConditions().catch(() => ({})),
      flowApi.getFlowCardActions().catch(() => ({})),
    ]);

    const triggers = Object.values(triggersRaw || {});
    const conditions = Object.values(conditionsRaw || {});
    const actions = Object.values(actionsRaw || {});

    return {
      supported: true,
      trigger: buildCardIdentitySet(triggers),
      condition: buildCardIdentitySet(conditions),
      action: buildCardIdentitySet(actions),
    };
  } catch (err) {
    console.warn('[flowconverter] failed to build availability map:', err && err.message ? err.message : err);
    return {
      supported: false,
      trigger: new Set(),
      condition: new Set(),
      action: new Set(),
    };
  }
}

function isUnavailableCard(card, cardType, availabilityMap) {
  if (!availabilityMap || !availabilityMap.supported) {
    return false;
  }
  if (!card || typeof card !== 'object') {
    return false;
  }

  const type = cardType === 'condition' ? 'condition' : cardType === 'action' ? 'action' : 'trigger';
  const known = availabilityMap[type] || new Set();

  const id = card.id ? String(card.id) : '';
  const uri = card.uri ? String(card.uri) : '';
  const composite = uri && id ? `${uri}:${id}` : '';

  if (!id && !composite) {
    return false;
  }

  if (known.has(id) || (composite && known.has(composite))) {
    return false;
  }

  return true;
}

function replaceInFlowCardsSelective(flow, oldId, newId, {
  onlyUnavailableCards,
  availabilityMap,
  onlyBrokenVariables,
  deviceCapabilityMap,
  capabilityFilterSet,
  capabilityMapping,
}) {
  let changed = false;
  let replacements = 0;
  let variableTokenReplacements = 0;

  const shouldProcess = (card, cardType) => {
    if (!onlyUnavailableCards) {
      return true;
    }
    return isUnavailableCard(card, cardType, availabilityMap);
  };

  if (flow.trigger && typeof flow.trigger === 'object' && shouldProcess(flow.trigger, 'trigger')) {
    const r = (onlyBrokenVariables || (capabilityFilterSet && capabilityFilterSet.size) || (capabilityMapping && Object.keys(capabilityMapping).length > 0))
      ? replaceDeviceTokens(flow.trigger, oldId, newId, deviceCapabilityMap, capabilityFilterSet, { onlyBrokenVariables, capabilityMapping })
      : deepReplace(flow.trigger, oldId, newId);
    if (r.changed) {
      flow.trigger = r.result;
      changed = true;
      replacements += r.replacements;
      variableTokenReplacements += r.variableTokenReplacements || 0;
    }
  }

  const sections = [
    { key: 'conditions', type: 'condition' },
    { key: 'actions', type: 'action' },
  ];

  for (const section of sections) {
    if (!Array.isArray(flow[section.key])) {
      continue;
    }
    flow[section.key] = flow[section.key].map(card => {
      if (!shouldProcess(card, section.type)) {
        return card;
      }
      const r = (onlyBrokenVariables || (capabilityFilterSet && capabilityFilterSet.size) || (capabilityMapping && Object.keys(capabilityMapping).length > 0))
        ? replaceDeviceTokens(card, oldId, newId, deviceCapabilityMap, capabilityFilterSet, { onlyBrokenVariables, capabilityMapping })
        : deepReplace(card, oldId, newId);
      if (r.changed) {
        changed = true;
        replacements += r.replacements;
        variableTokenReplacements += r.variableTokenReplacements || 0;
        return r.result;
      }
      return card;
    });
  }

  return { changed, replacements, variableTokenReplacements, result: flow };
}

function replaceInAdvancedCardsSelective(cards, oldId, newId, {
  onlyUnavailableCards,
  availabilityMap,
  onlyBrokenVariables,
  deviceCapabilityMap,
  capabilityFilterSet,
  capabilityMapping,
}) {
  let changed = false;
  let replacements = 0;
  let variableTokenReplacements = 0;
  const out = { ...(cards || {}) };

  for (const key of Object.keys(out)) {
    const card = out[key];
    const cardType = card && card.type ? String(card.type) : 'action';
    if (onlyUnavailableCards && !isUnavailableCard(card, cardType, availabilityMap)) {
      continue;
    }

    const r = (onlyBrokenVariables || (capabilityFilterSet && capabilityFilterSet.size) || (capabilityMapping && Object.keys(capabilityMapping).length > 0))
      ? replaceDeviceTokens(card, oldId, newId, deviceCapabilityMap, capabilityFilterSet, { onlyBrokenVariables, capabilityMapping })
      : deepReplace(card, oldId, newId);
    if (r.changed) {
      out[key] = r.result;
      changed = true;
      replacements += r.replacements;
      variableTokenReplacements += r.variableTokenReplacements || 0;
    }
  }

  return { changed, replacements, variableTokenReplacements, result: out };
}

function replaceDeviceTokensWithMapping(obj, oldId, newId, deviceCapabilityMap, capabilityMapping, {
  mappedCapabilitiesOnly = false,
  requireCompleteResolution = false,
} = {}) {
  const oldIdStr = String(oldId || '').toLowerCase();
  const newIdStr = String(newId || '').toLowerCase();
  const mapping = capabilityMapping && typeof capabilityMapping === 'object' ? capabilityMapping : {};
  const oldCaps = deviceCapabilityMap.get(oldIdStr);
  const newCaps = deviceCapabilityMap.get(newIdStr);
  const tokenRegex = /homey:device:([0-9a-f-]{36})\|([a-z0-9_.\-]+)/gi;
  const unresolved = [];
  let changed = false;
  let replacements = 0;
  let variableTokenReplacements = 0;
  const visited = new WeakSet();

  function addUnresolved(capabilityId, targetCapabilityId, token) {
    const key = `${oldIdStr}|${capabilityId}|${targetCapabilityId || 0}`;
    if (!unresolved.some(item => item.key === key)) {
      unresolved.push({
        key,
        oldId: oldIdStr,
        capability: capabilityId,
        targetCapability: targetCapabilityId || capabilityId,
        token,
      });
    }
  }

  function replaceString(value) {
    tokenRegex.lastIndex = 0;
    const matches = [];
    let match;
    while ((match = tokenRegex.exec(value)) !== null) {
      matches.push({
        start: match.index,
        end: tokenRegex.lastIndex,
        full: match[0],
        deviceId: String(match[1] || '').toLowerCase(),
        capability: String(match[2] || ''),
      });
    }

    if (!matches.length) {
      if (mappedCapabilitiesOnly || !value.includes(oldId)) {
        return value;
      }
      const count = value.split(oldId).length - 1;
      if (!count) {
        return value;
      }
      changed = true;
      replacements += count;
      return value.replaceAll(oldId, newId);
    }

    let cursor = 0;
    let output = '';
    for (const token of matches) {
      const prefix = value.slice(cursor, token.start);
      if (mappedCapabilitiesOnly || !prefix.includes(oldId)) {
        output += prefix;
      } else {
        const count = prefix.split(oldId).length - 1;
        replacements += count;
        changed = true;
        output += prefix.replaceAll(oldId, newId);
      }

      let replacement = token.full;
      if (token.deviceId === oldIdStr) {
        const hasExplicitMapping = Object.prototype.hasOwnProperty.call(mapping, token.capability);
        const isInScope = !mappedCapabilitiesOnly || hasExplicitMapping;
        if (isInScope) {
          const targetCapabilityId = hasExplicitMapping ? String(mapping[token.capability]) : token.capability;
          const targetSupportsCapability = !!newCaps && newCaps.has(targetCapabilityId);
          if (targetSupportsCapability) {
            replacement = `homey:device:${newIdStr}|${targetCapabilityId}`;
            changed = true;
            replacements += 1;
            variableTokenReplacements += 1;
          } else if (requireCompleteResolution) {
            addUnresolved(token.capability, targetCapabilityId, token.full);
          }
        }
      }
      output += replacement;
      cursor = token.end;
    }

    const suffix = value.slice(cursor);
    if (mappedCapabilitiesOnly || !suffix.includes(oldId)) {
      output += suffix;
    } else {
      const count = suffix.split(oldId).length - 1;
      replacements += count;
      changed = true;
      output += suffix.replaceAll(oldId, newId);
    }
    return output;
  }

  function walk(value) {
    if (value !== null && typeof value === 'object') {
      if (visited.has(value)) {
        return value;
      }
      visited.add(value);
    }
    if (typeof value === 'string') {
      return replaceString(value);
    }
    if (Array.isArray(value)) {
      return value.map(item => walk(item));
    }
    if (value && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value)) {
        out[key] = walk(value[key]);
      }
      return out;
    }
    return value;
  }

  const result = walk(obj);
  return {
    changed,
    replacements,
    variableTokenReplacements,
    unresolved,
    result,
    oldCapabilitiesKnown: !!oldCaps,
  };
}

function replaceInFlowCardsWithMapping(flow, oldId, newId, options) {
  let changed = false;
  let replacements = 0;
  let variableTokenReplacements = 0;
  let unresolved = [];
  const result = flow;

  const process = (value, assign) => {
    const converted = replaceDeviceTokensWithMapping(value, oldId, newId, options.deviceCapabilityMap, options.capabilityMapping, options);
    if (converted.changed) {
      assign(converted.result);
      changed = true;
    }
    replacements += converted.replacements;
    variableTokenReplacements += converted.variableTokenReplacements || 0;
    unresolved = unresolved.concat(converted.unresolved || []);
  };

  if (result.trigger && typeof result.trigger === 'object') {
    process(result.trigger, value => {
      result.trigger = value;
    });
  }
  for (const section of ['conditions', 'actions']) {
    if (!Array.isArray(result[section])) {
      continue;
    }
    result[section] = result[section].map(card => {
      let convertedCard = card;
      process(card, value => {
        convertedCard = value;
      });
      return convertedCard;
    });
  }

  return { changed, replacements, variableTokenReplacements, unresolved, result };
}

function replaceInAdvancedCardsWithMapping(cards, oldId, newId, options) {
  let changed = false;
  let replacements = 0;
  let variableTokenReplacements = 0;
  let unresolved = [];
  const result = { ...(cards || {}) };
  for (const key of Object.keys(result)) {
    const converted = replaceDeviceTokensWithMapping(result[key], oldId, newId, options.deviceCapabilityMap, options.capabilityMapping, options);
    if (converted.changed) {
      result[key] = converted.result;
      changed = true;
    }
    replacements += converted.replacements;
    variableTokenReplacements += converted.variableTokenReplacements || 0;
    unresolved = unresolved.concat(converted.unresolved || []);
  }
  return { changed, replacements, variableTokenReplacements, unresolved, result };
}

function hasIdReference(obj, id) {
  if (!id) {
    return false;
  }
  const needle = String(id);
  let found = false;
  const visited = new WeakSet();

  function walk(value) {
    if (found) {
      return;
    }
    if (value !== null && typeof value === 'object') {
      if (visited.has(value)) {
        return;
      }
      visited.add(value);
    }
    if (typeof value === 'string') {
      if (value.includes(needle)) {
        found = true;
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item);
        if (found) {
          return;
        }
      }
      return;
    }
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        walk(value[key]);
        if (found) {
          return;
        }
      }
    }
  }

  walk(obj);
  return found;
}

async function runFlowConverter({
  Homey,
  oldIds: providedOldIds,
  newIds: providedNewIds,
  softRun,
  flowIds: providedFlowIds,
  allowAmbiguousMerge,
  repairMode,
  capabilityFilters: providedCapabilityFilters,
  capabilityMapping,
  conversionMode: providedConversionMode,
  allowClassMismatch,
}) {
  console.log('[flowconverter] start', {
    providedOldIds,
    providedNewIds,
    softRun: !!softRun,
    providedFlowIds,
    allowAmbiguousMerge: !!allowAmbiguousMerge,
    repairMode,
    providedCapabilityFilters,
    capabilityMapping,
    conversionMode: providedConversionMode,
    allowClassMismatch: !!allowClassMismatch,
  });

  // Homey is always the homeyApi Web API client (HomeyAPIApp instance).
  const flowApi = Homey.flow;
  const devicesApi = Homey.devices;

  const devicesRaw = await devicesApi.getDevices();
  const allDevices = Object.values(devicesRaw || {});
  console.log('[flowconverter] devices loaded:', allDevices.length);

  const oldIds = Array.isArray(providedOldIds) && providedOldIds.length ? providedOldIds.slice() : [];
  const newIds = Array.isArray(providedNewIds) && providedNewIds.length ? providedNewIds.slice() : [];
  const flowIds = Array.isArray(providedFlowIds) && providedFlowIds.length
    ? providedFlowIds.map(id => String(id).trim()).filter(Boolean)
    : [];
  const mode = ['standard', 'unavailable', 'broken'].includes(String(repairMode || ''))
    ? String(repairMode)
    : 'standard';
  const unavailableOnly = mode === 'unavailable';
  const brokenVariablesOnly = mode === 'broken';
  const capabilityFilters = Array.isArray(providedCapabilityFilters) && providedCapabilityFilters.length
    ? providedCapabilityFilters.map(f => String(f).trim()).filter(Boolean)
    : [];
  const requestedCapabilityFilterSet = capabilityFilters.length ? new Set(capabilityFilters) : null;
  const suppliedCapabilityMapping = capabilityMapping && typeof capabilityMapping === 'object'
    ? Object.entries(capabilityMapping).reduce((out, [source, target]) => {
      const sourceId = String(source || '').trim();
      const targetId = String(target || '').trim();
      if (sourceId && targetId) {
        out[sourceId] = targetId;
      }
      return out;
    }, {})
    : {};
  const conversionModes = ['full_swap', 'full_swap_with_mapping', 'mapped_capabilities_only'];
  const requestedConversionMode = String(providedConversionMode || '').trim();
  if (requestedConversionMode && !conversionModes.includes(requestedConversionMode)) {
    throw new Error(`Unknown conversion mode: ${requestedConversionMode}`);
  }
  const conversionMode = requestedConversionMode || `${Object.keys(suppliedCapabilityMapping).length ? 'full_swap_with_mapping' : 'full_swap'}`;
  capabilityMapping = conversionMode === 'full_swap' ? {} : suppliedCapabilityMapping;
  const capabilityMappingActive = Object.keys(capabilityMapping).length > 0;
  if (conversionMode === 'mapped_capabilities_only' && !capabilityMappingActive) {
    throw new Error('Mapped-capabilities-only mode requires at least one capability mapping.');
  }
  if (capabilityMappingActive && conversionMode !== 'full_swap' && mode !== 'standard') {
    throw new Error('Capability mapping modes require Standard replace repair mode.');
  }
  const mappingConversionModeActive = capabilityMappingActive
    && (conversionMode === 'full_swap_with_mapping' || conversionMode === 'mapped_capabilities_only');
  const capabilityFilterSet = brokenVariablesOnly ? requestedCapabilityFilterSet : null;
  const capabilityFiltered = !!(capabilityFilterSet && capabilityFilterSet.size);
  const classMismatchAllowed = !!allowClassMismatch;
  const flowScope = flowIds.length ? new Set(flowIds) : null;

  if (!oldIds.length) {
    throw new Error('No old device id provided');
  }

  if (!newIds.length) {
    throw new Error('No new device id provided');
  }

  for (let i = 0; i < oldIds.length; i++) {
    const oldIdNorm = String(oldIds[i] || '').trim().toLowerCase();
    const newIdNorm = String((newIds[i] || newIds[0] || '')).trim().toLowerCase();
    if (!oldIdNorm || !newIdNorm) {
      continue;
    }
    if (oldIdNorm === newIdNorm) {
      throw new Error(`Source and target device IDs are identical for pair ${i + 1}: ${oldIds[i]} -> ${newIds[i] || newIds[0]}. Select a different target device.`);
    }
  }

  console.log('[flowconverter] resolved IDs', {
    oldIds,
    newIds,
    flowIds,
    mode,
    conversionMode,
    capabilityFilters,
    unavailableOnly,
    brokenVariablesOnly,
    classMismatchAllowed,
  });

  const deviceById = new Map(allDevices.map(d => [String(d.id).toLowerCase(), d]));
  const classMismatchPairs = [];
  for (let i = 0; i < oldIds.length; i++) {
    const oldId = oldIds[i];
    const newId = newIds[i] || newIds[0];
    const oldDevice = deviceById.get(String(oldId).toLowerCase());
    const newDevice = deviceById.get(String(newId).toLowerCase());
    if (!oldDevice || !newDevice) {
      continue;
    }
    const oldClass = oldDevice.class ? String(oldDevice.class) : '';
    const newClass = newDevice.class ? String(newDevice.class) : '';
    if (oldClass && newClass && oldClass !== newClass) {
      classMismatchPairs.push({ oldId, newId, oldClass, newClass });
    }
  }
  if (classMismatchPairs.length && !classMismatchAllowed && !brokenVariablesOnly) {
    const first = classMismatchPairs[0];
    throw new Error(`Class mismatch guard: ${first.oldClass} -> ${first.newClass}. Enable override to continue.`);
  }

  const deviceCapabilityMap = (brokenVariablesOnly || capabilityFiltered || mappingConversionModeActive)
    ? buildDeviceCapabilityMap(allDevices)
    : new Map();

  const availabilityMap = unavailableOnly ? await getAvailabilityMap(flowApi) : { supported: false };
  if (unavailableOnly && !availabilityMap.supported) {
    throw new Error('Unavailable-card mode is not supported on this Homey API version');
  }

  const updatedFlows = [];
  const updatedAdvancedFlows = [];
  const failedUpdates = [];
  const ambiguousFlows = [];
  const skippedAmbiguousFlows = [];
  const skippedUnresolvedFlows = [];
  let totalVariableTokenReplacements = 0;
  const debugTokenMatches = [];

  const flows = Object.values(await flowApi.getFlows() || {});
  const advancedFlows = Object.values(await flowApi.getAdvancedFlows() || {});

  // Normal flows
  console.log('[flowconverter] flows count:', flows.length);

  for (const f of flows) {
    if (flowScope && !flowScope.has(f.id)) {
      continue;
    }

    let isAmbiguous = false;
    for (let i = 0; i < oldIds.length; i++) {
      const oldId = oldIds[i];
      const newId = newIds[i] || newIds[0];
      if (!oldId || !newId || oldId === newId) {
        continue;
      }
      if (hasIdReference(f, oldId) && hasIdReference(f, newId)) {
        isAmbiguous = true;
        break;
      }
    }
    if (isAmbiguous && allowAmbiguousMerge) {
      ambiguousFlows.push({ id: f.id, name: f.name || f.id, type: 'flow' });
      console.warn('[flowconverter] ambiguous flow', f.id, '- contains both source and target IDs');
    }
    if (isAmbiguous && !allowAmbiguousMerge) {
      skippedAmbiguousFlows.push({ id: f.id, name: f.name || f.id, type: 'flow' });
      console.warn('[flowconverter] skipped ambiguous flow', f.id, '- both source and target IDs already present');
      continue;
    }

    let updatedFlow = JSON.parse(JSON.stringify(f));
    let flowChanged = false;
    let flowReplacements = 0;
    let flowVariableTokenReplacements = 0;
    let flowUnresolved = [];

    if (brokenVariablesOnly) {
      const foundTokens = collectDeviceTokens(updatedFlow, { maxMatches: 50 });
      const matchingTokens = [];
      for (const tokenInfo of foundTokens) {
        for (let i = 0; i < oldIds.length; i++) {
          const oldId = String(oldIds[i] || '').toLowerCase();
          const newId = String(newIds[i] || newIds[0] || '').toLowerCase();
          const oldCaps = deviceCapabilityMap.get(oldId);
          const newCaps = deviceCapabilityMap.get(newId);
          const sourceBroken = !oldCaps || !oldCaps.has(tokenInfo.capability);
          const targetHasCapability = !!newCaps && newCaps.has(tokenInfo.capability);
          if (tokenInfo.deviceId === oldId) {
            matchingTokens.push({
              token: tokenInfo.token,
              capability: tokenInfo.capability,
              path: tokenInfo.path,
              sourceBroken,
              targetHasCapability,
            });
          }
        }
      }
      if (matchingTokens.length) {
        debugTokenMatches.push({
          flowId: f.id,
          flowName: f.name || f.id,
          type: 'flow',
          matches: matchingTokens,
        });
      }
    }

    for (let i = 0; i < oldIds.length; i++) {
      const oldId = oldIds[i];
      const newId = newIds[i] || newIds[0];
      const selectiveMode = unavailableOnly || brokenVariablesOnly;
      const useMappingEngine = !selectiveMode && mappingConversionModeActive;
      let converted;
      if (useMappingEngine) {
        converted = replaceInFlowCardsWithMapping(updatedFlow, oldId, newId, {
          deviceCapabilityMap,
          capabilityMapping,
          mappedCapabilitiesOnly: conversionMode === 'mapped_capabilities_only',
          requireCompleteResolution: true,
        });
      } else if (selectiveMode) {
        converted = replaceInFlowCardsSelective(updatedFlow, oldId, newId, {
          onlyUnavailableCards: unavailableOnly,
          availabilityMap,
          onlyBrokenVariables: brokenVariablesOnly,
          deviceCapabilityMap,
          capabilityFilterSet,
          capabilityMapping,
        });
      } else {
        converted = deepReplace(updatedFlow, oldId, newId);
      }
      const { result, changed, replacements, variableTokenReplacements, unresolved = [] } = converted;
      flowUnresolved = flowUnresolved.concat(unresolved);
      if (changed) {
        updatedFlow = result;
        flowChanged = true;
        flowReplacements += replacements;
        flowVariableTokenReplacements += variableTokenReplacements || 0;
        console.log('[flowconverter] flow', f.id, 'will change:', replacements, 'occurrence(s) of', oldId, '->', newId);
      }
    }

    if (flowUnresolved.length) {
      const capabilities = Array.from(new Set(flowUnresolved.map(item => item.capability))).sort();
      skippedUnresolvedFlows.push({ id: f.id, name: f.name || f.id, type: 'flow', capabilities });
      console.warn('[flowconverter] skipped flow', f.id, '- unresolved capabilities:', capabilities.join(', '));
      continue;
    }

    if (!flowChanged) {
      continue;
    }

    if (!softRun) {
      try {
        // Send only the mutable sections — avoids sending read-only metadata fields.
        const partial = { id: updatedFlow.id, trigger: updatedFlow.trigger, conditions: updatedFlow.conditions, actions: updatedFlow.actions };
        await flowApi.updateFlow({ id: f.id, flow: partial });
      } catch (e) {
        const error = safeErrorMessage(e);
        failedUpdates.push({ id: f.id, name: f.name || f.id, type: 'flow', error });
        console.error('[flowconverter] FAILED to update flow', f.id, error);
        continue;
      }
      console.log('[flowconverter] updated flow', f.id);
    }
    totalVariableTokenReplacements += flowVariableTokenReplacements;
    updatedFlows.push({
      id: f.id,
      name: f.name || f.id,
      replacements: flowReplacements,
      variableTokenReplacements: flowVariableTokenReplacements,
    });
  }

  // Advanced flows
  console.log('[flowconverter] advanced flows count:', advancedFlows.length);

  for (const af of advancedFlows) {
    if (flowScope && !flowScope.has(af.id)) {
      continue;
    }

    let isAmbiguous = false;
    for (let i = 0; i < oldIds.length; i++) {
      const oldId = oldIds[i];
      const newId = newIds[i] || newIds[0];
      if (!oldId || !newId || oldId === newId) {
        continue;
      }
      if (hasIdReference(af, oldId) && hasIdReference(af, newId)) {
        isAmbiguous = true;
        break;
      }
    }
    if (isAmbiguous && allowAmbiguousMerge) {
      ambiguousFlows.push({ id: af.id, name: af.name || af.id, type: 'advanced' });
      console.warn('[flowconverter] ambiguous advanced flow', af.id, '- contains both source and target IDs');
    }
    if (isAmbiguous && !allowAmbiguousMerge) {
      skippedAmbiguousFlows.push({ id: af.id, name: af.name || af.id, type: 'advanced' });
      console.warn('[flowconverter] skipped ambiguous advanced flow', af.id, '- both source and target IDs already present');
      continue;
    }

    const updated = JSON.parse(JSON.stringify(af));
    let afChanged = false;
    let advReplacements = 0;
    let advVariableTokenReplacements = 0;
    let advancedUnresolved = [];

    if (brokenVariablesOnly) {
      const foundTokens = collectDeviceTokens(updated.cards, { maxMatches: 50 });
      const matchingTokens = [];
      for (const tokenInfo of foundTokens) {
        for (let i = 0; i < oldIds.length; i++) {
          const oldId = String(oldIds[i] || '').toLowerCase();
          const newId = String(newIds[i] || newIds[0] || '').toLowerCase();
          const oldCaps = deviceCapabilityMap.get(oldId);
          const newCaps = deviceCapabilityMap.get(newId);
          const sourceBroken = !oldCaps || !oldCaps.has(tokenInfo.capability);
          const targetHasCapability = !!newCaps && newCaps.has(tokenInfo.capability);
          if (tokenInfo.deviceId === oldId) {
            matchingTokens.push({
              token: tokenInfo.token,
              capability: tokenInfo.capability,
              path: tokenInfo.path,
              sourceBroken,
              targetHasCapability,
            });
          }
        }
      }
      if (matchingTokens.length) {
        debugTokenMatches.push({
          flowId: af.id,
          flowName: af.name || af.id,
          type: 'advanced',
          matches: matchingTokens,
        });
      }
    }

    for (let i = 0; i < oldIds.length; i++) {
      const oldId = oldIds[i];
      const newId = newIds[i] || newIds[0];
      const selectiveMode = unavailableOnly || brokenVariablesOnly;
      const useMappingEngine = !selectiveMode && mappingConversionModeActive;
      let converted;
      if (useMappingEngine) {
        converted = replaceInAdvancedCardsWithMapping(updated.cards, oldId, newId, {
          deviceCapabilityMap,
          capabilityMapping,
          mappedCapabilitiesOnly: conversionMode === 'mapped_capabilities_only',
          requireCompleteResolution: true,
        });
      } else if (selectiveMode) {
        converted = replaceInAdvancedCardsSelective(updated.cards, oldId, newId, {
          onlyUnavailableCards: unavailableOnly,
          availabilityMap,
          onlyBrokenVariables: brokenVariablesOnly,
          deviceCapabilityMap,
          capabilityFilterSet,
          capabilityMapping,
        });
      } else {
        converted = deepReplace(updated.cards, oldId, newId);
      }
      const { result, changed, replacements, variableTokenReplacements, unresolved = [] } = converted;
      advancedUnresolved = advancedUnresolved.concat(unresolved);
      if (changed) {
        updated.cards = result;
        afChanged = true;
        advReplacements += replacements;
        advVariableTokenReplacements += variableTokenReplacements || 0;
        console.log('[flowconverter] advanced flow', af.id, 'will change:', replacements, 'occurrence(s) of', oldId, '->', newId);
      }
    }

    if (advancedUnresolved.length) {
      const capabilities = Array.from(new Set(advancedUnresolved.map(item => item.capability))).sort();
      skippedUnresolvedFlows.push({ id: af.id, name: af.name || af.id, type: 'advanced', capabilities });
      console.warn('[flowconverter] skipped advanced flow', af.id, '- unresolved capabilities:', capabilities.join(', '));
      continue;
    }

    if (!afChanged) {
      continue;
    }

    if (!softRun) {
      try {
        await flowApi.updateAdvancedFlow({ id: af.id, advancedflow: updated });
      } catch (e) {
        const error = safeErrorMessage(e);
        failedUpdates.push({ id: af.id, name: af.name || af.id, type: 'advanced', error });
        console.error('[flowconverter] FAILED to update advanced flow', af.id, error);
        continue;
      }
      console.log('[flowconverter] updated advanced flow', af.id);
    }
    totalVariableTokenReplacements += advVariableTokenReplacements;
    updatedAdvancedFlows.push({
      id: af.id,
      name: af.name || af.id,
      replacements: advReplacements,
      variableTokenReplacements: advVariableTokenReplacements,
    });
  }

  console.log('[flowconverter] finished, totalUpdated:', updatedFlows.length + updatedAdvancedFlows.length);

  return {
    message: 'Finished updating flows',
    softRun: !!softRun,
    scopedToFlowIds: flowIds,
    repairMode: mode,
    conversionMode,
    mappedCapabilitiesOnly: conversionMode === 'mapped_capabilities_only',
    capabilityFilters: brokenVariablesOnly ? capabilityFilters : [],
    capabilityFiltersIgnoredForMode: !brokenVariablesOnly && capabilityFilters.length > 0,
    capabilityMapping: capabilityMapping || {},
    onlyUnavailableCards: unavailableOnly,
    onlyBrokenVariables: brokenVariablesOnly,
    totalVariableTokenReplacements,
    debugTokenMatches,
    classMismatchPairs,
    classGuardBypassedForBrokenVariables: classMismatchPairs.length > 0 && brokenVariablesOnly && !classMismatchAllowed,
    allowClassMismatch: classMismatchAllowed,
    allowAmbiguousMerge: !!allowAmbiguousMerge,
    ambiguousFlows,
    skippedAmbiguousFlows,
    skippedUnresolvedFlows,
    updatedFlows,
    updatedAdvancedFlows,
    failedUpdates,
    totalUpdated: updatedFlows.length + updatedAdvancedFlows.length,
  };
}

module.exports = { runFlowConverter };
