'use strict';

const snapshots = require('./snapshot-store');
const restore = require('./restore');
const transfer = require('./snapshot-transfer');
const flowRepair = require('./restore-flows');
const ZigbeeRecovery = require('./zigbee-recovery');
const batchBackup = require('./batch-backup');
const batchLibrary = require('./batch-library');
const batchRestore = require('./batch-restore');
const { isDeepStrictEqual } = require('node:util');
const { createHmac, randomBytes } = require('node:crypto');
const previewKey = randomBytes(32);

function signature(...fields) {
  return createHmac('sha256', previewKey).update(JSON.stringify(fields)).digest('hex');
}

function summary(snapshot) {
  const { settings, ...device } = snapshot.device;
  return { ...snapshot, device: { ...device, savedSettingKeys: Object.keys(settings) } };
}

async function present(snapshot) {
  if (snapshot.version === 1) {
    return snapshot;
  }
  const sealed = await snapshots.seal(getApp().homey.settings, snapshot);
  return { ...summary(snapshot), sealed };
}

function unpack(value) {
  const { backupName, sealed, ...displayed } = value ?? {};
  if (!sealed) {
    return snapshots.validate(backupName === undefined ? value : displayed);
  }
  const snapshot = snapshots.unseal(getApp().homey.settings, sealed);
  if (!isDeepStrictEqual(displayed, summary(snapshot))) {
    throw new Error('Snapshot details changed. Load the snapshot again.');
  }
  return snapshot;
}

// Allow app to inject its instance for reliable access.
let __APP_INSTANCE = null;

function redactSecrets(value) {
  const text = String(value || '');
  return text
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/ig, '$1[REDACTED]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+\/-]+=*/g, '$1[REDACTED]')
    .replace(/(personal_api_token\s*[:=]\s*)[^\s,;]+/ig, '$1[REDACTED]')
    .replace(/([?&](?:token|api[_-]?key|authorization)=)[^&\s]+/ig, '$1[REDACTED]');
}

function safeErrorMessage(err) {
  const raw = err && err.message ? err.message : String(err || 'Unknown error');
  return redactSecrets(raw);
}

function getApp() {
  if (!__APP_INSTANCE) {
    throw new Error('App instance not initialized');
  }
  return __APP_INSTANCE;
}

function getHomeyApi() {
  if (!__APP_INSTANCE) {
    throw new Error('App instance not initialized');
  }
  const { HomeyAPIApp } = require('homey-api');
  return new HomeyAPIApp({ homey: __APP_INSTANCE.homey });
}

// Wrap a callback to load/decrypt the token for the duration of homeyApi calls.
async function withToken(callback) {
  const app = getApp();
  if (app._withDecryptedToken) {
    return await app._withDecryptedToken(async (plainToken) => {
      const { HomeyAPIApp } = require('homey-api');
      const tempApi = new HomeyAPIApp({ homey: app.homey });
      tempApi.__token = plainToken;
      try {
        return await callback(tempApi);
      } finally {
        tempApi.__token = undefined;
      }
    });
  }
  // Fallback if method not available.
  return await callback(getHomeyApi());
}

function buildDeviceCapabilityMap(devicesObj) {
  const map = new Map();
  for (const d of Object.values(devicesObj || {})) {
    if (!d || !d.id) {
      continue;
    }
    const caps = new Set();
    if (Array.isArray(d.capabilities)) {
      d.capabilities.forEach(c => caps.add(String(c).toLowerCase()));
    }
    if (d.capabilitiesObj && typeof d.capabilitiesObj === 'object') {
      Object.keys(d.capabilitiesObj).forEach(c => caps.add(String(c).toLowerCase()));
    }
    map.set(String(d.id).toLowerCase(), caps);
  }
  return map;
}

