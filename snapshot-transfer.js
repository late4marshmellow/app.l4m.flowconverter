'use strict';

const { createHash, createCipheriv, createDecipheriv, randomBytes, pbkdf2 } = require('node:crypto');
const derive = require('node:util').promisify(pbkdf2);
const { gzipSync, gunzipSync } = require('node:zlib');

function checksum(bytes) {
  return createHash('sha256').update(bytes).digest('base64url');
}

function encode(snapshot) {
  const bytes = gzipSync(JSON.stringify(snapshot));
  return `FC1.${bytes.toString('base64url')}.${checksum(bytes)}`;
}

function decode(text, limit = 64 * 1024, inputLimit = 256 * 1024) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > inputLimit) {
    throw new Error(inputLimit === 256 * 1024 ? 'Paste a transfer code or JSON snapshot of up to 256 KiB.' : 'Backup transfer is too large.');
  }
  let json = text.trim();
  if (!json.startsWith('{')) {
    const parts = json.replace(/\s/g, '').split('.');
    if (parts.length !== 3 || parts[0] !== 'FC1') {
      throw new Error('Paste a complete FC1 transfer code or snapshot JSON.');
    }
    const bytes = Buffer.from(parts[1], 'base64url');
    if (bytes.toString('base64url') !== parts[1] || checksum(bytes) !== parts[2]) {
      throw new Error('The transfer code is damaged. Copy it again.');
    }
    try {
      json = gunzipSync(bytes, { maxOutputLength: limit }).toString('utf8');
    } catch {
      throw new Error('Invalid or oversized compressed snapshot.');
    }
  }
  try {
    return JSON.parse(json);
  } catch {
    throw new Error('Invalid JSON. Paste the entire snapshot.');
  }
}

function checkPassword(password) {
  if (typeof password !== 'string' || Buffer.byteLength(password) > 4096) {
    throw new Error('Invalid transfer password.');
  }
}

async function exportCode(snapshot, password = '') {
  checkPassword(password);
  const code = encode(snapshot);
  if (password === '') {
    return code;
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await derive(password, salt, 600000, 32, 'sha256');
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([salt, iv, cipher.update(code), cipher.final(), cipher.getAuthTag()]);
    return `FC2.${data.toString('base64url')}`;
  } finally {
    key.fill(0);
  }
}

async function importCode(text, password = '', limit, inputLimit = 256 * 1024) {
  checkPassword(password);
  if (typeof text !== 'string' || Buffer.byteLength(text) > inputLimit || text.trim().startsWith('{')) {
    return decode(text, limit, inputLimit);
  }
  const code = text.replace(/\s/g, '');
  if (!code.startsWith('FC2.')) {
    return decode(code, limit, inputLimit);
  }
  if (!password) {
    throw new Error('Enter the password used to protect this transfer code.');
  }
  const data = Buffer.from(code.slice(4), 'base64url');
  if (data.length <= 44 || data.toString('base64url') !== code.slice(4)) {
    throw new Error('Invalid protected transfer code.');
  }
  const key = await derive(password, data.subarray(0, 16), 600000, 32, 'sha256');
  try {
    const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(16, 28));
    cipher.setAuthTag(data.subarray(-16));
    return decode(Buffer.concat([cipher.update(data.subarray(28, -16)), cipher.final()]).toString(), limit, inputLimit);
  } catch {
    throw new Error('Incorrect password or damaged transfer code.');
  } finally {
    key.fill(0);
  }
}

module.exports = { encode, decode, exportCode, importCode };
