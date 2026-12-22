import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Fleet } from '../src/sim/fleet.ts';
import { backup, restoreCheck, retention } from '../src/hub/maintenance.ts';

// P3: online backup, restore check and event retention (never open jobs, never audit).
const PY = 'run python3 -c "print(1)"\n';

describe('P3 backup, restore check and retention', () => {
  it('backs up while the Hub is writing; the copy passes the restore check', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'p3-'));
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const local = f.hub.localAccountId(f.tenantId);
      // Keep the Hub writing during the backup.
      const writes = Array.from({ length: 10 }, () => f.owner.call('session_create', { accountId: local, spec: { agent: 'script-runner', workspace: 'w', prompt: PY } }));
      const file = path.join(dir, 'hub-backup.db');
      const r = backup(f.hub.store.db.location()!, file);
      await Promise.all(writes);
      assert.ok(r.bytes > 0);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      const c = restoreCheck(file);
      assert.equal(c.ok, true);
      assert.equal(c.integrity, 'ok');
      assert.ok(c.counts.tenants >= 1 && 'audit' in c.counts && 'git_workspaces' in c.counts);
      assert.throws(() => backup(f.hub.store.db.location()!, file), /already exists/);
      writeFileSync(path.join(dir, 'junk.db'), 'not a database');
      assert.throws(() => restoreCheck(path.join(dir, 'junk.db')));
    } finally {
      await f.teardown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retention deletes only events of old ended sessions outside open jobs; audit stays; dry run by default', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const local = f.hub.localAccountId(f.tenantId);
      const plain = await f.owner.call<any>('session_create', { accountId: local, spec: { agent: 'script-runner', workspace: 'a', prompt: PY } });
      await f.waitState(plain.id, ['completed']);
      const openJob = (await f.owner.call('job_create', { title: 'open' })).id;
      const inOpen = await f.owner.call<any>('task_create', { jobId: openJob, title: 't', kind: 'execution', spec: { prompt: PY } });
      const closedJob = (await f.owner.call('job_create', { title: 'closed' })).id;
      const inClosed = await f.owner.call<any>('task_create', { jobId: closedJob, title: 't', kind: 'execution', spec: { prompt: PY } });
      const done = async (id: string) => f.waitFor(async () => { const t = await f.owner.call<any>('task_get', { taskId: id }); return t.status === 'completed' ? t : null; }, 'task');
      const [a, b] = [await done(inOpen.id), await done(inClosed.id)];
      f.hub.store.run(`UPDATE jobs SET status = 'closed' WHERE id = ?`, closedJob);
      const old = Date.now() - 40 * 86_400_000;
      f.hub.store.run('UPDATE sessions SET updated_at = ?', old);
      const count = (sid: string) => f.hub.store.get<{ c: number }>('SELECT COUNT(*) AS c FROM events WHERE session_id = ?', sid)!.c;
      const before = { plain: count(plain.id), open: count(a.session.id), closed: count(b.session.id) };
      assert.ok(before.plain > 0 && before.open > 0 && before.closed > 0);
      const auditBefore = f.hub.store.get<{ c: number }>('SELECT COUNT(*) AS c FROM audit')!.c;
      const db = f.hub.store.db.location()!;
      assert.throws(() => retention(db, 3, true), /at least 7 days/);
      const dry = retention(db, 30, false);
      assert.deepEqual([dry.sessions, dry.applied], [2, false]);
      assert.equal(count(plain.id), before.plain, 'dry run deletes nothing');
      const r = retention(db, 30, true);
      assert.equal(r.events, before.plain + before.closed);
      assert.deepEqual([count(plain.id), count(a.session.id), count(b.session.id)], [0, before.open, 0]);
      assert.equal(f.hub.store.get<{ c: number }>('SELECT COUNT(*) AS c FROM audit')!.c, auditBefore + 1, 'audit kept, plus one retention row');
      assert.equal(retention(db, 30, true).events, 0);
    } finally {
      await f.teardown();
    }
  });

  it('the CLI backs up and checks without starting the Hub', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    const dir = mkdtempSync(path.join(tmpdir(), 'p3-cli-'));
    try {
      const dataDir = path.dirname(f.hub.store.db.location()!);
      const run = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/hub/main.ts', ...args],
        { encoding: 'utf8', env: { PATH: process.env.PATH!, FLEET_DATA_DIR: dataDir }, timeout: 20_000 });
      const file = path.join(dir, 'b.db');
      const b = run('backup', file);
      assert.equal(b.status, 0, b.stderr);
      const c = run('restore-check', file);
      assert.equal(c.status, 0, c.stderr);
      assert.equal(JSON.parse(c.stdout).integrity, 'ok');
      const r = run('retention', '--days', '30');
      assert.match(r.stdout, /dry run; add --apply/);
    } finally {
      await f.teardown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