function collectTokens(obj, maxMatches = 5000) {
  const tokenRegex = /homey:device:([0-9a-f-]{36})\|([a-z0-9_.\-]+)/gi;
  const matches = [];
  const visited = new WeakSet();

  function walk(value) {
    if (matches.length >= maxMatches) {
      return;
    }
    if (value !== null && typeof value === 'object') {
      if (visited.has(value)) return;
      visited.add(value);
    }
    if (typeof value === 'string') {
      tokenRegex.lastIndex = 0;
      let m;
      while ((m = tokenRegex.exec(value)) !== null) {
        matches.push({
          deviceId: String(m[1] || '').toLowerCase(),
          capability: String(m[2] || ''),
        });
        if (matches.length >= maxMatches) {
          break;
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(item => walk(item));
      return;
    }
    if (value && typeof value === 'object') {
      Object.keys(value).forEach(key => walk(value[key]));
    }
  }

  walk(obj);
  return matches;
}

function flowContainsDeviceRef(flowObj, deviceId) {
  const id = String(deviceId || '').toLowerCase().trim();
  if (!id) {
    return false;
  }
  const haystack = JSON.stringify(flowObj || {}).toLowerCase();
  return haystack.includes(`homey:device:${id}`);
}

async function openLabClient() {
  const app = getApp();
  return app._withDecryptedToken(async token => {
    if (!token || !token.trim()) {
      throw new Error('Save a Lab API key first.');
    }
    const { HomeyAPIApp } = require('homey-api');
    class LabClient extends HomeyAPIApp {
      async login() {
        throw new Error('Check the Lab API key.');
      }

      call(options) {
        return super.call({ ...options, retryAfterRefresh: true });
      }
    }
    const client = new LabClient({
      homey: { api: { getLocalUrl: () => app.homey.api.getLocalUrl() } },
    });
    client.__token = token;
    return client;
  });
}

async function withLabKey(callback) {
  const client = await openLabClient();
  try {
    return await callback(client);
  } finally {
    client.__token = undefined;
  }
}

const zigbee = new ZigbeeRecovery(openLabClient, {
  setTimeout: (callback, delay) => getApp().homey.setTimeout(callback, delay),
  clearTimeout: timer => getApp().homey.clearTimeout(timer),
}, () => getApp().homey.i18n?.getLanguage?.());
let otherPairing = false;

async function exclusivePairing(callback) {
  if (otherPairing || zigbee.job) {
    throw new Error('Finish the current pairing session first.');
  }
  otherPairing = true;
  try {
    return await callback();
  } finally {
    otherPairing = false;
  }
}

function getSettings() {
  return getApp().homey.settings;
}

async function presentBatch(batch) {
  const flowCount = field => new Set(batch.devices.flatMap(({ snapshot }) => (snapshot[field] || []).map(flow => flow.id))).size;
  return {
    batch: await batchLibrary.seal(getSettings(), batch),
    summary: {
      createdAt: batch.createdAt,
      flows: flowCount('flows'),
      advancedFlows: flowCount('advancedFlows'),
      devices: batch.devices.map(({ snapshot, dependencies, dependencyKind }) => {
        const { id, name, driverId, settings } = snapshot.device;
        return {
          id, name, driverId, dependencies, dependencyKind,
          settingsCount: settings ? Object.keys(settings).length : null,
          warnings: snapshot.warnings,
        };
      }),
    },
  };
}

module.exports = {
  async apiKeyStatus() {
    return getApp().getApiKeyStatus();
  },
  async apiKeyUpdate({ body } = {}) {
    return getApp().updateApiKey(body?.token, exclusivePairing);
  },
  async batchCapture({ body } = {}) {
    return presentBatch(await withLabKey(client => batchBackup.capture(client, body?.ids, body?.includeDependencies === true)));
  },
  async batchSave({ body } = {}) {
    return batchLibrary.save(getSettings(), batchLibrary.unseal(getSettings(), body?.batch), body?.name);
  },
  async batchList() {
    return batchLibrary.list(getSettings());
  },
  async batchLoad({ query } = {}) {
    const { batch, ...label } = batchLibrary.loadEntry(getSettings(), query?.id);
    return { id: query?.id, ...label, ...await presentBatch(batch) };
  },
  async batchDelete({ body } = {}) {
    return exclusivePairing(() => batchRestore.remove(getSettings(), body?.id));
  },
  async batchExport({ body } = {}) {
    const batch = batchLibrary.unseal(getSettings(), body?.batch);
    return { code: await transfer.exportCode(batch, body?.password) };
  },
  async batchImport({ body } = {}) {
    const value = await transfer.importCode(body?.code, body?.password, batchLibrary.limit, batchLibrary.limit * 2);
    const batch = value?.format === 'flowconverter-batch' ? value : {
      format: 'flowconverter-batch',
      version: 1,
      createdAt: value?.createdAt,
      devices: [{ snapshot: value, dependencies: [] }],
    };
    return presentBatch(batchBackup.validate(batch));
  },
  async importBackup({ body } = {}) {
    const value = await transfer.importCode(body?.code, body?.password, batchLibrary.limit, batchLibrary.limit * 2);
    if (value?.format === 'flowconverter-batch') {
      return { kind: 'multiple', ...await presentBatch(batchBackup.validate(value)) };
    }
    return { kind: 'single', snapshot: await present(snapshots.validate(value)) };
  },
  async batchOpen({ body } = {}) {
    const settings = getSettings();
    let id = body?.id;
    if (id) {
      if (body.batch && !isDeepStrictEqual(batchLibrary.load(settings, id), batchLibrary.unseal(settings, body.batch))) {
        throw new Error('Load this backup again before restoring.');
      }
    } else {
      ({ id } = await batchLibrary.save(settings, batchLibrary.unseal(settings, body?.batch), body?.name));
    }
    return withLabKey(client => batchRestore.read(client, settings, id));
  },
  async batchState({ query } = {}) {
    return withLabKey(client => batchRestore.read(client, getSettings(), query?.sessionId));
  },
  async batchPreview({ body } = {}) {
    return withLabKey(client => batchRestore.preview(client, getSettings(), body || {}));
  },
  async batchApply({ body } = {}) {
    return withLabKey(client => batchRestore.apply(client, getSettings(), body || {}, exclusivePairing));
  },
  async batchPairInspect({ body } = {}) {
    return exclusivePairing(() => withLabKey(client => batchRestore.inspect(client, getSettings(), body || {})));
  },
  async batchZigbeeStart({ body } = {}) {
    const source = await withLabKey(client => batchRestore.sourceForRadio(client, getSettings(), body || {}));
    if (otherPairing) {
      throw new Error('Finish the current pairing session first.');
    }
    return zigbee.start(source);
  },
  async batchFlowPreview({ body } = {}) {
    return withLabKey(client => batchRestore.previewFlows(client, getSettings(), body?.sessionId));
  },
  async batchRepair({ body } = {}) {
    return withLabKey(client => batchRestore.repair(client, getSettings(), body || {}));
  },
  async zigbeeCheck({ body } = {}) {
    const snapshot = unpack(body?.snapshot);
    return withLabKey(client => zigbee.check(client, snapshot.device));
  },
  async zigbeeStart({ body } = {}) {
    if (otherPairing) {
      throw new Error('Finish the current pairing session first.');
    }
    return zigbee.start(unpack(body?.snapshot).device);
  },
  async zigbeeStatus({ body } = {}) {
    return zigbee.status(body?.sessionId);
  },
  async zigbeeCancel({ body } = {}) {
    return zigbee.status(body?.sessionId, true);
  },
  async listSnapshots() {
    return snapshots.list(getApp().homey.settings);
  },
  async saveSnapshot({ body } = {}) {
    return snapshots.save(getApp().homey.settings, unpack(body?.snapshot), body?.name);
  },
  async loadSnapshot({ query } = {}) {
    const { snapshot, ...label } = snapshots.loadEntry(getApp().homey.settings, query?.id);
    return { ...await present(snapshot), ...label };
  },
  async removeSnapshot({ body } = {}) {
    return snapshots.remove(getApp().homey.settings, body?.id);
  },
  async importSnapshot({ body } = {}) {
    return present(snapshots.validate(await transfer.importCode(body?.json, body?.password)));
  },
  async exportSnapshot({ body } = {}) {
    return { code: await transfer.exportCode(unpack(body?.snapshot), body?.password) };
  },
  async previewRestore({ body } = {}) {
    const snapshot = unpack(body?.snapshot);
    const { targetId } = body;
    const enabled = body.repairFlows === true;
    return withLabKey(async client => {
      const plan = await restore.preview(client, snapshot, targetId);
      if (plan.changedSettings?.includes('url') && snapshot.device.class === 'camera') {
        try {
          const stream = new URL(snapshot.device.settings.url);
          plan.cameraEndpoint = `${stream.protocol}//${stream.host}`;
        } catch {
          throw new Error('The saved camera address is invalid.');
        }
      }
      const items = await flowRepair.plan(client, snapshot, targetId, enabled);
      if (enabled) {
        plan.before.flowDigest = signature(items);
        const advancedFlows = items.filter(item => item.advanced).length;
        const captured = (snapshot.flows?.length || 0) + (snapshot.advancedFlows?.length || 0);
        plan.flowPlan = {
          flows: items.length - advancedFlows,
          advancedFlows,
          missingOrNoLongerReferencing: captured - items.length,
          incompleteBackup: !snapshot.flows || !snapshot.advancedFlows,
        };
        plan.changed ||= items.length > 0;
      }
      return { ...plan, previewId: signature(snapshot, targetId, plan.before, enabled) };
    });
  },
  async applyRestore({ body } = {}) {
    const snapshot = unpack(body?.snapshot);
    const { targetId, before } = body;
    const enabled = body.repairFlows === true;
    if (body.previewId !== signature(snapshot, targetId, before, enabled)) {
      throw new Error('Preview this snapshot and target again before applying.');
    }
    return withLabKey(async client => {
      const items = await flowRepair.plan(client, snapshot, targetId, enabled);
      if (enabled && signature(items) !== before.flowDigest) {
        throw new Error('Flows changed. Preview the restore again.');
      }
      const apply = () => restore.apply(client, snapshot, targetId, before);
      const result = targetId === 'recreate' ? await exclusivePairing(apply) : await apply();
      if (enabled) {
        result.flowResult = await flowRepair.repair(client, items, snapshot.device.id, result.id);
      }
      return result;
    });
  },
  async backupDevices() {
    return withLabKey(require('./snapshot').listDevices);
  },
  async backupDevice({ query } = {}) {
    return present(await withLabKey(client => require('./snapshot').snapshotDevice(client, query?.id)));
  },

  async getDevices({ query } = {}) {
    try {
      const q = query && query.q ? String(query.q).toLowerCase().trim() : '';
      const limit = query && query.limit ? Math.max(1, parseInt(query.limit, 10) || 200) : 200;

      const devices = await withToken(async (homeyApi) => {
        const devicesObj = await homeyApi.devices.getDevices();
        let devList = Object.values(devicesObj || {});

        if (q) {
          devList = devList.filter(d => {
            const s = `${d.id} ${d.name || ''} ${d.driverId || ''}`.toLowerCase();
            return s.includes(q);
          });
        }

        return devList.slice(0, limit).map(d => ({ id: d.id, name: d.name }));
      });

      return devices;
    } catch (err) {
      throw new Error(`Failed to fetch devices: ${safeErrorMessage(err)}`);
    }
  },

  async getOrphanedDevices() {
    try {
      const orphaned = await withToken(async (homeyApi) => {
        const devicesObj = await homeyApi.devices.getDevices();
        const knownIds = new Set(Object.values(devicesObj || {}).map(d => d.id).filter(Boolean));

        const foundIds = new Map();

        function scanObj(obj, flowName) {
          const UUID_RE = /homey:device:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
          const str = JSON.stringify(obj);
          let m;
          while ((m = UUID_RE.exec(str)) !== null) {
            const uuid = m[1].toLowerCase();
            if (!foundIds.has(uuid)) {
              foundIds.set(uuid, new Set());
            }
            foundIds.get(uuid).add(flowName);
          }
        }

        const [flowsRaw, advancedRaw] = await Promise.all([
          homeyApi.flow.getFlows().catch(() => ({})),
          homeyApi.flow.getAdvancedFlows().catch(() => ({})),
        ]);

        for (const f of Object.values(flowsRaw || {})) {
          scanObj(f, f.name || f.id);
        }
        for (const af of Object.values(advancedRaw || {})) {
          scanObj(af, af.name || af.id);
        }

        const result = [];
        for (const [uuid, flows] of foundIds.entries()) {
          if (!knownIds.has(uuid)) {
            result.push({ id: uuid, flows: Array.from(flows) });
          }
        }
        result.sort((a, b) => a.id.localeCompare(b.id));
        return result;
      });

      return orphaned;
    } catch (err) {
      throw new Error(`getOrphanedDevices failed: ${safeErrorMessage(err)}`);
    }
  },

  async getFlowList({ query } = {}) {
    try {
      const q = query && query.q ? String(query.q).toLowerCase().trim() : '';
      const limit = query && query.limit ? Math.max(1, parseInt(query.limit, 10) || 200) : 200;
      const oldId = query && query.oldId ? String(query.oldId).toLowerCase().trim() : '';
      const newId = query && query.newId ? String(query.newId).toLowerCase().trim() : '';

      const result = await withToken(async (homeyApi) => {

        const [flowsRaw, advancedRaw] = await Promise.all([
          homeyApi.flow.getFlows().catch(() => ({})),
          homeyApi.flow.getAdvancedFlows().catch(() => ({})),
        ]);

        let flows = [
          ...Object.values(flowsRaw || {}).map(f => ({ id: f.id, name: f.name || f.id, type: 'flow', raw: f })),
          ...Object.values(advancedRaw || {}).map(f => ({ id: f.id, name: f.name || f.id, type: 'advanced', raw: f })),
        ];

        if (oldId || newId) {
          flows = flows.filter(f => {
            const hasOld = oldId ? flowContainsDeviceRef(f.raw, oldId) : false;
            const hasNew = newId ? flowContainsDeviceRef(f.raw, newId) : false;
            return hasOld || hasNew;
          });
        }

        if (q) {
          flows = flows.filter(f => `${f.id} ${f.name} ${f.type}`.toLowerCase().includes(q));
        }

        flows.sort((a, b) => a.name.localeCompare(b.name));
        return flows.slice(0, limit).map(f => ({ id: f.id, name: f.name, type: f.type }));
      });

      return result;
    } catch (err) {
      throw new Error(`Failed to fetch flows: ${safeErrorMessage(err)}`);
    }
  },

  async getFlowListNoSlash(args = {}) {
    return this.getFlowList(args);
  },

  async getCapabilityList({ query } = {}) {
    try {
      const q = query && query.q ? String(query.q).toLowerCase().trim() : '';
      const limit = query && query.limit ? Math.max(1, parseInt(query.limit, 10) || 200) : 200;
      const oldId = query && query.oldId ? String(query.oldId).toLowerCase().trim() : '';
      const newId = query && query.newId ? String(query.newId).toLowerCase().trim() : '';

      if (!oldId) {
        return [];
      }

      const result = await withToken(async (homeyApi) => {
        const [devicesObj, flowsRaw, advancedRaw] = await Promise.all([
          homeyApi.devices.getDevices(),
          homeyApi.flow.getFlows().catch(() => ({})),
          homeyApi.flow.getAdvancedFlows().catch(() => ({})),
        ]);

        const capabilityMap = buildDeviceCapabilityMap(devicesObj || {});
        const oldCaps = capabilityMap.get(oldId) || new Set();
        const newCaps = capabilityMap.get(newId) || new Set();
        const out = new Set(oldCaps);
        const tokenMeta = new Map();
        const sources = [
          ...Object.values(flowsRaw || {}),
          ...Object.values(advancedRaw || {}),
        ];

        for (const source of sources) {
          const tokens = collectTokens(source, 5000);
          for (const token of tokens) {
            if (token.deviceId !== oldId) {
              continue;
            }
            const { capability } = token;
            if (capability) {
              const capabilityNorm = String(capability).toLowerCase();
              out.add(capabilityNorm);
              const next = tokenMeta.get(capabilityNorm) || { inTokens: false, sourceBroken: false };
              next.inTokens = true;
              next.sourceBroken = next.sourceBroken || !oldCaps.has(capabilityNorm);
              tokenMeta.set(capabilityNorm, next);
            }
          }
        }

        let capabilities = Array.from(out).sort((a, b) => a.localeCompare(b));
        if (q) {
          capabilities = capabilities.filter(c => c.toLowerCase().includes(q));
        }
        return {
          capabilities: capabilities.slice(0, limit).map(capability => {
            const capabilityNorm = String(capability || '').toLowerCase();
            const meta = tokenMeta.get(capabilityNorm) || { inTokens: false, sourceBroken: false };
            const convertible = newCaps.has(capabilityNorm);
            return {
              id: capabilityNorm,
              name: capabilityNorm,
              convertible,
              inTokens: !!meta.inTokens,
              sourceBroken: !!meta.sourceBroken,
            };
          }),
          newDeviceCapabilities: Array.from(newCaps).sort((a, b) => a.localeCompare(b)),
          oldCapabilities: Array.from(out).sort((a, b) => a.localeCompare(b)),
        };
      });

      return result;
    } catch (err) {
      throw new Error(`Failed to fetch old-device token capabilities: ${safeErrorMessage(err)}`);
    }
  },

  async getCapabilityDebug({ query } = {}) {
    try {
      const oldId = query && query.oldId ? String(query.oldId).toLowerCase().trim() : '';
      const newId = query && query.newId ? String(query.newId).toLowerCase().trim() : '';

      if (!oldId || !newId) {
        return {
          ok: false,
          reason: 'missing-old-or-new-id',
          oldId,
          newId,
        };
      }

      const result = await withToken(async (homeyApi) => {
        const [devicesObj, flowsRaw, advancedRaw] = await Promise.all([
          homeyApi.devices.getDevices(),
          homeyApi.flow.getFlows().catch(() => ({})),
          homeyApi.flow.getAdvancedFlows().catch(() => ({})),
        ]);

        const capabilityMap = buildDeviceCapabilityMap(devicesObj || {});
        const oldCaps = capabilityMap.get(oldId) || new Set();
        const newCaps = capabilityMap.get(newId) || new Set();

        const sources = [
          ...Object.values(flowsRaw || {}),
          ...Object.values(advancedRaw || {}),
        ];

        const tokenCapsForOld = new Set();
        let tokenCountForOld = 0;
        let totalTokenCount = 0;

        for (const source of sources) {
          const tokens = collectTokens(source, 5000);
          totalTokenCount += tokens.length;
          for (const token of tokens) {
            if (token.deviceId !== oldId) {
              continue;
            }
            tokenCountForOld += 1;
            tokenCapsForOld.add(String(token.capability || ''));
          }
        }

        const intersection = Array.from(tokenCapsForOld).filter(c => newCaps.has(String(c).toLowerCase()));

        return {
          ok: true,
          oldId,
          newId,
          oldDeviceKnown: capabilityMap.has(oldId),
          newDeviceKnown: capabilityMap.has(newId),
          oldCapabilityCount: oldCaps.size,
          newCapabilityCount: newCaps.size,
          totalScannedFlows: sources.length,
          totalScannedTokens: totalTokenCount,
          tokenCountForOld,
          tokenCapabilityCountForOld: tokenCapsForOld.size,
          intersectionCount: intersection.length,
          sampleOldTokenCapabilities: Array.from(tokenCapsForOld).slice(0, 20),
          sampleNewCapabilities: Array.from(newCaps).slice(0, 20),
          sampleIntersection: intersection.slice(0, 20),
        };
      });

      return result;
    } catch (err) {
      return {
        ok: false,
        reason: 'exception',
        message: safeErrorMessage(err),
      };
    }
  },

  async getCapabilityDebugNoSlash(args = {}) {
    return this.getCapabilityDebug(args);
  },

  async getCapabilityListNoSlash(args = {}) {
    return this.getCapabilityList(args);
  },

  async runConverter({ body } = {}) {
    try {
      const {
        oldIds,
        newIds,
        softRun,
        flowIds,
        allowAmbiguousMerge,
        repairMode,
        capabilityFilters,
        allowClassMismatch,
        capabilityMapping,
        conversionMode,
      } = body || {};

      const result = await withToken(async (homeyApi) => {
        const { runFlowConverter } = require('./flowconverter');
        return await runFlowConverter({
          Homey: homeyApi,
          oldIds: oldIds || [],
          newIds: newIds || [],
          flowIds: Array.isArray(flowIds) ? flowIds : [],
          repairMode: typeof repairMode === 'string' ? repairMode : 'standard',
          capabilityFilters: Array.isArray(capabilityFilters) ? capabilityFilters : [],
          capabilityMapping: typeof capabilityMapping === 'object' ? capabilityMapping : {},
          conversionMode: typeof conversionMode === 'string' ? conversionMode : undefined,
          allowClassMismatch: !!allowClassMismatch,
          allowAmbiguousMerge: !!allowAmbiguousMerge,
          softRun: !!softRun,
        });
      });

      return result;
    } catch (err) {
      throw new Error(`Converter failed: ${safeErrorMessage(err)}`);
    }
  },
};

Object.defineProperty(module.exports, 'closeZigbee', { value: () => zigbee.shutdown() });

// Expose setter as non-enumerable so ManagerApi doesn't treat it as an HTTP endpoint.
Object.defineProperty(module.exports, 'setApp', {
  value(app) {
    __APP_INSTANCE = app;
  },
  enumerable: false,
  writable: true,
  configurable: true,
});
