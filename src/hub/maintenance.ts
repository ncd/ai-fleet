import { chmodSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

/**
 * P3: backup, restore check and retention for the Hub database. Run by the owner from the Hub host
 * (`npm run hub -- backup|restore-check|retention`). The backup holds encrypted secrets but not the
 * master key (keep `master.key` with it, separately and privately).
 */

/** An online, consistent copy (`VACUUM INTO`), 0600; refuses to overwrite. */
export function backup(dbPath: string, target: string): { bytes: number } {
  const out = path.resolve(target);
  if (existsSync(out)) throw new Error(`${out} already exists`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('VACUUM INTO ?').run(out);
  } finally {
    db.close();
  }
  chmodSync(out, 0o600);
  const check = new DatabaseSync(out, { readOnly: true });
  try {
    return { bytes: (check.prepare('SELECT page_count * page_size AS b FROM pragma_page_count(), pragma_page_size()').get() as { b: number }).b };
  } finally {
    check.close();
  }
}

/** Opens a copy read-only: integrity, and row counts of the core tables. */
export function restoreCheck(file: string): { ok: boolean; integrity: string; counts: Record<string, number> } {
  const db = new DatabaseSync(path.resolve(file), { readOnly: true });
  try {
    const integrity = String((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>).integrity_check);
    const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[]).map((r) => r.name);
    const counts: Record<string, number> = {};
    for (const t of tables) counts[t] = (db.prepare(`SELECT COUNT(*) AS c FROM "${t.replace(/"/g, '""')}"`).get() as { c: number }).c;
    const required = ['tenants', 'sessions', 'events', 'tasks', 'jobs', 'audit'];
    return { ok: integrity === 'ok' && required.every((t) => t in counts), integrity, counts };
  } finally {
    db.close();
  }
}

/**
 * Events of sessions that ended more than `days` ago, whose job (if any) is not open. Audit rows,
 * sessions, tasks, jobs, approvals and reports are kept. Dry run unless `apply`.
 */
export function retention(dbPath: string, days: number, apply: boolean, now = Date.now()): { sessions: number; events: number; applied: boolean } {
  if (!Number.isInteger(days) || days < 7) throw new Error('retention keeps at least 7 days (--days N, N ≥ 7)');
  const cutoff = now - days * 86_400_000;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const where = `s.state IN ('completed','failed','cancelled') AND s.updated_at < ?
      AND NOT EXISTS (SELECT 1 FROM tasks t JOIN jobs j ON j.id = t.job_id WHERE t.id = s.task_id AND j.status = 'open')`;
    const sessions = (db.prepare(`SELECT COUNT(*) AS c FROM sessions s WHERE ${where}`).get(cutoff) as { c: number }).c;
    const events = (db.prepare(`SELECT COUNT(*) AS c FROM events e JOIN sessions s ON s.id = e.session_id WHERE ${where}`).get(cutoff) as { c: number }).c;
    if (apply && events) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`DELETE FROM events WHERE session_id IN (SELECT s.id FROM sessions s WHERE ${where})`).run(cutoff);
        db.prepare('INSERT INTO audit (tenant_id, actor, action, target, data, ts) VALUES (?,?,?,?,?,?)').run(null, 'hub:maintenance', 'retention.apply', null, JSON.stringify({ days, sessions, events }), now);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
    return { sessions, events, applied: apply && events > 0 };
  } finally {
    db.close();
  }
}
