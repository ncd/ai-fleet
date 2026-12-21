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
  hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('user','node','gateway','job')),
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
-- O2: logical work. A job groups tasks and is the orchestration authorization scope (with tenant).
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','closed','cancelled')),
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS jobs_tenant ON jobs (tenant_id, status);
-- A task is one unit of logical work; its sessions are execution attempts on nodes.
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id), key TEXT, title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('execution','reasoning')),
  spec TEXT NOT NULL, requires TEXT NOT NULL DEFAULT '{}', depends_on TEXT NOT NULL DEFAULT '[]', inputs TEXT NOT NULL DEFAULT '[]',
  node_id TEXT, account_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('blocked','queued','running','completed','failed','cancelled')),
  wait_reason TEXT, current_session_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 1,
  summary TEXT, error TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
  UNIQUE (job_id, key));
CREATE INDEX IF NOT EXISTS tasks_job ON tasks (job_id, status);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks (tenant_id, status);
-- O5: human decisions requested by an orchestrator (answered by the owner only) and job reports.
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, job_id TEXT NOT NULL, task_id TEXT, requested_by TEXT NOT NULL,
  question TEXT NOT NULL, options TEXT NOT NULL DEFAULT '[]', multi INTEGER NOT NULL DEFAULT 0, allow_text INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('pending','answered','cancelled','expired')),
  answer TEXT, answered_by TEXT, created_at INTEGER NOT NULL, answered_at INTEGER, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS approvals_tenant ON approvals (tenant_id, status);
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, job_id TEXT NOT NULL, task_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('interim','final')), title TEXT NOT NULL, body TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS reports_job ON reports (job_id, created_at);
-- O8a: one Git workspace record per task. Nodes may only CLAIM workspace_ready, local_committed
-- and publish_claimed (src/hub/git-guard.ts); verified states are set by the Hub (O8d verifier).
-- base_sha stays NULL until the Hub resolves it on GitHub (O8d); a Git task never dispatches without it.
CREATE TABLE IF NOT EXISTS git_workspaces (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, job_id TEXT NOT NULL, task_id TEXT NOT NULL, session_id TEXT, node_id TEXT,
  repo TEXT NOT NULL, branch TEXT NOT NULL, base_ref TEXT NOT NULL, publish TEXT NOT NULL CHECK (publish IN ('none','branch')),
  base_sha TEXT, head_sha TEXT, remote_head_sha TEXT, diff_base_sha TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending','workspace_ready','local_committed','publish_claimed','remote_published',
                                       'publish_unverified','reviewed','merged','failed','abandoned')),
  review_approval_id TEXT, reviewed_sha TEXT, pr_number INTEGER, pr_state TEXT, ci_state TEXT, merge_sha TEXT,
  verified_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS git_ws_task ON git_workspaces (task_id);
CREATE INDEX IF NOT EXISTS git_ws_tenant ON git_workspaces (tenant_id, state);
-- O8a: schema only. No credential or key column, no API writes it; the read-only App arrives in O8d.
CREATE TABLE IF NOT EXISTS github_integration (
  tenant_id TEXT PRIMARY KEY, app_id TEXT NOT NULL, installation_id TEXT NOT NULL,
  repos TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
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
    this.ensureColumn('sessions', 'task_id', 'TEXT');
    this.allowJobTokens();
    this.ensureColumn('jobs', 'grant', 'TEXT');
    this.ensureColumn('jobs', 'orchestrator_task_id', 'TEXT');
    this.ensureColumn('jobs', 'goal', 'TEXT');
    this.ensureColumn('jobs', 'checkpoint', 'TEXT');
    this.ensureColumn('jobs', 'checkpoint_at', 'INTEGER');
    this.db.exec('CREATE INDEX IF NOT EXISTS sessions_task ON sessions (task_id)');
    // I2: at most one live execution attempt per task, enforced by the database itself.
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS sessions_task_active ON sessions (task_id)
      WHERE task_id IS NOT NULL AND state NOT IN ('completed','failed','cancelled','lost')`);
  }

  /**
   * O3: older databases have tokens.kind CHECK (user, node, gateway). SQLite cannot alter a CHECK,
   * so rebuild the table once, copying every row, in one transaction. Idempotent.
   */
  private allowJobTokens(): void {
    const row = this.db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tokens'`).get() as { sql: string } | undefined;
    if (!row || row.sql.includes("'job'")) return;
    this.tx(() => {
      this.db.exec(`CREATE TABLE tokens_v2 (
        hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('user','node','gateway','job')),
        tenant_id TEXT NOT NULL, subject_id TEXT NOT NULL, scope TEXT, expires_at INTEGER,
        revoked INTEGER NOT NULL DEFAULT 0)`);
      this.db.exec('INSERT INTO tokens_v2 (hash, kind, tenant_id, subject_id, scope, expires_at, revoked) SELECT hash, kind, tenant_id, subject_id, scope, expires_at, revoked FROM tokens');
      this.db.exec('DROP TABLE tokens');
      this.db.exec('ALTER TABLE tokens_v2 RENAME TO tokens');
      this.db.exec('CREATE INDEX IF NOT EXISTS tokens_subject ON tokens (subject_id)');
    });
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
