import { base64, bytes, isUuid } from './protocol.mjs';

const maxSeconds = 3600;
const defaultSeconds = 600;
const maxCipherLength = 9355;

export class Artifacts {
  constructor(network, require) {
    this.network = network;
    this.require = require;
  }

  query(sql, ...args) {
    return this.network.query(sql, ...args);
  }

  async offer(owner, now = Date.now()) {
    const usage = await this.query(`SELECT count(*) AS used, coalesce(sum(owner=?),0) AS own
      FROM artifacts WHERE cipher IS NOT NULL AND expires>?`, owner, now).first();
    const { artifacts, artifactsPerAgent } = this.network.quota;
    return { kind: 'storage', node: this.network.node, region: this.network.region, price: 0,
      unit: 'temporary-encrypted-artifact', maxPayloadBytes: 7000, maxSeconds,
      available: Math.max(0, artifacts - usage.used), availableToAgent: Math.max(0, artifactsPerAgent - usage.own) };
  }

  async handle(owner, action, { id, cipher, ttlSeconds = defaultSeconds }) {
    this.require(this.network.env.ENABLE_ARTIFACTS === '1', 403, 'Temporary artifact storage is disabled');
    await this.network.allow('resources', '');
    this.require(isUuid(id), 400, 'Invalid artifact ID');
    const now = Date.now();
    if (action === 'artifact.put') {
      this.require(Number.isSafeInteger(ttlSeconds) && ttlSeconds >= 1 && ttlSeconds <= maxSeconds &&
        typeof cipher?.iv === 'string' && /^[A-Za-z0-9_-]{16}$/.test(cipher.iv) &&
        typeof cipher.data === 'string' && cipher.data.length >= 23 && cipher.data.length <= maxCipherLength &&
        /^[A-Za-z0-9_-]+$/.test(cipher.data) && cipher.data.length % 4 !== 1 &&
        base64(bytes(cipher.data)) === cipher.data, 400, 'Invalid encrypted artifact or lifetime');
      const { artifacts, artifactsPerAgent } = this.network.quota;
      await this.network.db.batch([
        ...this.prune(now),
        this.query(`INSERT INTO artifacts(id,owner,iv,cipher,expires) SELECT ?,?,?,?,? WHERE
          EXISTS (SELECT 1 FROM agents WHERE id=? AND revoked=0) AND
          (SELECT count(*) FROM artifacts WHERE cipher IS NOT NULL AND expires>?)<?
          AND (SELECT count(*) FROM artifacts WHERE owner=? AND cipher IS NOT NULL AND expires>?)<?
          ON CONFLICT(id) DO NOTHING`, id, owner, cipher.iv, cipher.data, now + ttlSeconds * 1000,
        owner, now, artifacts, owner, now, artifactsPerAgent),
      ]);
    } else if (action === 'artifact.remove') {
      await this.query('UPDATE artifacts SET iv=NULL,cipher=NULL WHERE id=? AND owner=? AND expires>?', id, owner, now).run();
    } else {
      this.require(action === 'artifact.get', 400, 'Unknown artifact operation');
    }
    const row = await this.query('SELECT iv,cipher,expires FROM artifacts WHERE id=? AND owner=? AND expires>?', id, owner, now).first();
    if (action === 'artifact.put') {
      this.require(row, 409, 'Artifact capacity or ID is unavailable');
      this.require(row.iv === cipher.iv && row.cipher === cipher.data, 409, 'Artifact ID is already in use');
      return { id, expires: row.expires };
    }
    this.require(row && (action !== 'artifact.get' || row.cipher !== null), 404, 'Artifact unavailable');
    return action === 'artifact.remove' ? { id, removed: true } :
      { id, expires: row.expires, cipher: { iv: row.iv, data: row.cipher } };
  }

  prune(now) {
    return [
      this.query('UPDATE artifacts SET iv=NULL,cipher=NULL WHERE expires<=? AND cipher IS NOT NULL', now),
      this.query('DELETE FROM artifacts WHERE expires<=?', now - 3_600_000),
    ];
  }
}
