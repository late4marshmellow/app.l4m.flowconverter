'use strict';

const { randomBytes, createHmac } = require('node:crypto');
const { supportedSettings, deviceSchema } = require('./snapshot');
const zigbee = require('./zigbee-identity');
const zwave = require('./zwave-recovery');

const deviceId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cameraUri = 'homey:virtualdrivervirtualipcamera';
const cameraDriver = `${cameraUri}:driver`;
const pending = new Set();
const key = randomBytes(32);

function fingerprint(...values) {
  return createHmac('sha256', key).update(JSON.stringify(values)).digest('hex');
}

function matches(left, right) {
  return left?.name === right.name && left?.zone === right.zone;
}

function isCamera(device) {
  return device.class === 'camera' && (device.driverId === cameraDriver
    || (device.driverUri === cameraUri && device.driverId === 'driver'));
}

async function readTarget(api, source, targetId) {
  if (typeof targetId !== 'string' || !deviceId.test(targetId)) {
    throw new Error('Select a valid target device.');
  }
  let target;
  try {
    target = await api.devices.getDevice({ id: targetId, $cache: false });
  } catch {
    throw new Error('Could not read the target device. Check that it exists and the Lab key has Devices access.');
  }
  if (target?.id !== targetId || typeof target.name !== 'string' || (target.zone != null && typeof target.zone !== 'string')) {
    throw new Error('Homey returned incomplete target device details.');
  }
  const originalDriver = zigbee.driverId(source);
  const sameDriver = originalDriver && originalDriver === zigbee.driverId(target);
  if (source.matchCandidates?.some(item => item.key === 'zb_ieee_address')) {
    const found = zigbee.match(source, await inventory(api));
    if (found.targetId !== targetId || zigbee.match(source, [target]).targetId !== targetId) {
      throw new Error('Zigbee hardware, driver and device class must match a single device. Check the match again.');
    }
    return target;
  }
  if (zwave.assertTarget(source, target)) {
    return target;
  }
  if (!sameDriver && !(isCamera(source) && isCamera(target))) {
    throw new Error('Choose a target with the same driver as the backup.');
  }
  if (!source.class || source.class !== target.class) {
    throw new Error('Choose a target with the same device class as the backup.');
  }
  return target;
}

async function settingsPlan(api, source, target) {
  const names = Object.keys(source.settings || {}).sort();
  let schema = null;
  if (names.length && target.settingsObj !== false) {
    try {
      schema = await api.devices.getDeviceSettingsObj({ id: target.id, $cache: false });
    } catch {
      schema = null;
    }
  }
  const types = new Map(deviceSchema(target, schema).map(item => [item.id, item.type]));
  const eligible = supportedSettings({ ...target, settings: { ...target.settings, ...source.settings } }, schema);
  const changedSettings = [];
  const skippedSettings = [];
  for (const name of names) {
    const saved = source.settingsSchema?.find(item => item.id === name);
    const invalidCameraUrl = isCamera(target) && name === 'url' && !cameraUrl(eligible.url);
    if (!Object.hasOwn(eligible, name) || !saved || saved.type !== types.get(name) || invalidCameraUrl) {
      skippedSettings.push(name);
    } else if (target.settings?.[name] !== eligible[name]) {
      changedSettings.push(name);
    }
  }
  return { changedSettings, skippedSettings, current: names.map(name => target.settings?.[name]) };
}

async function inventory(api) {
  try {
    return Object.values(await api.devices.getDevices({ $cache: false }));
  } catch {
    throw new Error('Could not check the device inventory. Check Homey before retrying.');
  }
}

function cameraUrl(value) {
  try {
    const url = new URL(value);
    if (url.hostname && ['http:', 'https:', 'rtsp:', 'rtmp:'].includes(url.protocol)) {
      url.username = '';
      url.password = '';
      url.hash = '';
      return fingerprint(url.href);
    }
  } catch {}
  return null;
}

async function checkCamera(api, snapshot) {
  const source = snapshot.device;
  const url = cameraUrl(source.settings?.url);
  if (snapshot.version !== 2 || !isCamera(source) || !url || !supportedSettings(source, source.settingsSchema).url) {
    throw new Error('Automatic recreation needs a Virtual IP Camera backup with a valid HTTP, HTTPS, RTSP or RTMP URL.');
  }
  const devices = await inventory(api);
  if (devices.some(d => d.id === source.id || (isCamera(d) && (cameraUrl(d.settings?.url) === url || d.name === source.name)))) {
    throw new Error('The original device or a matching camera already exists. Select the existing device instead.');
  }
  return devices;
}

