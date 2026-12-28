'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { driverId, match, fingerprint, savedFingerprint } = require('./zigbee-identity');

const genericDriver = 'homey:virtualdriverzigbee:driver';
const request = { $socket: false, $cache: false, $timeout: 4000 };
const messages = {
  invalid: 'A fresh snapshot with one valid Zigbee hardware address and driver is required.',
  matched: 'Hardware, device class and original driver match. Review the restore preview before applying.',
  missing: 'The original device is missing. You can start pairing through the saved driver.',
  ambiguous: 'Several devices share this Zigbee address. Automatic selection is unsafe for these endpoints.',
  'wrong-driver': 'The hardware joined through another driver. Use the original app and check again.',
  mismatch: 'The device identity or class differs from the backup. Check the device in Homey.',
  unavailable: 'Install or enable the original app and driver, or pair through that app in Homey and check again.',
  unsupported: 'Homey did not supply the expected driver-specific Zigbee instructions. Pair through the original app in Homey.',
  busy: 'Another pairing session is active. Finish it before trying again.',
  waiting: 'Put only the original device in pairing mode. Waiting for Homey to finish adding it…',
  cancelled: 'Pairing cancelled. Check the device list before retrying.',
  timeout: 'Pairing timed out. Check for a newly added device before retrying.',
  unexpected: 'A different Zigbee device joined. Check the Homey device list. No settings or Flows were changed.',
  lost: 'Homey ended pairing or stopped responding. Check the device list before retrying.',
  unknown: 'Homey did not confirm session creation. Wait for Homey to release pairing before retrying.',
  unconfirmed: 'Could not verify that pairing closed. Check Homey before trying again.',
};

function result(status, extra = {}) {
  return { status, message: messages[status], canStart: status === 'missing', ...extra };
}

async function inventory(api) {
  const devices = await api.devices.getDevices(request);
  if (!devices || typeof devices !== 'object') {
    throw new Error('Cannot read devices.');
  }
  return Object.values(devices);
}

async function hasDriver(api, source) {
  const id = driverId(source);
  if (!id?.startsWith('homey:app:')) {
    return false;
  }
  const drivers = Object.values(await api.drivers.getDrivers(request));
  return drivers.some(d => (d.id === id || `${d.ownerUri || d.uri}:${d.id}` === id)
    && d.ready && d.pair && d.connectivity?.includes('zigbee') && d.userPath === '/pair/vdevice/virtualdriverzigbee/');
}

function optionsFor(session, source) {
  const info = session.zigbee;
  if (session.type !== 'pair' || ![genericDriver, driverId(source)].includes(session.driverId)
    || !session.views?.some(view => view.id === 'add_node') || !info?.driverName || info.installCode) {
    return null;
  }
  for (const [name, key] of [['manufacturerName', 'zb_manufacturer_name'], ['productId', 'zb_product_id']]) {
    const values = [info[name]].flat().filter(value => typeof value === 'string' && value.trim());
    const saved = source.matchCandidates.find(item => item.key === key);
    if (!values.length || (saved && !values.some(value => createHash('sha256').update(value.trim()).digest('hex') === saved.sha256))) {
      return null;
    }
  }
  return { zone: source.zone ?? undefined, manufacturerName: info.manufacturerName, productId: info.productId };
}

function instructionText(instruction, language) {
  let text = instruction;
  if (instruction && typeof instruction === 'object' && !Array.isArray(instruction)) {
    const locale = typeof language === 'string' ? language.toLowerCase() : 'en';
    const translations = new Map(Object.entries(instruction).filter(([, value]) => typeof value === 'string' && value.trim()));
    text = translations.get(locale) || translations.get(locale.split(/[-_]/)[0]) || translations.get('en') || translations.values().next().value;
  }
  if (typeof text !== 'string' || text.length > 8000) {
    return '';
  }
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ' };
  return text.replace(/\r\n?/g, '\n')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?\s*>|<\/(?:p|div)\s*>/gi, '\n')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&(amp|lt|gt|quot|apos|#39|nbsp);/gi, (_, entity) => entities[entity.toLowerCase()])
    .trim();
}

