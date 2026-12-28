'use strict';

const { createHmac, randomBytes } = require('node:crypto');
const restore = require('./restore');
const zigbee = require('./zigbee-identity');
const { matchesSavedIdentity, zigbeePower } = require('./snapshot');
const pairing = require('./pairing-runtime');
const flows = require('./batch-flows');
const library = require('./batch-library');
const zwave = require('./zwave-recovery');
const { dependenciesOf } = require('./batch-backup');

const signingKey = randomBytes(32);
const active = new Set();
const cameraDriver = 'homey:virtualdrivervirtualipcamera:driver';
const inventoryOptions = { $cache: false, $socket: false };

function confirmation(...args) {
  return createHmac('sha256', signingKey).update(JSON.stringify(args)).digest('hex');
}

function compatible(source, target) {
  if (!target || target.class !== source.class) {
    return false;
  }
  const id = zigbee.driverId(source);
  return id && zigbee.driverId(target) === id;
}

function missingCapabilities(source, target) {
  const capabilities = new Set([...(target.capabilities || []), ...Object.keys(target.capabilitiesObj || {})]);
  return source.capabilities.filter(name => !capabilities.has(name));
}

function identify(source, devices) {
  if (zwave.isZwave(source)) {
    return null;
  }
  if (zigbee.savedFingerprint(source)) {
    return zigbee.match(source, devices).targetId;
  }
  if (!source.matchCandidates.length) {
    return null;
  }
  const matches = devices.filter(device => !zwave.isZwave(device) && compatible(source, device) && matchesSavedIdentity(source, device));
  return matches.length === 1 ? matches[0].id : null;
}

function selectTarget(source, targetId, devices, targets) {
  const target = devices.find(device => device.id === targetId);
  if (!compatible(source, target)) {
    throw new Error('Select a device with the original driver and class.');
  }
  zwave.assertTarget(source, target);
  const original = devices.find(device => device.id === source.id);
  if (original && original.id !== targetId) {
    throw new Error('The original device still exists. Select it to continue.');
  }
  if (Object.entries(targets).some(([id, record]) => id !== source.id && record.targetId === targetId)) {
    throw new Error('This replacement is already assigned to another device in the backup.');
  }
  if (zigbee.savedFingerprint(source) && identify(source, devices) !== targetId) {
    throw new Error('The selected Zigbee device does not match the saved hardware and driver.');
  }
  if (targetId !== source.id && missingCapabilities(source, target).length && identify(source, devices) !== targetId) {
    throw new Error('The target lacks saved capabilities and could not be identified as the original device.');
  }
  return target;
}

async function context(api, settings, id) {
  const batch = library.load(settings, id);
  const progress = library.progress(settings, id);
  const devices = Object.values(await api.devices.getDevices(inventoryOptions));
  const records = new Map(batch.devices.map(row => [row.snapshot.device.id, row]));
  return { batch, progress, devices, records };
}

function mappings(ctx) {
  const verified = {};
  for (const [id, value] of Object.entries(ctx.progress.targets)) {
    const entry = ctx.records.get(id);
    if (entry && value.done) {
      try {
        selectTarget(entry.snapshot.device, value.targetId, ctx.devices, ctx.progress.targets);
        verified[id] = value.targetId;
      } catch {}
    }
  }
  let changed;
  do {
    changed = false;
    for (const id of Object.keys(verified)) {
      const row = ctx.records.get(id);
      const group = ctx.devices.find(device => device.id === verified[id]);
      let unresolved = dependencies(ctx, row, verified).length > 0;
      if (!unresolved && row.dependencyKind === 'homey-group') {
        try {
          assertGroupMembers(group, groupMembers(ctx, row, verified));
        } catch {
          unresolved = true;
        }
      }
      if (unresolved) {
        delete verified[id];
        changed = true;
      }
    }
  } while (changed);
  return verified;
}

function dependencies(ctx, entry, verified) {
  return entry.dependencies.filter(id => !verified[id] && !ctx.devices.some(device => device.id === id));
}

function missingDependencies(ctx, entry) {
  return dependencies(ctx, entry, mappings(ctx));
}

function state(id, ctx) {
  const verified = mappings(ctx);
  const rows = [...ctx.records.values()].map(entry => {
    const source = entry.snapshot.device;
    const guidedZigbee = !!zigbee.savedFingerprint(source);
    const row = {
      id: source.id, name: source.name, driverId: zigbee.driverId(source), power: guidedZigbee ? zigbeePower(source) : 'unknown',
    };
    const waitingFor = dependencies(ctx, entry, verified);
    const record = ctx.progress.targets[source.id];
    if (waitingFor.length) {
      return { ...row, status: 'waiting', waitingFor, message: 'Restore or map the required member devices first.' };
    }
    if (verified[source.id]) {
      return { ...row, status: 'restored', targetId: verified[source.id] };
    }
    if (record) {
      return { ...row, status: 'verify', targetId: record.targetId, message: 'Review the saved replacement to resume.' };
    }
    const candidates = ctx.devices.filter(device => compatible(source, device));
    const present = candidates.find(d => d.id === source.id)?.id || identify(source, ctx.devices);
    if (present) {
      return { ...row, status: 'ready', targetId: present };
    }
    return {
      ...row,
      status: entry.dependencyKind === 'homey-group' || (row.driverId === cameraDriver && !!source.settings?.url) ? 'recreate' : 'manual',
      zigbee: guidedZigbee,
      zwaveGuide: zwave.guide(source),
    };
  });
  return { sessionId: id, rows, flowResult: ctx.progress.flowResult };
}

