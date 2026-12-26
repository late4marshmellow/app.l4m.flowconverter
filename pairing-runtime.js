'use strict';

const { createHmac, randomBytes } = require('node:crypto');
const { matchesSavedIdentity } = require('./snapshot');
const { driverId } = require('./zigbee-identity');

const key = randomBytes(32);
const request = { $cache: false, $socket: false, $timeout: 6000 };
const nativeSoftware = new Map([
  ['homey:virtualdrivervirtualbutton:driver', 'button'],
  ['homey:virtualdrivervirtualsocket:driver', 'socket'],
]);
const messages = {
  matched: 'The saved device is already present. Review it as an existing target.',
  ready: 'The original driver found one matching device. Confirm creation to add it.',
  credentials: 'Sign in to the original driver to find the saved device. The driver will receive the credentials.',
  ambiguous: 'The device identity is ambiguous. Check the devices in Homey.',
  missing: 'The driver did not find the saved device. Check its availability or pair in Homey.',
  native: 'Use the original app in Homey to add this device, then select it as the restore target.',
  unavailable: 'Check that the original driver is installed and the Lab key has Devices permission.',
  busy: 'Another pairing session is active. Finish it before trying again.',
  unconfirmed: 'Pairing closure could not be confirmed. Check Homey for a new device and an open session before retrying.',
  stale: 'The pairing preview has changed. Inspect the original driver again.',
  denied: 'Sign-in was unsuccessful. Check your credentials or pair in Homey.',
  unknown: 'Creation could not be verified. Check Homey for a new device before trying again.',
};
let running = false;

function result(status, id, extra = {}) {
  return { status, driverId: id, message: messages[status], canCreate: status === 'ready' || status === 'credentials', ...extra };
}

function signature(...fields) {
  return createHmac('sha256', key).update(JSON.stringify(fields)).digest('hex');
}

async function inventory(api, source, id) {
  const devices = Object.values(await api.devices.getDevices(request));
  const matches = devices.filter(device => driverId(device) === id && matchesSavedIdentity(source, device));
  const [target] = matches;
  let state;
  if (matches.length > 1 || devices.some(device => device.id === source.id && device !== target)
    || (target && (!target.id || target.class !== source.class))) {
    state = result('ambiguous', id);
  } else if (target) {
    state = result('matched', id, { targetId: target.id });
  }
  return { state, devices };
}

function possibleDuplicate(source, devices, id) {
  return devices.some(device => device.id === source.id || (driverId(device) === id
    && device.name === source.name && (device.zone ?? null) === source.zone));
}

function template(session, id) {
  if (session.type !== 'pair' || driverId(session) !== id || !Array.isArray(session.views)) {
    return null;
  }
  const views = session.views.map(view => view?.template);
  if (views.length === 3 && views[0] === 'login_credentials' && views[1] === 'list_devices' && views[2] === 'add_devices') {
    return 'credentials';
  }
  if (views.length === 2 && views[0] === 'list_devices' && ['add_devices', 'add_my_devices'].includes(views[1])) {
    return 'ready';
  }
  return null;
}

async function close(drivers, id) {
  try {
    await drivers.deletePairSession({ ...request, id });
  } catch (error) {
    if (error?.statusCode === 404) {
      return true;
    }
  }
  try {
    await drivers.getPairSession({ ...request, id });
    return false;
  } catch (error) {
    return error?.statusCode === 404;
  }
}

function containsPassword(value, password) {
  if (typeof value === 'string') {
    return Boolean(password && value.includes(password));
  }
  return value && typeof value === 'object' && Object.entries(value)
    .some(([name, item]) => /password|passwd|passphrase/i.test(name) || containsPassword(item, password));
}

async function discover(api, source, session, confirmation) {
  const id = driverId(source);
  const mode = template(session, id);
  if (nativeSoftware.has(id)) {
    return mode === 'ready' && session.views.every(view => view.id === view.template) ?
      recreateSoftware(api, source, session, confirmation) : result('native', id);
  }
  if (!mode) {
    return result('native', id);
  }
  const { drivers } = api;
  const fingerprint = signature(source, id, mode);
  const emit = (event, data) => drivers.emitPairingEvent({ ...request, id: session.id, event, data });
  if (mode === 'credentials') {
    if (!confirmation) {
      return result(mode, id, { fingerprint });
    }
    if (confirmation.fingerprint !== fingerprint) {
      return result('stale', id);
    }
    const { username, password } = confirmation.credentials || {};
    if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password
      || username.length > 512 || password.length > 4096) {
      return result('denied', id);
    }
    try {
      if (await emit('login', { username, password }) !== true) {
        return result('denied', id);
      }
    } catch {
      return result('denied', id);
    }
  }
  const list = await emit('list_devices', {});
  if (!Array.isArray(list)) {
    return result('native', id);
  }
  const hits = list.filter(item => item?.data && matchesSavedIdentity(source, item));
  if (hits.length !== 1) {
    return result(hits.length ? 'ambiguous' : 'missing', id);
  }
  const [candidate] = hits;
  if ((candidate.class && candidate.class !== source.class) || (candidate.driverId && driverId(candidate) !== id)
    || containsPassword(candidate, confirmation?.credentials?.password)) {
    return result('native', id);
  }
  const proof = mode === 'credentials' ? fingerprint : signature(fingerprint, candidate.data);
  if (!confirmation) {
    return result('ready', id, { fingerprint: proof });
  }
  if (confirmation.fingerprint !== proof) {
    return result('stale', id);
  }
  const { state, devices } = await inventory(api, source, id);
  if (state) {
    return state;
  }
  const device = { ...candidate, name: source.name };
  if (source.zone) {
    device.zone = source.zone;
  }
  try {
    await drivers.createPairSessionDevice({ ...request, id: session.id, device });
    const { state: added } = await inventory(api, source, id);
    if (added?.status === 'matched' && !devices.some(old => old.id === added.targetId)) {
      return { status: 'created', targetId: added.targetId };
    }
  } catch {
    return result('unknown', id);
  }
  return result('unknown', id);
}

