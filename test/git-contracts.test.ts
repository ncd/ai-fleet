import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Fleet } from '../src/sim/fleet.ts';
import { Store } from '../src/hub/store.ts';
import { GIT_BASE_WAIT } from '../src/hub/hub.ts';
import { applyGitClaim, sanitizeGitClaim, type WorkspaceRow } from '../src/hub/git-guard.ts';
import { isSafeRefName, isSha, isValidBaseRef, isValidFleetBranch, normalizeRepo, repoScopeGap, taskBranch } from '../src/shared/git.ts';
import { NodeAgent } from '../src/agent/agent.ts';
import { McpClient, McpCallError } from '../src/shared/mcp.ts';
import { sleep } from '../src/shared/http.ts';

// O8a: Git contracts, schema and scope checks. No Git operation (beyond `git check-ref-format`
// for cross-checking the validator), no GitHub, no credentials. Nothing here clones or pushes.
const rejects = (p: Promise<unknown>, code: string, msg?: RegExp) => assert.rejects(p, (e: unknown) => e instanceof McpCallError && e.code === code && (!msg || msg.test(e.message)));
const SHA1 = (c: string) => c.repeat(40);
const SHA256 = (c: string) => c.repeat(64);
const APP = 'github.com/acme/app';
/** An unreachable loopback remote: simulated nodes never reach a real Git host. */
const NOWHERE = 'git://127.0.0.1:9/nowhere.git';
const LIB = 'github.com/acme/lib';
const PY = 'run python3 -c "print(1)"\n';

