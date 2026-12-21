import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentEvent, PauseReason, SessionAssignment } from '../shared/types.ts';

/**
 * Durable Native Agent state (V3). One SQLite file in the agent's state directory (0700/0600):
 *  - sessions: what this node holds, its local state, last checkpoint and next event seq
 *  - outbox:   events persisted BEFORE they are sent; deleted only after the Hub acknowledged them
 *  - handled:  command ids already applied (commands may be redelivered after a crash)
 * Never stored: gateway tokens, the node token, provider credentials, node-MCP session tokens.
 */
export interface PersistedSession {
  id: string;
  assignment: SessionAssignment; // gatewayToken stripped
  state: 'running' | 'paused' | 'idle' | 'done';
  seq: number;
  checkpoint: unknown;
  pauseReason: PauseReason;
  /** Instruction of the current/next turn (interactive), so a crash mid-turn replays the same input. */
  input?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, assignment TEXT NOT NULL, state TEXT NOT NULL, seq INTEGER NOT NULL,
  checkpoint TEXT, pause_reason TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS outbox (
  session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, ts INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq));
CREATE TABLE IF NOT EXISTS handled (id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
`;

export class AgentStore {
  readonly file: string;
  private db: DatabaseSync;
  private closed = false;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    chmodSync(stateDir, 0o700);
    this.file = path.join(stateDir, 'agent.db');
    const fresh = !existsSync(this.file);
    this.db = new DatabaseSync(this.file);
    if (fresh) chmodSync(this.file, 0o600);
    // FULL sync: an event the agent believes is persisted must survive a power loss.
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    const cols = (this.db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('turn_input')) this.db.exec('ALTER TABLE sessions ADD COLUMN turn_input TEXT');
  }

  get isClosed(): boolean {
    return this.closed;
  }

  loadSessions(): PersistedSession[] {
    return (this.db.prepare(`SELECT * FROM sessions WHERE state != 'done'`).all() as any[]).map((r) => ({
      id: r.id, assignment: JSON.parse(r.assignment), state: r.state, seq: r.seq,
      checkpoint: r.checkpoint ? JSON.parse(r.checkpoint) : undefined, pauseReason: r.pause_reason, input: r.turn_input ?? undefined,
    }));
  }

  saveSession(s: PersistedSession): void {
    if (this.closed) return;
    const { gatewayToken: _never, ...assignment } = s.assignment;
    this.db.prepare(`INSERT INTO sessions (id, assignment, state, seq, checkpoint, pause_reason, updated_at, turn_input) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET assignment = excluded.assignment, state = excluded.state, seq = excluded.seq,
      checkpoint = excluded.checkpoint, pause_reason = excluded.pause_reason, updated_at = excluded.updated_at, turn_input = excluded.turn_input`)
      .run(s.id, JSON.stringify(assignment), s.state, s.seq, s.checkpoint === undefined ? null : JSON.stringify(s.checkpoint), s.pauseReason, Date.now(), s.input ?? null);
  }

  /** Persist an event and the session's new seq atomically (persist-before-send). */
  appendEvent(e: AgentEvent): void {
    if (this.closed) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO outbox (session_id, seq, type, data, ts) VALUES (?,?,?,?,?)').run(e.sessionId, e.seq, e.type, JSON.stringify(e.data), e.ts);
      this.db.prepare('UPDATE sessions SET seq = ?, updated_at = ? WHERE id = ? AND seq < ?').run(e.seq, Date.now(), e.sessionId, e.seq);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  pendingEvents(limit = 10_000): AgentEvent[] {
    return (this.db.prepare('SELECT * FROM outbox ORDER BY ts, session_id, seq LIMIT ?').all(limit) as any[]).map((r) => ({
      sessionId: r.session_id, seq: r.seq, type: r.type, data: JSON.parse(r.data), ts: r.ts,
    }));
  }

  /** Called only after the Hub acknowledged the batch. */
  deleteEvents(events: Pick<AgentEvent, 'sessionId' | 'seq'>[]): void {
    if (this.closed || events.length === 0) return;
    const del = this.db.prepare('DELETE FROM outbox WHERE session_id = ? AND seq = ?');
    this.db.exec('BEGIN');
    try {
      for (const e of events) del.run(e.sessionId, e.seq);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  isHandled(id: number): boolean {
    return !!this.db.prepare('SELECT 1 FROM handled WHERE id = ?').get(id);
  }

  markHandled(id: number): void {
    if (this.closed) return;
    this.db.prepare('INSERT OR IGNORE INTO handled (id, at) VALUES (?, ?)').run(id, Date.now());
    // Keep the table small: command ids are monotonic per hub.
    this.db.prepare('DELETE FROM handled WHERE id < ? - 5000').run(id);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
