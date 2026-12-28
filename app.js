'use strict';

const Homey = require('homey');
const crypto = require('crypto');

// AES-256-GCM settings key names.
const ALGO        = 'aes-256-gcm';
const KEY_SETTING = '_tok_key';  // hex-encoded 32-byte AES key
const ENC_SETTING = '_tok_enc';  // JSON { iv, ct, tag } (all base64)
const ACT_SETTING = 'personal_api_token_active'; // boolean flag for UI
const LEGACY_SETTING = 'personal_api_token';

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

class FlowConverterApp extends Homey.App {
  async onUninit() {
    await require('./api').closeZigbee();
  }

  async onInit() {
    this.log('FlowConverterApp is running');

    this._apiKeyEdits = Promise.resolve();

    try {
      // We don't initialize a global HomeyAPIApp anymore to avoid state leakage.
      this.log('App init finished without global HomeyAPIApp');
      await this._migrateOrApplyToken();
    } catch {
      this.error('Failed to initialize API key storage');
    }

    // Inject app instance into API module for ManagerApi handler access.
    try {
      const api = require('./api');
      if (api && typeof api.setApp === 'function') {
        api.setApp(this);
      }
    } catch (e) {
      this.error(`Failed to set app on api module: ${safeErrorMessage(e)}`);
    }

    // Encrypt and apply when a new plain token arrives from the settings page.
    this.homey.settings.on('set', (key) => {
      if (key === LEGACY_SETTING) {
        this._queueApiKeyEdit(async () => {
          const token = await this.homey.settings.get(LEGACY_SETTING);
          if (typeof token === 'string' && token.trim()) {
            await this._storeEncryptedToken(token.trim());
          }
          await this._unsetTokenSetting(LEGACY_SETTING);
          await this._syncApiKeyStatus();
        }).catch(() => this.error('Failed to migrate the API key'));
      }
    });
  }

  // On startup: migrate legacy plain token if needed, otherwise validate encrypted token exists.
  async _migrateOrApplyToken() {
    const plain = await this.homey.settings.get(LEGACY_SETTING);
    const enc   = await this.homey.settings.get(ENC_SETTING);
    if (!enc && typeof plain === 'string' && plain.trim()) {
      await this._storeEncryptedToken(plain.trim());
    }
    await this._unsetTokenSetting(LEGACY_SETTING);
    await this._syncApiKeyStatus();
  }

  // Generate or retrieve the 32-byte AES key, persisting it if new.
  async _getOrCreateEncKey() {
    let keyHex = await this.homey.settings.get(KEY_SETTING);
    if (!keyHex || typeof keyHex !== 'string' || keyHex.length !== 64) {
      keyHex = crypto.randomBytes(32).toString('hex');
      await this.homey.settings.set(KEY_SETTING, keyHex);
      this.log('New AES-256 encryption key generated');
    }
    return Buffer.from(keyHex, 'hex');
  }

  // Encrypt plainToken with AES-256-GCM. Returns a JSON string envelope.
  _encryptToken(keyBuf, plainToken) {
    const iv     = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(ALGO, keyBuf, iv);
    const ct     = Buffer.concat([cipher.update(plainToken, 'utf8'), cipher.final()]);
    const tag    = cipher.getAuthTag();
    return JSON.stringify({
      iv:  iv.toString('base64'),
      ct:  ct.toString('base64'),
      tag: tag.toString('base64'),
    });
  }

  // Decrypt an AES-256-GCM JSON envelope. Throws if auth tag is invalid (tamper detected).
  _decryptToken(keyBuf, encJson) {
    const { iv, ct, tag } = JSON.parse(encJson);
    const decipher = crypto.createDecipheriv(ALGO, keyBuf, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(ct, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  }

  // Load key, decrypt token, zero the key buffer, and return the plaintext.
  // Key is never persisted in memory between calls.
  async _loadAndDecryptToken() {
    const encJson = await this.homey.settings.get(ENC_SETTING);
    if (!encJson) {
      throw new Error('No encrypted token found in settings');
    }
    const keyBuf = await this._getOrCreateEncKey();
    try {
      return this._decryptToken(keyBuf, encJson);
    } finally {
      keyBuf.fill(0);
    }
  }

  // Execute a callback with the decrypted plaintoken.
  // Token is never persisted to any global API instances.
  async _withDecryptedToken(callback) {
    const plainToken = await this._loadAndDecryptToken();
    return await callback(plainToken);
  }

  async _storeEncryptedToken(token) {
    const keyBuf = await this._getOrCreateEncKey();
    try {
      await this.homey.settings.set(ENC_SETTING, this._encryptToken(keyBuf, token));
    } finally {
      keyBuf.fill(0);
    }
  }

  async _unsetTokenSetting(key) {
    if (await this.homey.settings.get(key) != null) {
      await this.homey.settings.unset(key);
    }
  }

  async _syncApiKeyStatus(saved) {
    const active = saved ?? Boolean(await this.homey.settings.get(ENC_SETTING));
    try {
      if (active) {
        if (await this.homey.settings.get(ACT_SETTING) !== true) {
          await this.homey.settings.set(ACT_SETTING, true);
        }
      } else {
        await this._unsetTokenSetting(ACT_SETTING);
      }
    } catch {
      this.error('Failed to sync the legacy API key status');
    }
    return { active };
  }

  _queueApiKeyEdit(edit) {
    const pending = this._apiKeyEdits.then(edit);
    this._apiKeyEdits = pending.catch(() => {});
    return pending;
  }

  async getApiKeyStatus() {
    await this._apiKeyEdits;
    return { active: Boolean(await this.homey.settings.get(ENC_SETTING)) };
  }

  async updateApiKey(token, exclusivePairing) {
    if (token !== null && (typeof token !== 'string' || !token.trim())) {
      throw new Error('Enter a personal API key.');
    }
    return this._queueApiKeyEdit(() => exclusivePairing(async () => {
      try {
        await this._unsetTokenSetting(LEGACY_SETTING);
        if (token === null) {
          await this._unsetTokenSetting(ENC_SETTING);
        } else {
          await this._storeEncryptedToken(token.trim());
        }
        return await this._syncApiKeyStatus(token !== null);
      } catch {
        throw new Error(token === null ? 'Could not clear the API key.' : 'Could not save the API key.');
      }
    }));
  }
}

module.exports = FlowConverterApp;
