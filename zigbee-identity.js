'use strict';

const { createHash } = require('node:crypto');

const addressKey = 'zb_ieee_address';
const productKeys = ['zb_product_id', 'zb_manufacturer_name'];

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function fingerprint(device) {
  const raw = device?.settings?.[addressKey];
  if (typeof raw !== 'string') {
    return null;
  }
  const address = raw.trim().toLowerCase().replace(/^0x/, '');
  if (!/^(?:[a-f0-9]{16}|[a-f0-9]{2}([:-])[a-f0-9]{2}(?:\1[a-f0-9]{2}){6})$/.test(address)) {
    return null;
  }
  const normalized = address.replace(/[:-]/g, '');
  return /^(0{16}|f{16})$/.test(normalized) ? null : digest(normalized);
}

function candidates(device) {
  const hash = fingerprint(device);
  if (!hash) {
    return [];
  }
  const result = [{ key: addressKey, sha256: hash }];
  for (const key of productKeys) {
    const value = device.settings[key];
    if ((typeof value === 'string' || Number.isSafeInteger(value)) && String(value).trim()) {
      result.push({ key, sha256: digest(String(value).trim()) });
    }
  }
  return result;
}

function savedFingerprint(source) {
  if (!Array.isArray(source?.matchCandidates)) {
    return null;
  }
  for (const key of [addressKey, ...productKeys]) {
    const values = source.matchCandidates.filter(item => item?.key === key);
    if (values.length > 1 || values.some(item => typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256))) {
      return null;
    }
  }
  return source.matchCandidates.find(item => item?.key === addressKey)?.sha256 ?? null;
}

function driverId(device) {
  const id = device?.driverId;
  if (typeof id !== 'string' || !id.trim()) {
    return null;
  }
  if (id.startsWith('homey:')) {
    return id;
  }
  const uri = device.driverUri;
  return typeof uri === 'string' && uri.startsWith('homey:') ? `${uri}:${id}` : null;
}

function match(source, devices) {
  const hash = savedFingerprint(source);
  const driver = driverId(source);
  if (!hash || !driver || !source.id || !source.class || !Array.isArray(devices)) {
    return { status: 'invalid' };
  }
  const hits = devices.filter(device => fingerprint(device) === hash);
  if (hits.length > 1) {
    return { status: 'ambiguous' };
  }
  const [target] = hits;
  if (devices.some(device => device?.id === source.id && device !== target)) {
    return { status: 'mismatch' };
  }
  if (!target) {
    return { status: 'missing' };
  }
  if (!target.id || devices.some(device => device !== target && device?.id === target.id)) {
    return { status: 'ambiguous' };
  }
  if (driverId(target) !== driver) {
    return { status: 'wrong-driver' };
  }
  const current = candidates(target);
  const conflict = current.some(item => source.matchCandidates.some(saved => saved?.key === item.key && saved.sha256 !== item.sha256));
  if (target.class !== source.class || conflict) {
    return { status: 'mismatch' };
  }
  return { status: 'matched', targetId: target.id };
}

module.exports = { fingerprint, candidates, savedFingerprint, driverId, match };
