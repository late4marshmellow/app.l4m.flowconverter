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

function publicIdentifier(value) {
  return typeof value === 'string' && /^[a-z0-9_][a-z0-9_.-]{0,63}$/i.test(value) ? value : undefined;
}

function savedIdentityFields(source) {
  return [...new Set((source.matchCandidates || []).map(item => publicIdentifier(item.key)).filter(Boolean))];
}

function pairingSteps(views) {
  return views.slice(0, 24).flatMap(view => {
    const id = publicIdentifier(view?.id);
    const template = publicIdentifier(view?.template);
    return id || template ? [{ ...(id && { id }), ...(template && { template }) }] : [];
  });
}

function template(steps) {
  const views = steps.map(view => view?.template);
  const [login, list, add] = steps.slice(-3);
  if (login?.template === 'login_credentials' && list?.template === 'list_devices' && add?.template === 'add_devices') {
    const openingViews = steps.slice(0, -3);
    if (!openingViews.length) {
      return 'credentials';
    }
    const ids = steps.map(view => publicIdentifier(view?.id));
    const loginNext = login.navigation?.next;
    const listNext = list.navigation?.next;
    const reachesList = loginNext == null || loginNext === list.id;
    const reachesAdd = listNext == null || listNext === add.id;
    if (ids.every(Boolean) && new Set(ids).size === ids.length && openingViews.every(view => !view.template) && reachesList && reachesAdd) {
      return 'credentials';
    }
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

async function discover(api, source, session, confirmation, hasIdentity) {
  const id = driverId(source);
  const mode = template(session.views);
  const native = nativeSoftware.has(id);
  if (!mode || (native && (mode !== 'ready' || !session.views.every(view => view.id === view.template)))) {
    return result('native', id, { reason: 'The original driver uses a custom or unsupported pairing sequence.' });
  }
  if (native) {
    return recreateSoftware(api, source, session, confirmation);
  }
  if (!hasIdentity) {
    return result('native', id, { reason: 'The driver offers standard pairing steps. This backup lacks a usable device identity for matching.' });
  }
  const { drivers } = api;
  const procedure = session.views.map(view => [view?.id, view?.template, view?.navigation?.next]);
  const fingerprint = signature(source, id, mode, procedure);
  const emit = (event, data) => drivers.emitPairingEvent({ ...request, id: session.id, event, data });
  if (mode === 'credentials') {
    if (!confirmation) {
      const reason = session.views.length > 3
        ? 'The driver offers standard sign-in and discovery after its opening screens.'
        : 'The driver requires sign-in before it can look for the saved device.';
      return result(mode, id, { fingerprint, reason });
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
    return result('native', id, { reason: 'The driver did not return a device list during discovery.' });
  }
  const hits = list.filter(item => item?.data && matchesSavedIdentity(source, item));
  const discovery = { count: list.length, matches: hits.length };
  if (hits.length !== 1) {
    const reason = hits.length ? 'Discovery returned multiple devices with the saved identity.'
      : 'Discovery found no device with the complete saved identity.';
    return result(hits.length ? 'ambiguous' : 'missing', id, { discovery, reason });
  }
  const [candidate] = hits;
  if ((candidate.class && candidate.class !== source.class) || (candidate.driverId && driverId(candidate) !== id)
    || containsPassword(candidate, confirmation?.credentials?.password)) {
    return result('native', id, { discovery, reason: 'The discovered match failed the compatibility or credential safety check.' });
  }
  const proof = mode === 'credentials' ? fingerprint : signature(fingerprint, candidate.data);
  if (!confirmation) {
    return result('ready', id, { fingerprint: proof, discovery, reason: 'Discovery verified one device with the saved identity.' });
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
    return result('native', id, { reason: 'The driver did not offer a single usable software device.' });
  }
  const fingerprint = signature(source, id, 'native-software');
  if (!confirmation) {
    return result('ready', id, {
      fingerprint,
      message: 'The original driver can create a new software device. Review the restore before applying.',
      reason: 'The standard creation step returned one usable software device.',
    });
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

function canInspectWithoutIdentity(id, connectivity, path) {
  if (connectivity.length) {
    return connectivity.every(value => /^(cloud|lan|wifi|wi-fi|ethernet|virtual|software)$/i.test(value));
  }
  const appId = /^homey:app:([a-z0-9_.-]+):/i.exec(id)?.[1];
  return Boolean(appId && path.startsWith(`/app/${appId.toLowerCase()}/drivers/`));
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
    const uniqueIdentityFields = new Set(candidates.map(item => item.key)).size === candidates.length;
    const hasIdentity = candidates.length > 0 && uniqueIdentityFields;
    if (!source.id || !source.class || (!native && !id?.startsWith('homey:app:')) || candidates.some(item => item.key.startsWith('zb_'))) {
      return result('native', id, { reason: 'This backup uses a different recovery path or lacks original driver information.' });
    }
    if (((confirmation || native) && !uniqueIdentityFields) || (confirmation && !native && !hasIdentity)) {
      return result('native', id, { reason: 'This backup lacks a usable device identity for matching.' });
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
      return result('unavailable', id, { reason: 'Homey’s catalog has no active pairing driver for this backup.' });
    }
    const connectivity = [driver.connectivity].flat().filter(value => typeof value === 'string');
    const path = typeof driver.userPath === 'string' ? driver.userPath.toLowerCase() : '';
    if (connectivity.some(value => /zigbee|zwave|z-wave|matter|thread|rf433|infrared/i.test(value)) || (!native && path.includes('/vdevice/'))) {
      return result('native', id, { reason: 'The original driver uses a Homey-managed pairing procedure.' });
    }
    if (!native && !hasIdentity && !canInspectWithoutIdentity(id, connectivity, path)) {
      return result('native', id, { reason: 'This backup lacks a usable identity and the driver catalog does not confirm app-layer pairing.' });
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
    let steps;
    try {
      if (session.type === 'pair' && driverId(session) === id && Array.isArray(session.views)) {
        if (!confirmation) {
          steps = pairingSteps(session.views);
        }
        outcome = await discover(api, source, session, confirmation, hasIdentity);
      } else {
        outcome = result('native', id, { reason: 'Homey returned a session with a different driver or an unrecognized pairing format.' });
      }
    } catch {
      outcome = result('native', id, { reason: 'The driver stopped responding during pairing inspection.' });
    } finally {
      if (!(await close(api.drivers, session.id))) {
        outcome = result('unconfirmed', id);
      }
    }
    return steps ? { ...outcome, steps } : outcome;
  } catch (error) {
    return result(error?.statusCode === 409 ? 'busy' : 'unavailable', id);
  } finally {
    running = false;
  }
}

async function inspect(api, source) {
  const { reason, steps, discovery, ...outcome } = await run(api, source);
  return {
    ...outcome,
    inspection: {
      reason: reason || outcome.message,
      identityFields: savedIdentityFields(source),
      ...(steps && { steps }),
      ...(discovery && { discovery }),
    },
  };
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

module.exports = { inspect, create, closePairingSession: close, savedIdentityFields };