describe('O8a validators (pure)', () => {
  it('normalizes repos to github.com/<owner>/<name> and refuses everything else', () => {
    assert.equal(normalizeRepo('github.com/Acme/App'), APP);
    assert.equal(normalizeRepo('GitHub.com/acme/my.repo_1-x'), 'github.com/acme/my.repo_1-x');
    for (const bad of ['https://github.com/acme/app', 'git@github.com:acme/app', 'github.com/acme/app.git', 'github.com.evil.com/acme/app',
      'evil.com/github.com/acme', 'github.com/acme', 'github.com/acme/app/extra', 'github.com/acme/..', 'github.com/../app', 'github.com/-acme/app',
      'github.com/acme--x/app', 'github.com/acme/ap p', 'user:pw@github.com/acme/app', 'github.com:443/acme/app', 'gіthub.com/acme/app' /* cyrillic i */,
      `github.com/${'a'.repeat(40)}/app`, `github.com/acme/${'a'.repeat(101)}`, '', 42, null]) {
      assert.equal(normalizeRepo(bad), null, String(bad));
    }
  });

  it('builds and validates fleet branches only as fleet/<job uuid>/<task uuid>', () => {
    const job = randomUUID();
    const task = randomUUID();
    assert.equal(taskBranch(job, task), `fleet/${job}/${task}`);
    assert.ok(isValidFleetBranch(`fleet/${job}/${task}`));
    assert.throws(() => taskBranch('job-1', task));
    for (const bad of ['main', 'refs/heads/main', `fleet/${job}`, `fleet/${job}/${task}/x`, `fleet/${job}/build`, `fleet/../${task}`, `fleet/${job}/${task}.lock`,
      `feature/${job}/${task}`, `fleet/${job.toUpperCase()}/${task}`, `fleet/${job}/${task} `]) {
      assert.ok(!isValidFleetBranch(bad), bad);
    }
  });

  it('ref-name rules agree with `git check-ref-format` on adversarial inputs', () => {
    const cases = ['main', 'feature/x', 'a..b', 'a/.hidden', 'a/b.lock', 'a//b', 'a@{1}', 'a b', 'a~1', 'a^', 'a:b', 'a?', 'a*', 'a[b', 'a\\b', '-flag', 'x/-y', 'trailing.', 'trailing/', '@', 'ok-name_1.2'];
    for (const c of cases) {
      let gitOk = true;
      try { execFileSync('git', ['check-ref-format', `refs/heads/${c}`], { stdio: 'ignore' }); } catch { gitOk = false; }
      const ours = isSafeRefName(`refs/heads/${c}`);
      assert.ok(!ours || gitOk, `${c}: our validator accepts what git rejects`);
      if (['main', 'feature/x', 'ok-name_1.2'].includes(c)) assert.ok(ours, c);
    }
  });

  it('accepts SHA-1 and SHA-256 object ids, and branch names or full SHAs as base refs', () => {
    assert.ok(isSha(SHA1('a')) && isSha(SHA256('b')));
    for (const bad of ['a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40), 'a'.repeat(63), '', null]) assert.ok(!isSha(bad), String(bad));
    assert.ok(isValidBaseRef('main') && isValidBaseRef('release/1.2') && isValidBaseRef(SHA1('c')) && isValidBaseRef(SHA256('d')));
    for (const bad of ['main..x', '@{-1}', '-x', 'a b', '', 'x'.repeat(201)]) assert.ok(!isValidBaseRef(bad), bad);
    // MINOR-6: no symbolic refs, ref paths, fleet branches or SHA-looking hex that is not a valid SHA.
    for (const bad of ['HEAD', 'FETCH_HEAD', 'ORIG_HEAD', '@', 'refs/heads/main', 'refs/tags/v1', 'Refs/heads/x', 'fleet', `fleet/${randomUUID()}/${randomUUID()}`, 'Fleet/x',
      'A'.repeat(40), 'Ab'.repeat(20), 'B'.repeat(64), 'abcdef1', 'deadbeefcafe']) assert.ok(!isValidBaseRef(bad), bad);
    assert.ok(isValidBaseRef('head-fix') && isValidBaseRef('feature/HEADS-up') && isValidBaseRef('fleetwood'), 'ordinary names still pass');
  });

  it('scope = job grant ∩ installation ∩ node allowlist; any missing or empty scope refuses', () => {
    const all = { job: [APP], installation: [APP], nodes: [APP] };
    assert.equal(repoScopeGap(APP, all), null);
    assert.equal(repoScopeGap(APP, { ...all, job: undefined }), 'job grant');
    assert.equal(repoScopeGap(APP, { ...all, job: [] }), 'job grant');
    assert.equal(repoScopeGap(APP, { ...all, installation: [] }), 'GitHub installation');
    assert.equal(repoScopeGap(APP, { ...all, installation: undefined }), 'GitHub installation');
    assert.equal(repoScopeGap(APP, { ...all, nodes: [] }), 'node allowlist');
    assert.equal(repoScopeGap(LIB, all), 'job grant');
  });
});

describe('O8a transition guard (pure)', () => {
  const base = SHA1('b');
  const ws = (over: Partial<WorkspaceRow> = {}): WorkspaceRow => ({ repo: APP, branch: `fleet/${randomUUID()}/${randomUUID()}`, state: 'pending', base_sha: base, head_sha: null, ...over });
  const claim = (w: WorkspaceRow, d: Record<string, unknown>) => {
    const c = sanitizeGitClaim({ repo: w.repo, branch: w.branch, ...d });
    if ('error' in c) return { refused: c.error };
    return applyGitClaim(w, c);
  };

  it('allows only pending → workspace_ready → local_committed → publish_claimed (and new commits after a claim)', () => {
    let w = ws();
    const step = (d: Record<string, unknown>) => {
      const r = claim(w, d);
      assert.ok(!('refused' in r), JSON.stringify(r));
      w = { ...w, state: (r as any).state, head_sha: (r as any).headSha };
      return w.state;
    };
    assert.equal(step({ kind: 'workspace', baseSha: base }), 'workspace_ready');
    assert.equal(step({ kind: 'commit', parentSha: base, headSha: SHA1('1') }), 'local_committed');
    assert.equal(step({ kind: 'commit', parentSha: SHA1('1'), headSha: SHA1('2') }), 'local_committed');
    assert.equal(step({ kind: 'push', headSha: SHA1('2') }), 'publish_claimed');
    assert.equal(step({ kind: 'commit', parentSha: SHA1('2'), headSha: SHA1('3') }), 'local_committed');
    assert.equal(step({ kind: 'sync' }), 'local_committed', 'informational kinds never transition');
    // A SHA-256 repo works the same way, with SHA-256 ids throughout.
    w = ws({ base_sha: SHA256('b') });
    assert.equal(step({ kind: 'workspace', baseSha: SHA256('b') }), 'workspace_ready');
    assert.equal(step({ kind: 'commit', parentSha: SHA256('b'), headSha: SHA256('1') }), 'local_committed');
  });

  it('never mixes SHA-1 and SHA-256 in one chain', () => {
    const committed = ws({ state: 'local_committed', head_sha: SHA1('1') });
    assert.deepEqual(claim(committed, { kind: 'commit', parentSha: SHA1('1'), headSha: SHA256('2') }), { refused: 'sha_algorithm_mismatch' });
    assert.deepEqual(claim(committed, { kind: 'push', headSha: SHA256('1') }), { refused: 'sha_algorithm_mismatch' });
    assert.deepEqual(claim(ws({ base_sha: SHA256('b') }), { kind: 'workspace', baseSha: SHA1('b') }), { refused: 'sha_algorithm_mismatch' });
    assert.deepEqual(claim(ws(), { kind: 'sync', headSha: SHA256('2') }), { refused: 'sha_algorithm_mismatch' }, 'informational claims too');
  });

  it('refuses out-of-order, replayed and stale claims', () => {
    const ready = ws({ state: 'workspace_ready' });
    const committed = ws({ state: 'local_committed', head_sha: SHA1('1') });
    assert.deepEqual(claim(ws(), { kind: 'workspace', baseSha: SHA1('c') }), { refused: 'base_sha_mismatch' });
    assert.deepEqual(claim(ws({ base_sha: null }), { kind: 'workspace', baseSha: base }), { refused: 'base_sha_unresolved' });
    assert.deepEqual(claim(ready, { kind: 'workspace', baseSha: base }), { refused: 'workspace_claim_in_state_workspace_ready' });
    assert.deepEqual(claim(ws(), { kind: 'commit', parentSha: base, headSha: SHA1('1') }), { refused: 'commit_claim_in_state_pending' });
    assert.deepEqual(claim(committed, { kind: 'commit', parentSha: base, headSha: SHA1('1') }), { refused: 'parent_mismatch' }, 'replayed first commit');
    assert.deepEqual(claim(ready, { kind: 'commit', parentSha: base, headSha: base }), { refused: 'empty_commit' });
    assert.deepEqual(claim(ready, { kind: 'commit', headSha: SHA1('1') }), { refused: 'commit_without_shas' });
    assert.deepEqual(claim(ready, { kind: 'push', headSha: SHA1('1') }), { refused: 'push_claim_in_state_workspace_ready' });
    assert.deepEqual(claim(committed, { kind: 'push', headSha: SHA1('9') }), { refused: 'head_mismatch' }, 'stale push');
    assert.deepEqual(claim(ws({ state: 'publish_claimed', head_sha: SHA1('1') }), { kind: 'push', headSha: SHA1('1') }), { refused: 'push_claim_in_state_publish_claimed' }, 'replayed push');
    for (const state of ['remote_published', 'reviewed', 'merged', 'failed', 'abandoned'] as const) {
      assert.ok('refused' in claim(ws({ state, head_sha: SHA1('1') }), { kind: 'commit', parentSha: SHA1('1'), headSha: SHA1('2') }), state);
    }
  });

  it('never lets a node claim a verified state, choose the branch, or smuggle content', () => {
    const w = ws();
    for (const kind of ['remote_published', 'publish_unverified', 'reviewed', 'merged', 'failed_state', 'published']) {
      assert.deepEqual(claim(w, { kind }), { refused: 'unknown_kind' }, kind);
    }
    assert.deepEqual(applyGitClaim(w, { kind: 'workspace', repo: APP, branch: 'main', baseSha: base }), { refused: 'branch_mismatch' });
    assert.deepEqual(applyGitClaim(w, { kind: 'workspace', repo: LIB, branch: w.branch, baseSha: base }), { refused: 'repo_mismatch' });
    const c = sanitizeGitClaim({ kind: 'push', repo: APP, branch: w.branch, headSha: SHA1('1'), state: 'merged', content: 'secret', token: 'ghp_x', diff: '+++' });
    assert.deepEqual(Object.keys(c).sort(), ['branch', 'headSha', 'kind', 'repo']);
    assert.deepEqual(sanitizeGitClaim({ kind: 'commit', repo: APP, branch: w.branch, headSha: 'nope' }), { error: 'bad_headSha' });
    assert.deepEqual(sanitizeGitClaim({ kind: 'commit', repo: 'https://github.com/acme/app', branch: w.branch }), { error: 'bad_repo_or_branch' });
    // The branch must have the exact Hub-built shape: no free text, no other refs (MAJOR-1).
    for (const branch of ['main', 'refs/heads/main', `${w.branch}/x`, `fleet/${randomUUID()}/x`, 'ghp_SECRETSECRETSECRET', `${w.branch} leak`, 'x'.repeat(150)]) {
      assert.deepEqual(sanitizeGitClaim({ kind: 'sync', repo: APP, branch }), { error: 'bad_repo_or_branch' }, branch);
    }
    // stage/reason are machine codes; free text is dropped.
    const info = sanitizeGitClaim({ kind: 'failed', repo: APP, branch: w.branch, stage: 'fetch', reason: 'Token ghp_abc leaked at /Users/x' });
    assert.deepEqual(info, { kind: 'failed', repo: APP, branch: w.branch, stage: 'fetch' });
  });
});

describe('O8a schema', () => {
  it('creates git_workspaces and github_integration (schema only, no key column) idempotently', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'o8a-'));
    const file = path.join(dir, 'hub.db');
    new Store(file).close();
    const s = new Store(file); // second open: idempotent
    const cols = (t: string) => s.all<{ name: string }>(`PRAGMA table_info(${t})`).map((c) => c.name);
    for (const c of ['base_sha', 'head_sha', 'remote_head_sha', 'diff_base_sha', 'branch', 'state', 'publish']) assert.ok(cols('git_workspaces').includes(c), c);
    assert.deepEqual(cols('github_integration').filter((c) => /key|secret|token|pem/i.test(c)), [], 'no credential column');
    assert.throws(() => s.run(`INSERT INTO git_workspaces (id, tenant_id, job_id, task_id, repo, branch, base_ref, publish, state, created_at, updated_at) VALUES ('w','t','j','k','r','b','main','none','approved',1,1)`), /CHECK/);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('O8a Hub: scope, branch, dispatch gate, capabilities', () => {
  let f: Fleet;
  const install = (repos: string[], tenant = () => f.tenantId) => f.hub.store.run(
    `INSERT OR REPLACE INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, tenant(), 'app-test', 'inst-test', JSON.stringify(repos), Date.now(), Date.now());
  const gitTask = (jobId: string, git: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    f.owner.call<any>('task_create', { jobId, title: 'git task', kind: 'execution', spec: { prompt: PY }, git, ...extra });

  before(async () => {
    f = await Fleet.create({ mode: 'node_subscription', nodes: [
      { name: 'git-node', policy: { git: { repos: [{ repo: 'github.com/Acme/App', access: 'push-fleet', remote: NOWHERE }, { repo: LIB, access: 'read', remote: NOWHERE }, { repo: 'github.com/acme/notinstalled', access: 'read', remote: NOWHERE }] } } },
      { name: 'plain' },
    ] });
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.name === 'git-node')?.git, 'git capabilities');
  });
  after(async () => f.teardown());

  it('nodes report only canonical repos and access; a forged hello is sanitized (no credentials stored)', async () => {
    const caps = await f.owner.call<any[]>('fleet_capabilities');
    const g = caps.find((n) => n.name === 'git-node').git;
    assert.deepEqual(g.repos, [{ repo: APP, access: 'push-fleet' }, { repo: LIB, access: 'read' }, { repo: 'github.com/acme/notinstalled', access: 'read' }]);
    assert.match(g.version ?? '', /^\d+\.\d+/, 'git --version probed');
    assert.equal(caps.find((n) => n.name === 'plain').git, null);

    const token = f.agent('plain').opts.token;
    const canary = 'ghp_CANARYCANARYCANARY0123456789';
    await fetch(`${f.hubUrl}/node/v1/hello`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'plain', sessions: [], capabilities: {
      agents: ['script-runner'], modes: ['node_subscription'], localAccounts: [], maxConcurrency: 1,
      git: { version: '2.49.0', token: canary, repos: [{ repo: `https://${canary}@github.com/acme/app`, access: 'push-fleet' }, { repo: APP, access: 'admin', path: '/Users/x' }, { repo: LIB, access: 'read', key: canary }] },
    } }) });
    const forged = (await f.owner.call<any[]>('fleet_capabilities', { nodeId: f.nodeIds.get('plain') }))[0].git;
    assert.deepEqual(forged, { version: '2.49.0', repos: [{ repo: LIB, access: 'read' }] });
    assert.ok(!f.hubDbContains(canary), 'no credential-looking value stored');
    await f.restartAgent('plain');
  });

  it('every Git task needs an explicit job grant; installation and node scopes must also cover the repo', async () => {
    install([APP, LIB]);
    const noGrant = (await f.owner.call('job_create', { title: 'no grant' })).id;
    await rejects(gitTask(noGrant, { repo: APP, baseRef: 'main' }), 'repo_not_allowed', /job grant/);
    const empty = (await f.owner.call('job_create', { title: 'empty grant', allowedRepos: [] })).id;
    await rejects(gitTask(empty, { repo: APP, baseRef: 'main' }), 'repo_not_allowed', /job grant/);
    const job = (await f.owner.call('job_create', { title: 'granted', allowedRepos: [APP, LIB, 'github.com/acme/notinstalled', 'github.com/acme/nodeless'] })).id;
    await rejects(gitTask(job, { repo: 'github.com/acme/elsewhere', baseRef: 'main' }), 'repo_not_allowed', /job grant/);
    await rejects(gitTask(job, { repo: 'github.com/acme/notinstalled', baseRef: 'main' }), 'repo_not_allowed', /GitHub installation/);
    install([APP, LIB, 'github.com/acme/nodeless']);
    await rejects(gitTask(job, { repo: 'github.com/acme/nodeless', baseRef: 'main' }), 'repo_not_allowed', /node allowlist/);
    await rejects(gitTask(job, { repo: LIB, baseRef: 'main', publish: 'branch' }), 'repo_not_allowed', /node allowlist/); // publishing needs push-fleet
    await rejects(f.owner.call('job_create', { title: 'bad', allowedRepos: ['https://github.com/acme/app'] }), 'invalid_spec');

    // Another tenant: no installation at all → refused even with a grant and a matching node.
    const other = f.hub.bootstrapTenant('neighbour', 'n@example.com');
    const oc = new McpClient(`${f.hubUrl}/mcp`, other.token);
    const oj = (await oc.call('job_create', { title: 'theirs', allowedRepos: [APP] })).id;
    await rejects(oc.call('task_create', { jobId: oj, title: 'x', kind: 'execution', spec: { prompt: PY }, git: { repo: APP, baseRef: 'main' } }), 'repo_not_allowed', /GitHub installation/);
  });

  it('the Hub builds the branch; callers cannot set it or inject SessionSpec.git', async () => {
    const job = (await f.owner.call('job_create', { title: 'branch', allowedRepos: [APP] })).id;
    for (const extra of [{ branch: 'main' }, { branch: `fleet/${job}/x` }, { ref: 'refs/heads/main' }]) {
      await rejects(gitTask(job, { repo: APP, baseRef: 'main', ...extra }), 'invalid_spec', /not accepted/);
    }
    for (const baseRef of ['main..evil', '@{-1}', '-x', 'a b']) await rejects(gitTask(job, { repo: APP, baseRef }), 'invalid_spec', /baseRef/);
    const t = await gitTask(job, { repo: 'github.com/ACME/App', baseRef: 'main' });
    assert.equal(t.git.branch, `fleet/${job}/${t.id}`);
    assert.equal(t.git.repo, APP);
    // SessionSpec.git cannot come from tool input, neither via task_create.spec nor session_create.
    const forged = { repo: APP, branch: 'main', baseSha: SHA1('f'), publish: 'branch' };
    const plain = await f.owner.call<any>('task_create', { jobId: job, title: 'plain', kind: 'execution', spec: { prompt: PY, git: forged } });
    assert.equal(plain.spec.git, undefined);
    assert.equal(plain.git, null);
    const local = f.hub.localAccountId(f.tenantId);
    const s = await f.owner.call<any>('session_create', { accountId: local, spec: { agent: 'script-runner', workspace: 'w', prompt: PY, git: forged } });
    assert.equal(s.spec.git, undefined);
    await f.waitState(s.id, ['completed', 'failed']);
  });

  it('a Git task never gets a session without a valid Hub-resolved base SHA', async () => {
    const job = (await f.owner.call('job_create', { title: 'gate', allowedRepos: [APP] })).id;
    const t = await gitTask(job, { repo: APP, baseRef: 'main' });
    const other = await f.owner.call<any>('task_create', { jobId: job, title: 'non-git', kind: 'execution', spec: { prompt: PY } });
    await sleep(300);
    const waiting = await f.owner.call<any>('task_get', { taskId: t.id });
    assert.deepEqual([waiting.status, waiting.session, waiting.waitReason, waiting.git.state, waiting.git.baseSha], ['queued', null, GIT_BASE_WAIT, 'pending', null]);
    assert.deepEqual(f.hub.store.all('SELECT id FROM sessions WHERE task_id = ?', t.id), []);
    assert.equal((await f.waitFor(async () => { const x = await f.owner.call<any>('task_get', { taskId: other.id }); return x.status === 'completed' ? x : null; }, 'non-git task')).status, 'completed', 'other tasks are unaffected');
    // A malformed SHA written by a bug still does not dispatch.
    for (const bad of ['not-a-sha', 'a'.repeat(39), SHA1('A')]) {
      f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', bad, t.id);
      f.hub.schedule();
      await sleep(100);
      assert.deepEqual(f.hub.store.all('SELECT id FROM sessions WHERE task_id = ?', t.id), [], bad);
    }
  });

  it('with a valid base SHA (as O8d will set it) the scope is re-checked, and the node fails the attempt when it cannot fetch', async () => {
    const job = (await f.owner.call('job_create', { title: 'later', allowedRepos: [APP] })).id;
    const t = await gitTask(job, { repo: APP, baseRef: 'main', publish: 'branch' });
    install([LIB]); // the installation lost the repo
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', SHA1('a'), t.id);
    f.hub.schedule();
    await f.waitFor(async () => (await f.owner.call<any>('task_get', { taskId: t.id })).waitReason?.includes('no longer in the GitHub installation'), 'scope re-check');
    assert.deepEqual(f.hub.store.all('SELECT id FROM sessions WHERE task_id = ?', t.id), []);
    install([APP, LIB]);
    f.hub.schedule();
    const done = await f.waitFor(async () => { const x = await f.owner.call<any>('task_get', { taskId: t.id }); return x.status === 'failed' ? x : null; }, 'node refuses');
    assert.equal(done.session.nodeId, f.nodeIds.get('git-node'), 'placed only on a node whose allowlist has push-fleet for the repo');
    assert.equal(done.error, 'git_fetch_failed: fetch_failed', 'the node tried its (unreachable loopback) remote and failed closed');
    const spec = JSON.parse(f.hub.store.get<{ spec: string }>('SELECT spec FROM sessions WHERE id = ?', done.session.id)!.spec);
    assert.deepEqual(spec.git, { repo: APP, branch: `fleet/${job}/${t.id}`, baseSha: SHA1('a'), publish: 'branch' });
    const wsRow = () => f.hub.store.get<any>('SELECT session_id, state, head_sha FROM git_workspaces WHERE task_id = ?', t.id)!;
    assert.equal(wsRow().session_id, done.session.id, 'the dispatched attempt owns the workspace');
    // That attempt's (unverified) claims never carry over: a retry starts from pending with no head.
    f.hub.store.run(`UPDATE git_workspaces SET state = 'local_committed', head_sha = ? WHERE task_id = ?`, SHA1('9'), t.id);
    await f.owner.call('task_retry', { taskId: t.id });
    const again = await f.waitFor(async () => { const x = await f.owner.call<any>('task_get', { taskId: t.id }); return x.status === 'failed' && x.session.id !== done.session.id ? x : null; }, 'retry');
    assert.deepEqual({ ...wsRow() }, { session_id: again.session.id, state: 'pending', head_sha: null });
  });

  it('job tokens use the job grant ∩ their own grant; a token without allowedRepos gets no Git', async () => {
    const job = (await f.owner.call('job_create', { title: 'token', allowedRepos: [APP, LIB] })).id;
    const bare = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(job));
    await rejects(bare.call('task_create', { jobId: job, title: 'x', kind: 'execution', spec: { prompt: PY }, git: { repo: APP, baseRef: 'main' } }), 'repo_not_allowed', /job grant/);
    const scoped = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(job, { allowedRepos: [LIB] }));
    await rejects(scoped.call('task_create', { jobId: job, title: 'x', kind: 'execution', spec: { prompt: PY }, git: { repo: APP, baseRef: 'main' } }), 'repo_not_allowed', /job grant/);
    const ok = await scoped.call<any>('task_create', { jobId: job, title: 'x', kind: 'execution', spec: { prompt: PY }, git: { repo: LIB, baseRef: 'main' } });
    assert.equal(ok.git.state, 'pending');
    // MINOR-5: fleet_capabilities shows a job token only the repos it may use.
    const reposSeen = async (c: McpClient) => (await c.call<any[]>('fleet_capabilities')).find((n) => n.name === 'git-node').git.repos.map((x: any) => x.repo);
    assert.deepEqual(await reposSeen(f.owner), [APP, LIB, 'github.com/acme/notinstalled'], 'the owner sees every repo');
    assert.deepEqual(await reposSeen(scoped), [LIB], 'job grant ∩ token grant');
    assert.deepEqual(await reposSeen(bare), [], 'no token grant, no repos');
    const narrow = (await f.owner.call('job_create', { title: 'narrow', allowedRepos: [APP] })).id;
    assert.deepEqual(await reposSeen(new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(narrow, { allowedRepos: [APP, LIB] }))), [APP], 'a token grant beyond the job grant adds nothing');
    // orchestrate stores allowedRepos in the job grant (its token is derived from it).
    const o = await f.owner.call<any>('orchestrate', { goal: 'g', agent: 'scripted', allowedRepos: ['github.com/Acme/App'] });
    assert.deepEqual(o.job.grant.allowedRepos, [APP]);
    await f.owner.call('job_cancel', { jobId: o.job.id });
  });
});

