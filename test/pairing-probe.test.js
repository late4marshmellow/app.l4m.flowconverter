'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { HomeyAPIApp } = require('homey-api');
const probe = require('../pairing-probe');

const driverId = 'homey:app:com.Coderax.NorwegianServices:norwegianflagdays';
const path = '/api/manager/drivers/pairsession';
const session = { id: 'test', type: 'pair', driverId, views: [{ id: 'list_devices' }, { id: 'add_my_devices' }] };

function mockApi({ open = session, list = [], check = 404, close = null } = {}) {
  const api = new HomeyAPIApp({ homey: {} });
  const calls = [];
  api.call = async ({ method, path: url, body }) => {
    calls.push({ method, url, body });
    const response = {
      [`POST ${path}`]: open,
      [`POST ${path}/test/emit`]: list,
      [`DELETE ${path}/test`]: close,
      [`GET ${path}/test`]: check,
    }[`${method} ${url}`];
    if (typeof response === 'number') {
      throw Object.assign(new Error('private detail'), { statusCode: response });
    }
    return response;
  };
  return { api, calls };
}

test('discovers names only and verifies closure through the installed client', async () => {
  const { api, calls } = mockApi({ list: [{ name: 'Flag Days', data: { password: 'private' } }] });
  assert.deepEqual(await probe(api), { driverId, views: ['list_devices', 'add_my_devices'], devices: ['Flag Days'], closed: true });
  assert.deepEqual(calls.map(call => [call.method, call.url]), [
    ['POST', path],
    ['POST', `${path}/test/emit`],
    ['DELETE', `${path}/test`],
    ['GET', `${path}/test`],
  ]);
  assert.deepEqual(calls[0].body, { type: 'pair', driverId });
  assert.deepEqual(calls[1].body, { event: 'list_devices', data: {} });
});

test('accepts an empty discovery result', async () => {
  assert.deepEqual((await probe(mockApi().api)).devices, []);
});

test('does not retry or guess a session ID when pairing times out', async () => {
  const { api, calls } = mockApi({ open: 504 });
  await assert.rejects(probe(api), /status unknown/);
  assert.equal(calls.length, 1);
});

test('leaves pre-existing sessions untouched', async () => {
  const { api, calls } = mockApi({ open: 409 });
  await assert.rejects(probe(api), /already active/);
  assert.equal(calls.length, 1);
});

test('verifies cleanup on errors and excludes raw error details', async () => {
  const { api, calls } = mockApi({ list: 403 });
  await assert.rejects(probe(api), { message: 'Norwegian Services discovery failed (HTTP 403)' });
  assert.deepEqual(calls.map(call => call.method), ['POST', 'POST', 'DELETE', 'GET']);
});

test('skips discovery on an unexpected session', async () => {
  const { api, calls } = mockApi({ open: { ...session, driverId: 'another' } });
  await assert.rejects(probe(api), /Discovery skipped/);
  assert.deepEqual(calls.map(call => call.method), ['POST', 'DELETE', 'GET']);
});

test('rejects unconfirmed session cleanup', async () => {
  await assert.rejects(probe(mockApi({ check: 403 }).api), /Could not verify/);
  await assert.rejects(probe(mockApi({ check: session }).api), /still open/);
  await assert.rejects(probe(mockApi({ close: 500 }).api), /Could not close/);
});

test('blocks concurrent sessions while discovery is in progress', async () => {
  const { api, calls } = mockApi();
  await Promise.all([probe(api), assert.rejects(probe(api), /already running/)]);
  assert.equal(calls.filter(call => call.url === path).length, 1);
});
