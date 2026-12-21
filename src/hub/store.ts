import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

/**
 * SQLite keeps the Hub a single lightweight process (runs on any node in the tailnet).
 * Every tenant-owned table carries tenant_id; access is always filtered by it in hub.ts.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','member')), UNIQUE (tenant_id, email));
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('user','node','gateway')),
  tenant_id TEXT NOT NULL, subject_id TEXT NOT NULL, scope TEXT, expires_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS tokens_subject ON tokens (subject_id);
CREATE TABLE IF NOT EXISTS enrollment_codes (
  hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, created_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL,
  capabilities TEXT NOT NULL DEFAULT '{}', online INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, provider TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('node_subscription','hub_api')),
  scope TEXT NOT NULL CHECK (scope IN ('personal','tenant')), owner_user_id TEXT,
  label TEXT NOT NULL, secret_enc TEXT, policy TEXT NOT NULL,
  quota_status TEXT NOT NULL DEFAULT 'available', quota_reset_at INTEGER, quota_source TEXT,
  quota_updated_at INTEGER, spent_usd REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  CHECK (mode = 'hub_api' OR secret_enc IS NULL));
CREATE TABLE IF NOT EXISTS account_bindings (
  account_id TEXT NOT NULL, node_id TEXT NOT NULL, local_ref TEXT NOT NULL,
  PRIMARY KEY (account_id, node_id));
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, created_by TEXT NOT NULL, account_id TEXT NOT NULL,
  mode TEXT NOT NULL, node_id TEXT, state TEXT NOT NULL, desired TEXT NOT NULL, pause_reason TEXT,
  spec TEXT NOT NULL, checkpoint TEXT, rejected_by TEXT NOT NULL DEFAULT '[]', summary TEXT, error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, disconnected_at INTEGER);
CREATE INDEX IF NOT EXISTS sessions_state ON sessions (state);
CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account_id, state);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, session_id TEXT NOT NULL,
  seq INTEGER, source TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, ts INTEGER NOT NULL,
  UNIQUE (session_id, seq));
CREATE TABLE IF NOT EXISTS commands (
  id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL, session_id TEXT,
  payload TEXT NOT NULL, acked INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS commands_pending ON commands (node_id, acked);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, session_id TEXT,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cost_usd REAL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS usage_account_ts ON usage (account_id, ts);
CREATE TABLE IF NOT EXISTS quota_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, kind TEXT NOT NULL,
  reset_at INTEGER, source TEXT NOT NULL, reporter TEXT NOT NULL, raw TEXT, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS instructions (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, text TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','sent','delivered','acknowledged','rejected','cancelled')),
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, sent_at INTEGER, delivered_at INTEGER, acked_at INTEGER, reason TEXT);
CREATE INDEX IF NOT EXISTS instructions_session ON instructions (session_id, created_at);
CREATE TABLE IF NOT EXISTS artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, path TEXT NOT NULL,
  size INTEGER NOT NULL, sha256 TEXT NOT NULL, content TEXT, created_at INTEGER NOT NULL, UNIQUE (session_id, path, sha256));
CREATE TABLE IF NOT EXISTS node_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, node_id TEXT NOT NULL, type TEXT NOT NULL,
  data TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS node_events_node ON node_events (node_id, id);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT, actor TEXT NOT NULL, action TEXT NOT NULL,
  target TEXT, data TEXT, ts INTEGER NOT NULL);
`;

export class Store {
  db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Additive, idempotent migrations for databases created by older versions. */
  private migrate(): void {
    this.ensureColumn('accounts', 'quota_windows', 'TEXT');
    this.ensureColumn('accounts', 'quota_windows_at', 'INTEGER');
    this.ensureColumn('usage', 'cache_creation_tokens', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('usage', 'cache_read_tokens', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('sessions', 'pin_node_id', 'TEXT');
    this.ensureColumn('nodes', 'boot_id', 'TEXT');
  }

  private ensureColumn(table: string, column: string, ddl: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SQLInputValue[]): { changes: number | bigint; lastInsertRowid: number | bigint } {
    return this.db.prepare(sql).run(...params);
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}