function imagePath(image, driver) {
  const appId = /^homey:app:([a-z0-9][a-z0-9.-]*):/i.exec(driver || '')?.[1];
  if (!appId || typeof image !== 'string' || image.length > 1024) {
    return '';
  }
  const prefix = `/app/${appId}/`;
  let path = image.replace(/^\//, '');
  if (path.startsWith('app/')) {
    if (!image.startsWith(prefix)) {
      return '';
    }
    path = image.slice(prefix.length);
  }
  if (!path.split('/').every(segment => /^[a-z0-9][a-z0-9._-]*$/i.test(segment))
    || !/\.(svg|png|jpe?g|gif|webp|avif)$/i.test(path)) {
    return '';
  }
  return `${prefix}${path}`;
}

function waiting(job) {
  return result('waiting', { sessionId: job.handle, ...(job.guide && { guide: job.guide }) });
}

async function close(drivers, id) {
  try {
    await drivers.deletePairSession({ ...request, id });
  } catch (err) {
    if (err?.statusCode === 404) {
      return true;
    }
  }
  try {
    await drivers.getPairSession({ ...request, id });
    return false;
  } catch (err) {
    return err?.statusCode === 404;
  }
}

class ZigbeeRecovery {
  constructor(openClient, timers, getLanguage = () => 'en') {
    this.openClient = openClient;
    this.timers = timers;
    this.getLanguage = getLanguage;
    this.job = null;
  }

  async check(api, source) {
    const { job } = this;
    if (job) {
      if (job.ready && !job.closing && source.id === job.source.id
        && savedFingerprint(source) === savedFingerprint(job.source) && driverId(source) === driverId(job.source)) {
        return waiting(job);
      }
      return result('busy');
    }
    try {
      const found = match(source, await inventory(api));
      if (found.status === 'missing' && !(await hasDriver(api, source))) {
        return result('unavailable');
      }
      return result(found.status, found);
    } catch {
      return result('unavailable');
    }
  }

  async start(source) {
    if (this.job) {
      return result('busy');
    }
    const job = { handle: randomUUID(), source };
    this.job = job;
    job.starting = this.begin(job);
    return job.starting;
  }

  async begin(job) {
    const { source } = job;
    let failure = 'unavailable';
    try {
      job.api = await this.openClient();
      const devices = await inventory(job.api);
      const found = match(source, devices);
      if (found.status !== 'missing') {
        return this.finish(job, result(found.status, found));
      }
      if (!(await hasDriver(job.api, source))) {
        return this.finish(job, result('unavailable'));
      }
      job.ids = new Set(devices.map(device => device.id));
      const pairsession = { type: 'pair', driverId: driverId(source) };
      if (source.zone) {
        pairsession.zoneId = source.zone;
      }
      if (job.stopping) {
        return this.finish(job, result('cancelled'));
      }
      failure = 'unknown';
      const session = await job.api.drivers.createPairSession({ ...request, pairsession });
      if (typeof session?.id !== 'string' || !session.id) {
        return this.finish(job, result('unknown'));
      }
      job.id = session.id;
      failure = 'unsupported';
      const data = optionsFor(session, source);
      if (!data || job.stopping) {
        return this.finish(job, result(job.stopping ? 'cancelled' : 'unsupported'));
      }
      const { learnmode } = session.zigbee;
      if (learnmode) {
        const instruction = instructionText(learnmode.instruction, this.getLanguage());
        const image = imagePath(learnmode.image, driverId(source));
        if (instruction || image) {
          job.guide = { instruction, image };
        }
      }
      await job.api.drivers.emitPairingEvent({ ...request, id: job.id, event: 'options', data });
      job.ready = true;
      job.deadline = Date.now() + 90000;
      this.arm(job);
      return waiting(job);
    } catch (err) {
      return this.finish(job, result(err?.statusCode === 409 ? 'busy' : failure));
    }
  }

  arm(job) {
    if (job.timer) {
      this.timers.clearTimeout(job.timer);
    }
    const delay = Math.min(18000, job.deadline - Date.now());
    job.timer = this.timers.setTimeout(() => this.finish(job, result('timeout')), delay);
  }

  finish(job, outcome) {
    if (!job.closing) {
      job.closing = this.cleanup(job, outcome);
    }
    return job.closing;
  }

  async cleanup(job, outcome) {
    if (job.timer) {
      this.timers.clearTimeout(job.timer);
    }
    if (job.id && !(await close(job.api.drivers, job.id))) {
      outcome = result('unconfirmed');
    }
    if (job.api) {
      job.api.__token = undefined;
    }
    this.last = { handle: job.handle, outcome };
    this.job = null;
    return outcome;
  }

  async status(handle, cancel = false) {
    const { job } = this;
    if (!job?.ready || job.handle !== handle) {
      return handle && this.last?.handle === handle ? this.last.outcome : result('lost');
    }
    if (job.closing) {
      return job.closing;
    }
    if (cancel || Date.now() >= job.deadline) {
      return this.finish(job, result(cancel ? 'cancelled' : 'timeout'));
    }
    if (!job.poll) {
      this.arm(job);
      job.poll = this.poll(job).finally(() => {
        job.poll = null;
      });
    }
    return job.poll;
  }

  async poll(job) {
    try {
      const devices = await inventory(job.api);
      if (job.closing) {
        return job.closing;
      }
      const found = match(job.source, devices);
      const extra = devices.some(d => !job.ids.has(d.id) && d.id !== found.targetId && (fingerprint(d) || d.flags?.includes('zigbee')));
      if (extra && (found.status === 'missing' || found.status === 'matched')) {
        return this.finish(job, result('unexpected'));
      }
      if (found.status !== 'missing') {
        return this.finish(job, result(found.status, found));
      }
      await job.api.drivers.emitPairingHeartbeat({ ...request, id: job.id });
      return job.closing || waiting(job);
    } catch {
      return this.finish(job, result('lost'));
    }
  }

  async shutdown() {
    const { job } = this;
    if (job) {
      job.stopping = true;
      await job.starting;
      await this.finish(job, result('cancelled'));
    }
  }
}

module.exports = ZigbeeRecovery;