function getRow(ctx, id) {
  const entry = ctx.records.get(id);
  if (!entry) {
    throw new Error('Device is not in this backup.');
  }
  if (missingDependencies(ctx, entry).length) {
    throw new Error('Resolve the member devices before restoring this device.');
  }
  const { snapshot } = entry;
  if (!snapshot.device.settings || !entry.dependencies.length) {
    return snapshot;
  }
  const verified = mappings(ctx);
  const fields = ['parentDeviceId', 'sourceDeviceId', 'targetDeviceId', 'linkedDeviceId'];
  const settings = { ...snapshot.device.settings };
  for (const field of fields) {
    const dependency = settings[field]?.toLowerCase?.();
    if (entry.dependencies.includes(dependency) && verified[dependency]) {
      settings[field] = verified[dependency];
    }
  }
  return { ...snapshot, device: { ...snapshot.device, settings } };
}

async function inspect(api, settings, { sessionId, sourceId }) {
  const ctx = await context(api, settings, sessionId);
  const snapshot = getRow(ctx, sourceId);
  if (ctx.progress.targets[sourceId] || ctx.devices.some(device => device.id === sourceId)) {
    return { status: 'manual', canCreate: false, message: 'Review the existing device or saved replacement before opening pairing.' };
  }
  if (zwave.isZwave(snapshot.device)) {
    return zwave.inspect(api, snapshot.device, pairing.closePairingSession);
  }
  if (zigbee.savedFingerprint(snapshot.device)) {
    return { status: 'native', canCreate: false, message: 'Use guided radio pairing with the original driver.' };
  }
  if (ctx.records.get(sourceId).dependencies.length) {
    return {
      status: 'native', canCreate: false,
      message: 'Use the original app to configure this device with its mapped members, then select it here.',
      inspection: {
        reason: 'The backed-up device depends on other devices and needs member setup in its original app.',
        identityFields: pairing.savedIdentityFields(snapshot.device),
      },
    };
  }
  return pairing.inspect(api, snapshot.device);
}

async function preview(api, settings, { sessionId, sourceId, targetId, fingerprint }) {
  const ctx = await context(api, settings, sessionId);
  const snapshot = getRow(ctx, sourceId);
  const row = !targetId && state(sessionId, ctx).rows.find(item => item.id === sourceId);
  const target = targetId || row.targetId || (row.status === 'recreate' ? 'recreate' : null);
  const previous = ctx.progress.targets[sourceId];
  if (previous?.done && target !== previous.targetId) {
    throw new Error('This backup already restored the source to another target. Keep the saved mapping for its Flow references.');
  }
  const entry = ctx.records.get(sourceId);
  if (target === 'pair') {
    if (ctx.progress.targets[sourceId] || entry.dependencies.length || zwave.isZwave(snapshot.device)
      || zigbee.savedFingerprint(snapshot.device) || typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/i.test(fingerprint)) {
      throw new Error('Inspect the original pairing procedure again.');
    }
    return {
      confirmed: confirmation(sessionId, sourceId, 'pair', fingerprint),
      targetId: target,
      driverId: zigbee.driverId(snapshot.device),
      changes: { pairing: 'Open pairing with the original driver, then verify and restore the replacement.' },
    };
  }
  if (target === 'recreate' && entry.dependencyKind === 'homey-group') {
    const group = groupPlan(ctx, entry);
    return { targetId: target, group, changes: { group }, confirmed: confirmation(sessionId, sourceId, group) };
  }
  if (target !== 'recreate') {
    if (target !== sourceId && ctx.records.has(target)) {
      throw new Error('This target belongs to another source in the backup.');
    }
    const device = selectTarget(snapshot.device, target, ctx.devices, ctx.progress.targets);
    if (entry.dependencyKind === 'homey-group') {
      assertGroupMembers(device, groupMembers(ctx, entry));
    }
  }
  const changes = await restore.preview(api, snapshot, target);
  if (target !== 'recreate') {
    const device = ctx.devices.find(item => item.id === target);
    changes.missingCapabilities = missingCapabilities(snapshot.device, device);
  }
  return { targetId: target, changes, confirmed: confirmation(sessionId, sourceId, target, changes) };
}

function sameMembers(left, right) {
  return left.length === right.length && left.every(id => right.includes(id));
}

function groupMembers(ctx, entry, verified = mappings(ctx)) {
  return entry.dependencies.map(id => verified[id] || id);
}

function assertGroupMembers(device, members) {
  const { dependencies, dependencyKind } = dependenciesOf(device);
  if (dependencyKind !== 'homey-group' || !sameMembers(dependencies, members)) {
    throw new Error('The group members do not match the backup. Review the group in Homey.');
  }
}

