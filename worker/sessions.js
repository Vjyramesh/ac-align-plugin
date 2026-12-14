import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { HttpError } from './config.js';

export const identifier = () => randomBytes(32).toString('hex');
export const validIdentifier = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export class Sessions {
  constructor(storage, encryptionKey) {
    this.storage = storage;
    this.encryptionKey = encryptionKey;
    this.locks = new Set();
  }

  static key(id) {
    if (!validIdentifier(id)) throw new HttpError(401, 'Connect Jira before running this action.');
    return `session:${id}`;
  }

  async save(id, session) {
    const key = Sessions.key(id);
    if (!Number.isFinite(session.expiresAt)) throw new Error('Invalid session expiry.');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    cipher.setAAD(Buffer.from(id));
    const data = Buffer.concat([cipher.update(JSON.stringify(session), 'utf8'), cipher.final()]);
    await this.storage.transaction(async (transaction) => {
      await transaction.put(key, {
        expiresAt: session.expiresAt,
        data: Buffer.concat([iv, cipher.getAuthTag(), data]),
      });
      const alarm = await transaction.getAlarm();
      if (alarm === null || session.expiresAt < alarm) {
        await transaction.setAlarm(Math.max(Date.now() + 1000, session.expiresAt));
      }
    });
  }

  async read(id) {
    const record = await this.storage.get(Sessions.key(id));
    if (!record) return null;
    const data = Buffer.from(record.data);
    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(data.subarray(12, 28));
    const session = JSON.parse(Buffer.concat([
      decipher.update(data.subarray(28)), decipher.final(),
    ]).toString('utf8'));
    if (!Number.isFinite(session.expiresAt)) throw new Error('Invalid session expiry.');
    if (session.expiresAt <= Date.now()) {
      await this.delete(id);
      return null;
    }
    return session;
  }

  async delete(id) {
    await this.storage.delete(Sessions.key(id));
  }

  async exclusive(id, action) {
    Sessions.key(id);
    if (this.locks.has(id)) throw new HttpError(409, 'Another Jira operation is running. Wait before retrying.');
    this.locks.add(id);
    try {
      return await action();
    } finally {
      this.locks.delete(id);
    }
  }

  async prune(force = false) {
    if (!force && this.prunedAt && Date.now() - this.prunedAt < 60000) return;
    await this.storage.transaction(async (transaction) => {
      const records = await transaction.list({ prefix: 'session:' });
      let next;
      for (const [key, record] of records) {
        if (record.expiresAt <= Date.now() && !this.locks.has(key.slice(8))) {
          // eslint-disable-next-line no-await-in-loop -- Expire records in one storage transaction.
          await transaction.delete(key);
        } else {
          const expiresAt = Math.max(Date.now() + 1000, record.expiresAt);
          next = next === undefined ? expiresAt : Math.min(next, expiresAt);
        }
      }
      if (next === undefined) await transaction.deleteAlarm();
      else await transaction.setAlarm(next);
    });
    this.prunedAt = Date.now();
  }
}
