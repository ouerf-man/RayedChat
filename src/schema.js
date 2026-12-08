export const SCHEMA = `
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS campaigns (id TEXT PRIMARY KEY, config TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS inbox (
        id TEXT PRIMARY KEY, event TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        error TEXT, created_at INTEGER NOT NULL, due_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS contacts (
        id TEXT PRIMARY KEY, opted_out INTEGER NOT NULL DEFAULT 0, inbound_at INTEGER);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, sender_id TEXT NOT NULL REFERENCES contacts(id),
        comment_id TEXT UNIQUE NOT NULL, campaign TEXT NOT NULL, created_at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'waiting_start');
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
        kind TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        due_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, depends_on TEXT REFERENCES outbox(id),
        attempts INTEGER NOT NULL DEFAULT 0, message_id TEXT, error TEXT);
      CREATE INDEX IF NOT EXISTS outbox_ready ON outbox(status, due_at);
      CREATE INDEX IF NOT EXISTS sessions_sender ON sessions(sender_id, created_at);
      CREATE INDEX IF NOT EXISTS inbox_ready ON inbox(status,due_at);
      CREATE INDEX IF NOT EXISTS outbox_expiry ON outbox(status,expires_at);
      CREATE TABLE IF NOT EXISTS contact_tags (contact_id TEXT NOT NULL REFERENCES contacts(id), tag TEXT NOT NULL, PRIMARY KEY(contact_id,tag));
      CREATE TABLE IF NOT EXISTS tracked_links (token TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), link_id TEXT NOT NULL, url TEXT NOT NULL, tags TEXT NOT NULL, opened_at INTEGER, UNIQUE(session_id,link_id,url));
`;
// Columns added after the first deployment. ALTER fails harmlessly when the column already exists.
export const MIGRATIONS = [
  "ALTER TABLE sessions ADD COLUMN channel TEXT NOT NULL DEFAULT 'ig'",
];
export function migrate(store) {
  for (const sql of MIGRATIONS) {
    try { store.run(sql); } catch (error) {
      // Already applied (error text differs between runtimes): accept only if the column really exists.
      const column = sql.match(/ADD COLUMN (\w+)/)[1], table = sql.match(/ALTER TABLE (\w+)/)[1];
      try { store.all(`SELECT ${column} FROM ${table} LIMIT 1`); } catch { throw error; }
    }
  }
}
