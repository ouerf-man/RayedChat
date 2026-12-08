import { migrate } from '../src/schema.js';
// Same synchronous store contract as the local SQLite implementation. Cloudflare
// supplies the database and transaction boundary; this module uses no filesystem.
export class CloudStore {
  constructor(storage, schema, mode, accountId) {
    this.storage = storage;
    storage.sql.exec(schema);
    for (const [key, value] of Object.entries({ mode, accountId })) {
      const prior = this.get('SELECT value FROM settings WHERE key=?', key);
      if (prior && prior.value !== value) throw new Error(`Cloud database ${key} mismatch`);
      if (!prior) this.run('INSERT INTO settings VALUES (?,?)', key, value);
    }
    migrate(this);
  }
  all(sql, ...args) { return this.storage.sql.exec(sql, ...args).toArray(); }
  get(sql, ...args) { return this.all(sql, ...args)[0]; }
  run(sql, ...args) {
    this.storage.sql.exec(sql, ...args).toArray();
    return { changes: this.get('SELECT changes() AS count').count };
  }
  transaction(fn) { return this.storage.transactionSync(fn); }
}