async function preview(api, snapshot, targetId) {
  const { device } = snapshot;
  if (targetId === 'recreate') {
    await checkCamera(api, snapshot);
    const before = { name: null, zone: null, fingerprint: fingerprint(targetId, device) };
    const after = { name: device.name, zone: device.zone };
    return { targetId, before, after, changed: true, changedSettings: Object.keys(device.settings), skippedSettings: [] };
  }
  const target = await readTarget(api, device, targetId);
  const before = { name: target.name, zone: target.zone ?? null };
  const after = { name: device.name, zone: device.zone ?? before.zone };
  const plan = { targetId, before, after, changed: !matches(before, after) };
  if (snapshot.version === 2) {
    const { changedSettings, skippedSettings, current } = await settingsPlan(api, device, target);
    before.fingerprint = fingerprint(targetId, device, current, changedSettings, skippedSettings);
    plan.changedSettings = changedSettings;
    plan.skippedSettings = skippedSettings;
    plan.changed ||= changedSettings.length > 0;
  }
  return plan;
}

async function createCamera(api, snapshot) {
  const { drivers } = api;
  const { name, zone, settings: { url } } = snapshot.device;
  const existing = await checkCamera(api, snapshot);
  const pairsession = { type: 'pair', driverId: cameraDriver };
  if (zone) {
    pairsession.zoneId = zone;
  }
  let session;
  try {
    session = await drivers.createPairSession({ pairsession });
  } catch {
    throw new Error('Could not start Virtual IP Camera pairing. Check that no other pairing session is active.');
  }
  const id = session?.id;
  if (!id || typeof id !== 'string') {
    throw new Error('No camera pairing session ID returned. Check Homey before retrying.');
  }
  try {
    if (session.driverId !== cameraDriver || session.type !== 'pair' || !session.views?.some(view => view.id === 'url')) {
      throw new Error('Unexpected camera pairing session.');
    }
    const candidate = await drivers.emitPairingEvent({ id, event: 'url', data: { url } });
    if (!candidate?.data || candidate.settings?.url !== url) {
      throw new Error('Unexpected camera candidate.');
    }
    const device = { ...candidate, name };
    if (zone) {
      device.zone = zone;
    }
    await drivers.createPairSessionDevice({ id, device });
  } catch {
    throw new Error('Camera creation could not be confirmed. Check for a new camera before retrying.');
  } finally {
    try {
      await drivers.deletePairSession({ id });
    } catch (error) {
      if (error?.statusCode !== 404) {
        throw new Error('Could not close camera pairing. Check Homey for a new camera and an open session before retrying.');
      }
    }
  }
  const oldIds = new Set(existing.map(device => device.id));
  const candidates = (await inventory(api)).filter(device => isCamera(device) && !oldIds.has(device.id)
    && deviceId.test(device.id) && device.settings?.url === url);
  if (candidates.length !== 1) {
    throw new Error('Could not identify a unique new camera. Check Homey before retrying.');
  }
  return candidates[0].id;
}

async function updateTarget(api, snapshot, plan) {
  const { targetId, before, after, changedSettings = [], skippedSettings } = plan;
  const result = { id: targetId, ...after };
  if (skippedSettings) {
    result.skippedSettings = skippedSettings;
  }
  if (!plan.changed) {
    return result;
  }
  const device = {};
  if (after.name !== before.name) {
    device.name = after.name;
  }
  if (after.zone !== before.zone) {
    device.zone = after.zone;
  }
  try {
    if (Object.keys(device).length) {
      await api.devices.updateDevice({ id: targetId, device });
    }
    if (changedSettings.length) {
      const settings = Object.fromEntries(changedSettings.map(name => [name, snapshot.device.settings[name]]));
      await api.devices.setDeviceSettings({ id: targetId, settings });
    }
  } catch {
    throw new Error('Restore could not be confirmed. Some changes may have been saved. Check the target, zone and permissions before retrying.');
  }
  let target;
  try {
    target = await readTarget(api, snapshot.device, targetId);
  } catch {
    throw new Error('The update was sent but could not be verified. Check the target before retrying.');
  }
  const expected = Object.keys(snapshot.device.settings || {}).filter(name => !skippedSettings?.includes(name));
  if (!matches({ name: target.name, zone: target.zone ?? null }, after)
    || expected.some(name => target.settings?.[name] !== snapshot.device.settings[name])) {
    throw new Error('The target does not match the preview after the update. Check the target before retrying.');
  }
  return result;
}

async function apply(api, snapshot, targetId, before, onCreated = async () => {}) {
  if (pending.has(targetId)) {
    throw new Error('This device is already being restored.');
  }
  pending.add(targetId);
  try {
    const plan = await preview(api, snapshot, targetId);
    if (!matches(before, plan.before) || before.fingerprint !== plan.before.fingerprint) {
      throw new Error('The target has changed. Preview the restore again.');
    }
    if (targetId !== 'recreate') {
      return await updateTarget(api, snapshot, plan);
    }
    const id = await createCamera(api, snapshot);
    try {
      await onCreated(id);
      const cameraPlan = await preview(api, snapshot, id);
      return await updateTarget(api, snapshot, cameraPlan);
    } catch {
      throw new Error('The camera was created but restoration was incomplete. Select the new camera and preview again.');
    }
  } finally {
    pending.delete(targetId);
  }
}

module.exports = { preview, apply };