async function recreateSoftware(api, source, session, confirmation) {
  const id = driverId(source);
  const { drivers } = api;
  const list = await drivers.emitPairingEvent({ ...request, id: session.id, event: 'list_devices', data: {} });
  const [candidate] = Array.isArray(list) ? list : [];
  if (list?.length !== 1 || typeof candidate?.data?.id !== 'string' || !candidate.data.id.trim()
    || Object.keys(candidate.data).length !== 1 || (candidate.class && candidate.class !== source.class)
    || (candidate.driverId && driverId(candidate) !== id) || containsPassword(candidate)) {
    return result('native', id);
  }
  const fingerprint = signature(source, id, 'native-software');
  if (!confirmation) {
    return result('ready', id, { fingerprint, message: 'The original driver can create a new software device. Review the restore before applying.' });
  }
  if (confirmation.fingerprint !== fingerprint) {
    return result('stale', id);
  }
  const before = Object.values(await api.devices.getDevices(request));
  if (possibleDuplicate(source, before, id)) {
    return result('ambiguous', id);
  }
  const device = { name: source.name, data: { id: candidate.data.id } };
  if (source.zone) {
    device.zone = source.zone;
  }
  try {
    await drivers.createPairSessionDevice({ ...request, id: session.id, device });
    const existing = new Set(before.map(item => item.id));
    const after = Object.values(await api.devices.getDevices(request));
    const matches = after.filter(item => !existing.has(item.id) && driverId(item) === id && item.class === source.class
      && item.data?.id === candidate.data.id && item.name === source.name && (!source.zone || item.zone === source.zone));
    if (matches.length === 1 && matches[0].id) {
      return { status: 'created', targetId: matches[0].id };
    }
  } catch {}
  return result('unknown', id);
}

async function run(api, source, confirmation) {
  const id = driverId(source);
  if (running) {
    return result('busy', id);
  }
  running = true;
  try {
    const native = nativeSoftware.get(id) === source.class;
    const candidates = source.matchCandidates || [];
    if (!source.id || !source.class || (!native && (!id?.startsWith('homey:app:') || !candidates.length))
      || candidates.some(item => item.key.startsWith('zb_'))
      || new Set(candidates.map(item => item.key)).size !== candidates.length) {
      return result('native', id);
    }
    const { state, devices } = await inventory(api, source, id);
    if (state) {
      return state;
    }
    if (native && possibleDuplicate(source, devices, id)) {
      return result('ambiguous', id);
    }
    const drivers = Object.values(await api.drivers.getDrivers(request));
    const driver = drivers.find(item => item.id === id || `${item.ownerUri || item.uri}:${item.id}` === id);
    if (!driver?.ready || !driver.pair || driver.deprecated) {
      return result('unavailable', id);
    }
    if (driver.connectivity?.some(value => /zigbee|zwave|z-wave|matter|thread|rf433|infrared/i.test(value))
      || (!native && driver.userPath?.includes('/vdevice/'))) {
      return result('native', id);
    }
    const pairsession = { type: 'pair', driverId: id };
    if (source.zone) {
      pairsession.zoneId = source.zone;
    }
    const session = await api.drivers.createPairSession({ ...request, pairsession });
    if (typeof session?.id !== 'string' || !session.id) {
      return result('unconfirmed', id);
    }
    let outcome;
    try {
      outcome = await discover(api, source, session, confirmation);
    } catch {
      outcome = result('native', id);
    } finally {
      if (!(await close(api.drivers, session.id))) {
        outcome = result('unconfirmed', id);
      }
    }
    return outcome;
  } catch (error) {
    return result(error?.statusCode === 409 ? 'busy' : 'unavailable', id);
  } finally {
    running = false;
  }
}

function inspect(api, source) {
  return run(api, source);
}

async function create(api, source, fingerprint, credentials) {
  if (!fingerprint) {
    throw new Error(messages.stale);
  }
  const outcome = await run(api, source, { fingerprint, credentials });
  if (outcome.status !== 'created') {
    throw new Error(outcome.message);
  }
  return outcome.targetId;
}

module.exports = { inspect, create, closePairingSession: close };
