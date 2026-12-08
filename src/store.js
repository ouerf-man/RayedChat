import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { SCHEMA, migrate } from './schema.js';

export class Store {
  constructor(path = ':memory:', mode = 'mock', accountId = 'demo-account') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;`);
    this.db.exec(SCHEMA);
    for (const [key, value] of Object.entries({ mode, accountId })) {
      const saved = this.get('SELECT value FROM settings WHERE key=?', key);
      if (saved && saved.value !== value) {
        this.close();
        throw new Error(`Database ${key} mismatch. Use a separate database for each account and mode.`);
      }
      this.run('INSERT OR IGNORE INTO settings VALUES (?,?)', key, value);
    }
    migrate(this);
  }
  run(sql, ...args) { return this.db.prepare(sql).run(...args); }
  get(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  close() { this.db.close(); }
}