function groupPlan(ctx, entry) {
  const { device } = entry.snapshot;
  const deviceIds = groupMembers(ctx, entry);
  if (!device.zone || deviceIds.length < 2 || new Set(deviceIds).size !== deviceIds.length
    || !deviceIds.every(id => ctx.devices.some(member => member.id === id && member.zone === device.zone))) {
    throw new Error('Group members must be available in the saved zone. Check the device mappings.');
  }
  if (ctx.devices.some(existing => existing.id === device.id
    || (compatible(device, existing) && existing.name === device.name && existing.zone === device.zone))) {
    throw new Error('A matching group already exists. Select it to resume.');
  }
  return { name: device.name, class: device.class, zoneId: device.zone, deviceIds };
}

async function recreateGroup(api, ctx, snapshot, group) {
  try {
    await api.call({ method: 'POST', path: '/api/manager/devices/group', body: group, $timeout: 5000 });
    const oldIds = new Set(ctx.devices.map(device => device.id));
    const devices = Object.values(await api.devices.getDevices(inventoryOptions));
    const matches = devices.filter(device => !oldIds.has(device.id) && compatible(snapshot.device, device)
      && device.name === group.name && device.zone === group.zoneId);
    if (matches.length === 1) {
      assertGroupMembers(matches[0], group.deviceIds);
      return matches[0].id;
    }
  } catch {}
  throw new Error('Homey did not confirm group creation. Check the device list before trying again or create it in Homey.');
}

async function locked(id, action) {
  if (active.has(id)) {
    throw new Error('Wait for the current restore operation to finish.');
  }
  active.add(id);
  try {
    return await action();
  } finally {
    active.delete(id);
  }
}

function remove(settings, id) {
  return locked(id, () => library.remove(settings, id));
}

async function apply(api, settings, body, withPairing) {
  const { sessionId, sourceId, confirmed, fingerprint } = body;
  return locked(sessionId, async () => {
    const ctx = await context(api, settings, sessionId);
    const snapshot = getRow(ctx, sourceId);
    const checked = await preview(api, settings, body);
    if (confirmed !== checked.confirmed) {
      throw new Error('Preview this device again before applying changes.');
    }
    let { targetId, changes } = checked;
    if (targetId === 'pair' || checked.group) {
      targetId = checked.group
        ? await recreateGroup(api, ctx, snapshot, checked.group)
        : await withPairing(() => pairing.create(api, snapshot.device, fingerprint, body.credentials));
      ctx.progress.targets[sourceId] = { targetId, done: false };
      await library.checkpoint(settings, sessionId, ctx.progress);
      const devices = Object.values(await api.devices.getDevices(inventoryOptions));
      selectTarget(snapshot.device, targetId, devices, ctx.progress.targets);
      changes = await restore.preview(api, snapshot, targetId);
    } else if (targetId !== 'recreate') {
      ctx.progress.targets[sourceId] = { targetId, done: false };
      await library.checkpoint(settings, sessionId, ctx.progress);
    }
    const onCreated = async id => {
      ctx.progress.targets[sourceId] = { targetId: id, done: false };
      await library.checkpoint(settings, sessionId, ctx.progress);
    };
    const update = () => restore.apply(api, snapshot, targetId, changes.before, onCreated);
    const applied = targetId === 'recreate' ? await withPairing(update) : await update();
    ctx.progress.targets[sourceId] = { targetId: applied.id, done: true };
    await library.checkpoint(settings, sessionId, ctx.progress);
    return read(api, settings, sessionId);
  });
}

async function read(api, settings, id) {
  return state(id, await context(api, settings, id));
}

async function flowPlan(api, settings, id) {
  const ctx = await context(api, settings, id);
  const verified = mappings(ctx);
  let plan;
  try {
    plan = await flows.plan(api, ctx.batch.devices.map(row => row.snapshot), verified, ctx.devices);
  } catch {
    throw new Error('The Flow inventory could not be read. Check Homey and the Lab Flow permission.');
  }
  const confirmed = confirmation(id, verified, plan);
  return { ctx, plan, confirmed };
}

async function previewFlows(api, settings, id) {
  const { plan, confirmed } = await flowPlan(api, settings, id);
  return { confirmed, ready: plan.items.length, deferredIds: plan.deferredIds, deferredReasons: plan.deferredReasons };
}

async function repair(api, settings, { sessionId, confirmed }) {
  return locked(sessionId, async () => {
    const current = await flowPlan(api, settings, sessionId);
    if (current.confirmed !== confirmed) {
      throw new Error('Preview the Flow updates again before applying.');
    }
    await library.checkpoint(settings, sessionId, {
      ...current.ctx.progress,
      flowResult: await flows.apply(api, current.plan),
    });
    return read(api, settings, sessionId);
  });
}

async function sourceForRadio(api, settings, { sessionId, sourceId }) {
  return getRow(await context(api, settings, sessionId), sourceId).device;
}

module.exports = { read, preview, apply, inspect, previewFlows, repair, sourceForRadio, remove };
