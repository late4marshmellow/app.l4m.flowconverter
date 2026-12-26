'use strict';

const driverId = 'homey:app:com.Coderax.NorwegianServices:norwegianflagdays';
let running = false;

function failure(message, error) {
  const code = error?.statusCode;
  return new Error(Number.isInteger(code) ? `${message} (HTTP ${code})` : message);
}

async function closeSession(drivers, id) {
  try {
    await drivers.deletePairSession({ id, $timeout: 4000 });
  } catch (error) {
    if (error?.statusCode !== 404) {
      throw failure('Could not close the test pairing session', error);
    }
  }

  try {
    await drivers.getPairSession({ id, $cache: false, $timeout: 3000 });
  } catch (error) {
    if (error?.statusCode === 404) {
      return;
    }
    throw failure('Could not verify pairing session closure', error);
  }
  throw new Error('The test pairing session is still open');
}

async function discover(drivers) {
  let session;
  try {
    session = await drivers.createPairSession({ pairsession: { type: 'pair', driverId }, $timeout: 5000 });
  } catch (error) {
    if (error?.statusCode === 409) {
      throw new Error('A pairing session is already active. Try again later.');
    }
    if (!error?.statusCode || error.statusCode >= 500 || error.statusCode === 408) {
      throw new Error('Pairing session status unknown. Wait for Homey to release pairing before retrying.');
    }
    throw failure('Could not open Norwegian Services pairing', error);
  }

  const id = session?.id;
  if (typeof id !== 'string' || !id) {
    throw new Error('Homey returned no session ID. Closure could not be verified.');
  }

  try {
    const views = (Array.isArray(session.views) ? session.views : []).map(view => view?.id).filter(view => typeof view === 'string');
    if (session.type !== 'pair' || session.driverId !== driverId || !views.includes('list_devices')) {
      throw new Error('Unexpected pairing driver or views. Discovery skipped.');
    }
    let list;
    try {
      list = await drivers.emitPairingEvent({ id, event: 'list_devices', data: {}, $timeout: 5000 });
    } catch (error) {
      throw failure('Norwegian Services discovery failed', error);
    }
    if (!Array.isArray(list) || list.some(device => typeof device?.name !== 'string')) {
      throw new Error('Unexpected device list from Norwegian Services');
    }
    return { driverId, views, devices: list.map(device => device.name), closed: true };
  } finally {
    await closeSession(drivers, id);
  }
}

module.exports = async function probe(api) {
  if (running) {
    throw new Error('A discovery test is already running');
  }
  running = true;
  try {
    return await discover(api.drivers);
  } finally {
    running = false;
  }
};