describe('O8a Hub: Git event claims (forged, replayed, fenced per attempt)', () => {
  let f: Fleet;
  let job: string;
  let taskId: string;
  let x: string; // attempt X on git-node
  let branch: string;
  let seq = 100;
  const base = SHA1('b');
  const post = (token: string, data: Record<string, unknown>, s = x, n = ++seq) => fetch(`${f.hubUrl}/node/v1/events`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ events: [{ sessionId: s, seq: n, type: 'git', data: { repo: APP, branch, ...data }, ts: Date.now() }] }),
  }).then((r) => r.json() as Promise<{ accepted: number }>);
  const ws = () => ({ ...f.hub.store.get<any>('SELECT state, head_sha FROM git_workspaces WHERE task_id = ?', taskId)! });
  // O8C-4: a push is claimed only through a one-time permit (the event path refuses push claims).
  const nodeApi = (token: string, p: string, body: unknown) => fetch(`${f.hubUrl}/node/v1/sessions/${p}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).then((r) => r.json() as Promise<any>);
  const pushWithPermit = async (token: string, s: string, headSha: string, extra: Record<string, unknown> = {}) => {
    const p = await nodeApi(token, `${s}/publish-permit`, { repo: APP, branch, headSha });
    assert.ok(p.permitId, JSON.stringify(p));
    const c = await nodeApi(token, `${s}/publish-permit/${p.permitId}/claim`, { repo: APP, branch, headSha, ...extra });
    assert.equal(c.accepted, true, JSON.stringify(c));
    return p.permitId as string;
  };
  const row = () => f.hub.store.get<any>('SELECT * FROM git_workspaces WHERE task_id = ?', taskId)!;
  const refusals = () => f.hub.store.all<{ data: string }>(`SELECT data FROM audit WHERE action = 'git.claim_refused'`).map((r) => JSON.parse(r.data).reason);
  const gitEvents = (s: string) => f.hub.store.all<{ data: string }>(`SELECT data FROM events WHERE type = 'git' AND session_id = ? ORDER BY id`, s).map((e) => JSON.parse(e.data));
  const token = (name: string) => f.agent(name).opts.token;
  /** A new live attempt on `node`, bound to the workspace the way startAttempt does (no Git runs here). */
  const attempt = (node: string) => {
    const id = randomUUID();
    const now = Date.now();
    f.hub.store.run(`INSERT INTO sessions (id, tenant_id, created_by, account_id, mode, node_id, state, desired, spec, created_at, updated_at, task_id) VALUES (?,?,?,?,'node_subscription',?,'running','running',?,?,?,?)`,
      id, f.tenantId, f.userId, f.hub.localAccountId(f.tenantId), f.nodeIds.get(node)!, JSON.stringify({ agent: 'script-runner', workspace: 'w', prompt: PY }), now, now, taskId);
    assert.ok((f.hub as any).bindGitWorkspace(row(), id), 'bound');
    f.hub.store.run('UPDATE tasks SET current_session_id = ?, status = ?, attempts = attempts + 1 WHERE id = ?', id, 'running', taskId);
    return id;
  };

  before(async () => {
    const repos = { git: { repos: [{ repo: APP, access: 'push-fleet' as const, remote: NOWHERE }] } };
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'git-node', policy: repos }, { name: 'git-node-y', policy: repos }, { name: 'other' }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, 'a', 'i', JSON.stringify([APP]), Date.now(), Date.now());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).filter((n) => n.git).length === 2, 'git caps');
    job = (await f.owner.call('job_create', { title: 'claims', allowedRepos: [APP] })).id;
    const t = await f.owner.call<any>('task_create', { jobId: job, title: 'g', kind: 'execution', spec: { prompt: PY }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
    taskId = t.id;
    branch = t.git.branch;
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', base, taskId);
    x = attempt('git-node');
  });
  after(async () => f.teardown());

  it('accepts the claim chain; refused claims are audited, never stored, never counted (MAJOR-1)', async () => {
    const node = token('git-node');
    const ok = async (d: Record<string, unknown>, s = x, n = ++seq) => assert.equal((await post(node, d, s, n)).accepted, 1, JSON.stringify(d));
    const no = async (d: Record<string, unknown>, tok = node) => assert.equal((await post(tok, d)).accepted, 0, JSON.stringify(d));
    await ok({ kind: 'workspace', baseSha: base });
    assert.equal(ws().state, 'workspace_ready');
    await ok({ kind: 'commit', parentSha: base, headSha: SHA1('1') });
    assert.deepEqual(ws(), { state: 'local_committed', head_sha: SHA1('1') });
    await no({ kind: 'commit', parentSha: base, headSha: SHA1('1') }); // replay with a NEW seq: stale parent
    await ok({ kind: 'commit', parentSha: SHA1('1'), headSha: SHA1('2') });
    await no({ kind: 'push', headSha: SHA1('1') }); // stale push (and: no push on the event path, O8C-4)
    const permit = await pushWithPermit(node, x, SHA1('2'), { state: 'merged', remoteHeadSha: SHA1('2') }); // extra fields dropped
    assert.deepEqual(ws(), { state: 'publish_claimed', head_sha: SHA1('2') });
    await no({ kind: 'push', headSha: SHA1('2') }); // replayed push (event path)
    assert.deepEqual(await nodeApi(node, `${x}/publish-permit/${permit}/claim`, { repo: APP, branch, headSha: SHA1('2') }), { refused: 'publish_permit_used' }, 'replayed permit');
    for (const kind of ['remote_published', 'reviewed', 'merged']) await no({ kind, headSha: SHA1('2') });
    await ok({ kind: 'commit', parentSha: SHA1('2'), headSha: SHA1('3') });
    assert.deepEqual(ws(), { state: 'local_committed', head_sha: SHA1('3') });
    await no({ kind: 'push', headSha: SHA1('3'), branch: 'main' }); // not a fleet branch: rejected outright
    await no({ kind: 'push', headSha: SHA1('3'), branch: `fleet/${job}/${randomUUID()}` }); // another task's branch
    await no({ kind: 'sync', branch: `${branch} ghp_LEAKLEAKLEAK` }); // free text in the branch
    await no({ kind: 'push', headSha: SHA256('3') }); // other object-id algorithm
    const dupSeq = ++seq;
    await ok({ kind: 'sync' }, x, dupSeq);
    assert.equal((await post(node, { kind: 'sync' }, x, dupSeq)).accepted, 0, 'same (session, seq) is a duplicate');
    await pushWithPermit(node, x, SHA1('3'));
    await no({ kind: 'commit', parentSha: SHA1('3'), headSha: SHA1('4') }, token('other')); // not the node holding the attempt
    const neighbour = f.hub.bootstrapTenant('n', 'n@example.com');
    const { code } = await new McpClient(`${f.hubUrl}/mcp`, neighbour.token).call<any>('fleet_enrollment_code_create');
    const foreign = await NodeAgent.enroll(f.hubUrl, code, 'foreign');
    await no({ kind: 'commit', parentSha: SHA1('3'), headSha: SHA1('4') }, foreign.token); // another tenant
    assert.deepEqual(ws(), { state: 'publish_claimed', head_sha: SHA1('3') });
    // Push claims on the event stream are refused before the guard (O8C-4); the guard's own push
    // checks (head, state, branch, algorithm) are covered by the applyGitClaim unit tests above.
    assert.deepEqual(refusals(), ['parent_mismatch', 'publish_claim_requires_permit', 'publish_claim_requires_permit', 'publish_permit_used',
      'publish_claim_requires_permit', 'publish_claim_requires_permit']);
    assert.equal(f.hub.store.all(`SELECT id FROM audit WHERE action = 'git.event_rejected'`).length, 5, 'unknown kinds and non-fleet branches rejected and audited');
    // Only the accepted claims are in the session stream (PWA / orchestrator), sanitized.
    const stored = gitEvents(x);
    assert.deepEqual(stored.map((e) => e.kind), ['workspace', 'commit', 'commit', 'push', 'commit', 'sync', 'push'], 'stored kinds');
    assert.ok(stored.every((e) => e.branch === branch) && !JSON.stringify(stored).match(/remoteHeadSha|merged|ghp_/), 'sanitized only');
    const visible = await f.owner.call<any>('session_events', { sessionId: x });
    assert.equal(visible.events.filter((e: any) => e.type === 'git').length, stored.length, 'session_events shows accepted claims only');
  });

  it('a retry X → Y never inherits X\'s head; stale events from X are refused; Y builds its own chain (MAJOR-2)', async () => {
    f.hub.store.run(`UPDATE sessions SET state = 'lost' WHERE id = ?`, x); // X may still be running somewhere
    const y = attempt('git-node-y');
    assert.deepEqual(ws(), { state: 'pending', head_sha: null }, 'reset for the new attempt');
    assert.equal(row().session_id, y);
    const reset = f.hub.store.get<{ data: string }>(`SELECT data FROM audit WHERE action = 'git.workspace_reset' ORDER BY id DESC LIMIT 1`)!;
    assert.deepEqual(JSON.parse(reset.data), { fromSessionId: x, fromState: 'publish_claimed', fromHeadSha: SHA1('3'), toSessionId: y });
    const before = refusals().length;
    // Stale X keeps reporting its own chain.
    for (const d of [{ kind: 'commit', parentSha: SHA1('3'), headSha: SHA1('4') }, { kind: 'push', headSha: SHA1('3') }, { kind: 'workspace', baseSha: base }]) {
      assert.equal((await post(token('git-node'), d, x)).accepted, 0, `stale X ${d.kind}`);
    }
    // Y cannot continue X's chain …
    const yTok = token('git-node-y');
    assert.equal((await post(yTok, { kind: 'commit', parentSha: SHA1('3'), headSha: SHA1('4') }, y)).accepted, 0);
    assert.equal((await post(yTok, { kind: 'push', headSha: SHA1('3') }, y)).accepted, 0);
    // … and builds an independent one from base_sha.
    assert.equal((await post(yTok, { kind: 'workspace', baseSha: base }, y)).accepted, 1);
    assert.equal((await post(yTok, { kind: 'commit', parentSha: base, headSha: SHA1('a') }, y)).accepted, 1);
    await pushWithPermit(yTok, y, SHA1('a'));
    assert.deepEqual(ws(), { state: 'publish_claimed', head_sha: SHA1('a') });
    // X, even claiming on top of Y's head, is fenced out.
    assert.equal((await post(token('git-node'), { kind: 'commit', parentSha: SHA1('a'), headSha: SHA1('5') }, x)).accepted, 0);
    assert.deepEqual(refusals().slice(before), ['not_the_current_attempt', 'publish_claim_requires_permit', 'not_the_current_attempt',
      'commit_claim_in_state_pending', 'publish_claim_requires_permit', 'not_the_current_attempt']);
    // Nor can X get a permit any more (fenced).
    assert.deepEqual(await nodeApi(token('git-node'), `${x}/publish-permit`, { repo: APP, branch, headSha: SHA1('3') }), { denied: 'attempt_cancelled', retry: false });
    // Even if the task pointed back at X (inconsistent row), the workspace stays bound to Y.
    f.hub.store.run('UPDATE tasks SET current_session_id = ? WHERE id = ?', x, taskId);
    assert.equal((await post(token('git-node'), { kind: 'commit', parentSha: SHA1('a'), headSha: SHA1('5') }, x)).accepted, 0);
    assert.equal(refusals().at(-1), 'not_the_workspace_attempt');
    f.hub.store.run('UPDATE tasks SET current_session_id = ? WHERE id = ?', y, taskId);
    assert.deepEqual(ws(), { state: 'publish_claimed', head_sha: SHA1('a') });
  });

  it('claims from an attempt that is not live are refused; writes are compare-and-set (MINOR-4)', async () => {
    const y = row().session_id as string;
    const yTok = token('git-node-y');
    f.hub.store.run(`UPDATE sessions SET state = 'failed' WHERE id = ?`, y);
    assert.equal((await post(yTok, { kind: 'commit', parentSha: SHA1('a'), headSha: SHA1('6') }, y)).accepted, 0);
    assert.equal(refusals().at(-1), 'attempt_not_live');
    f.hub.store.run(`UPDATE sessions SET state = 'running' WHERE id = ?`, y);
    // A concurrent writer (the O8d verifier) changes the row between the guard's read and the write.
    const hub = f.hub as any;
    const orig = hub.gitWorkspace;
    hub.gitWorkspace = function (id: string) {
      const r = orig.call(this, id);
      hub.gitWorkspace = orig;
      this.store.run('UPDATE git_workspaces SET head_sha = ? WHERE task_id = ?', SHA1('e'), id);
      return r;
    };
    assert.equal((await post(yTok, { kind: 'commit', parentSha: SHA1('a'), headSha: SHA1('6') }, y)).accepted, 0);
    assert.equal(refusals().at(-1), 'concurrent_update');
    assert.equal(ws().head_sha, SHA1('e'), 'the concurrent write is not overwritten');
    // Binding a new attempt with a stale row fails too.
    const stale = row();
    f.hub.store.run('UPDATE git_workspaces SET head_sha = ? WHERE task_id = ?', SHA1('f'), taskId);
    assert.equal(hub.bindGitWorkspace(stale, randomUUID()), false);
    assert.equal(row().session_id, y);
  });

  it('a workspace in a Hub-set state never gets a new attempt automatically', () => {
    for (const state of ['remote_published', 'publish_unverified', 'reviewed', 'merged', 'failed', 'abandoned']) {
      f.hub.store.run('UPDATE git_workspaces SET state = ? WHERE task_id = ?', state, taskId);
      const before = f.hub.store.all('SELECT id FROM sessions WHERE task_id = ?', taskId).length;
      (f.hub as any).startAttempt(f.hub.store.get('SELECT * FROM tasks WHERE id = ?', taskId));
      assert.equal(f.hub.store.all('SELECT id FROM sessions WHERE task_id = ?', taskId).length, before, state);
      assert.match(f.hub.store.get<{ wait_reason: string }>('SELECT wait_reason FROM tasks WHERE id = ?', taskId)!.wait_reason, /owner decision/, state);
    }
  });
});

describe('O8a node: allowlist enforcement before any work', () => {
  it('refuses repo, access, branch, base SHA and input violations before any Git work', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'n', policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: NOWHERE }, { repo: LIB, access: 'read', remote: NOWHERE }] } } }] });
    try {
      const agent = f.agent('n') as any;
      const job = randomUUID();
      const okBranch = `fleet/${job}/${randomUUID()}`;
      const result = (git: Record<string, unknown>) => {
        const sid = randomUUID();
        agent.handle({ id: Math.floor(Math.random() * 1e9), type: 'start', assignment: { sessionId: sid, mode: 'node_subscription', provider: 'local', accountId: 'x',
          spec: { agent: 'script-runner', workspace: 'w', prompt: PY, git: { repo: APP, branch: okBranch, baseSha: SHA1('a'), publish: 'none', ...git } } } });
        return agent.outbox.find((e: any) => e.sessionId === sid && e.type === 'state')?.data;
      };
      assert.deepEqual(result({ repo: 'github.com/acme/other' }), { state: 'rejected', reason: 'policy:repo' });
      assert.deepEqual(result({ repo: LIB, publish: 'branch' }), { state: 'rejected', reason: 'policy:repo_access' });
      for (const branch of ['main', 'fleet/x/y', `fleet/${job}/build`, `fleet/${job}/${randomUUID()}/../main`]) assert.deepEqual(result({ branch }), { state: 'rejected', reason: 'policy:branch' }, branch);
      assert.deepEqual(result({ baseSha: 'HEAD' }), { state: 'rejected', reason: 'policy:base_sha' });
      assert.deepEqual(result({}), { state: 'running' }, 'an allowed assignment starts (O8b engine)');
      // D9: Git sessions never take Hub artifact inputs.
      const sid = randomUUID();
      agent.handle({ id: 1, type: 'start', assignment: { sessionId: sid, mode: 'node_subscription', provider: 'local', accountId: 'x',
        spec: { agent: 'script-runner', workspace: 'w2', prompt: PY, inputs: [{ artifactId: 1, path: 'a', size: 1, sha256: 'x' }], git: { repo: APP, branch: okBranch, baseSha: SHA1('a'), publish: 'none' } } } });
      assert.deepEqual(agent.outbox.find((e: any) => e.sessionId === sid && e.type === 'state')?.data, { state: 'rejected', reason: 'policy:git_inputs' });
      assert.throws(() => new NodeAgent({ ...f.agentOptions.get('n')!, policy: { ...f.agentOptions.get('n')!.policy, git: { repos: [{ repo: 'https://github.com/acme/app', access: 'read' }] } } }), /invalid policy.git.repos/);
    } finally {
      await f.teardown();
    }
  });
});

describe('O8a-F1 precise node scope at task_create', () => {
  it('only nodes that could take the task count for the node allowlist', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [
      { name: 'git-node', policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: NOWHERE }] } } },
      { name: 'plain' },
    ] });
    try {
      f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, 'a', 'i', JSON.stringify([APP]), Date.now(), Date.now());
      await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
      const job = (await f.owner.call('job_create', { title: 'scope', allowedRepos: [APP] })).id;
      const mk = (client: McpClient, extra: Record<string, unknown>) => client.call<any>('task_create', { jobId: job, title: 'x', kind: 'execution', spec: { prompt: PY }, git: { repo: APP, baseRef: 'main' }, ...extra });
      const plain = f.nodeIds.get('plain')!;
      const gitNode = f.nodeIds.get('git-node')!;
      await rejects(mk(f.owner, { nodeId: plain }), 'repo_not_allowed', /node allowlist/);
      assert.equal((await mk(f.owner, { nodeId: gitNode })).git.state, 'pending');
      assert.equal((await mk(f.owner, {})).git.state, 'pending', 'unpinned: any node counts');
      const onlyPlain = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(job, { allowedRepos: [APP], allowedNodeIds: [plain] }));
      await rejects(mk(onlyPlain, {}), 'repo_not_allowed', /node allowlist/);
      const both = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(job, { allowedRepos: [APP], allowedNodeIds: [plain, gitNode] }));
      assert.equal((await mk(both, {})).git.state, 'pending');
      // Offline nodes still count (they may come back).
      await f.agent('git-node').stop();
      assert.equal((await mk(f.owner, { nodeId: gitNode })).git.state, 'pending');
    } finally {
      await f.teardown();
    }
  });
});

describe('O8a-F2 additive migration from a pre-O8a database', () => {
  it('opening an O8.0 database adds the Git tables and leaves existing rows unchanged', async () => {
    const { Store: OldStore } = await import('./fixtures/store-pre-o8a.ts');
    const dir = mkdtempSync(path.join(tmpdir(), 'pre-o8a-'));
    try {
      const file = path.join(dir, 'hub.db');
      const old = new OldStore(file);
      const now = Date.now();
      old.run(`INSERT INTO tenants (id, name, created_at) VALUES ('t1', 'default', ?)`, now);
      old.run(`INSERT INTO users (id, tenant_id, email, role) VALUES ('u1', 't1', 'owner@example.invalid', 'owner')`);
      old.run(`INSERT INTO jobs (id, tenant_id, title, status, created_by, created_at, updated_at) VALUES ('j1', 't1', 'old job', 'open', 'u1', ?, ?)`, now, now);
      old.run(`INSERT INTO tasks (id, tenant_id, job_id, key, title, kind, spec, status, created_by, created_at, updated_at)
        VALUES ('k1', 't1', 'j1', 'a', 'old task', 'execution', '{"agent":"script-runner","workspace":"w","prompt":"x"}', 'completed', 'u1', ?, ?)`, now, now);
      const tables = (s: { all: (sql: string) => unknown[] }) => (s.all(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`) as { name: string }[]).map((r) => r.name);
      const before = tables(old);
      assert.ok(!before.includes('git_workspaces') && !before.includes('github_integration'), 'a real pre-O8a schema');
      const snapshot = (s: { all: (sql: string) => unknown[] }) => JSON.stringify(['tenants', 'users', 'jobs', 'tasks', 'tokens'].map((t) => s.all(`SELECT * FROM ${t} ORDER BY rowid`)));
      const rowsBefore = snapshot(old);
      old.close();

      const cur = new Store(file);
      const after = tables(cur);
      for (const t of before) assert.ok(after.includes(t), `kept ${t}`);
      assert.ok(after.includes('git_workspaces') && after.includes('github_integration'));
      assert.equal(snapshot(cur), rowsBefore, 'existing rows unchanged');
      // The new tables work on the migrated database.
      cur.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES ('t1', '5', '7', '[]', ?, ?)`, now, now);
      assert.equal(cur.all('SELECT * FROM github_integration').length, 1);
      cur.db.close();
      // Opening it again is idempotent.
      const again = new Store(file);
      assert.deepEqual(tables(again), after);
      again.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
