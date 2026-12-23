import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// O8g-1: the PWA job page tells node claims apart from GitHub-verified Git states.
const B = 'fleet/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222';
const base = { repo: 'github.com/acme/app', branch: B, diffBaseSha: 'a'.repeat(40), remoteHeadSha: null, verified: false, verifiedAt: null, links: { compare: null, pr: null } };

describe('O8G-1 job page Git state', () => {
  it('shows node claims as unverified, without links; verified states with time, SHA and links', async () => {
    const { gitLine } = await import(String(new URL('../ui/js/live/jobs.js', import.meta.url)));
    assert.equal(gitLine(null), '');
    for (const state of ['local_committed', 'publish_claimed']) {
      const html = gitLine({ ...base, state, headSha: 'c'.repeat(40) });
      assert.match(html, /unverified|node claim/);
      assert.doesNotMatch(html, /href=/, 'no GitHub links for a claim');
      assert.doesNotMatch(html, /ccccccc/, 'the claimed head is not shown as a verified SHA');
    }
    assert.match(gitLine({ ...base, state: 'publish_unverified' }), /not found on GitHub/);
    const now = Date.now();
    const v = gitLine({ ...base, state: 'remote_published', verified: true, verifiedAt: now - 60_000, remoteHeadSha: 'b'.repeat(40),
      links: { compare: `https://github.com/acme/app/compare/${'a'.repeat(40)}...${'b'.repeat(40)}`, pr: 'https://github.com/acme/app/pull/4' }, prNumber: 4, prState: 'open', ciState: 'success' });
    assert.match(v, /verified on GitHub/);
    assert.match(v, /<code class="small">bbbbbbb<\/code>/);
    assert.match(v, /verified \S/);
    assert.match(v, /rel="noopener noreferrer"/);
    assert.match(v, /PR #4 \(open\)/);
    assert.match(gitLine({ ...base, state: 'reviewed', verified: true, reviewedSha: 'd'.repeat(40), remoteHeadSha: 'd'.repeat(40) }), /reviewed.*ddddddd/s);
    assert.match(gitLine({ ...base, state: 'merged', verified: true, mergeSha: 'e'.repeat(40), remoteHeadSha: 'd'.repeat(40) }), /merged.*eeeeeee/s);
    assert.ok(!gitLine({ ...base, state: 'pending', repo: '<img src=x onerror=1>' }).includes('<img'), 'escaped');
  });
});

describe('O8G-2 diff and CI from GitHub', () => {
  it('renders GitHub file stats and check runs, escaped', async () => {
    const { gitDetailsHtml, gitLine } = await import(String(new URL('../ui/js/live/jobs.js', import.meta.url)));
    const html = gitDetailsHtml({ base: 'a'.repeat(40), head: 'b'.repeat(40), truncated: false,
      files: [{ filename: 'src/<x>.ts', status: 'added', additions: 3, deletions: 1 }], checkRuns: [{ name: 'ci', status: 'completed', conclusion: 'failure' }] });
    assert.match(html, /From GitHub · aaaaaaa…bbbbbbb · 1 file/);
    assert.match(html, /src\/&lt;x&gt;\.ts/);
    assert.match(html, /\+3.*−1/s);
    assert.match(html, /pill crit">ci: failure/);
    assert.match(gitLine({ ...base, state: 'remote_published', verified: true, remoteHeadSha: 'b'.repeat(40) }, 'task-1'), /data-live="git-details" data-task="task-1"/);
    assert.doesNotMatch(gitLine({ ...base, state: 'local_committed' }, 'task-1'), /git-details/, 'not for claims');
  });
});

describe('T-4 job page wording', () => {
  it('shows only the grant limits that are set, and names Hub reviews as reviews', async () => {
    const { grantText, waitingNotice } = await import(String(new URL('../ui/js/live/jobs.js', import.meta.url)));
    assert.equal(grantText(null), '');
    assert.equal(grantText({ allowedRepos: ['github.com/acme/app'] }), '');
    assert.equal(grantText({ maxTasks: 5 }), ' · up to 5 tasks');
    assert.equal(grantText({ maxTasks: 5, allowedNodeIds: ['a', 'b'] }), ' · up to 5 tasks on 2 allowed node(s)');
    const q = (requestedBy: string, status = 'pending', jobId = 'j') => ({ jobId, status, requestedBy });
    assert.equal(waitingNotice([], 'j'), '');
    assert.equal(waitingNotice([q('hub:review', 'answered'), q('job:x', 'pending', 'other')], 'j'), '');
    assert.match(waitingNotice([q('hub:review')], 'j'), /A Git review is waiting for you: .*1 review in your inbox/);
    assert.doesNotMatch(waitingNotice([q('hub:review')], 'j'), /orchestrator/);
    assert.match(waitingNotice([q('job:x'), q('job:x')], 'j'), /The orchestrator is waiting for you: .*2 questions in your inbox/);
    assert.match(waitingNotice([q('job:x'), q('hub:review'), q('hub:review')], 'j'), /orchestrator and a Git review .*1 question and 2 reviews/);
  });
});

describe('DF-1 task retry and cancel in the job page', () => {
  it('offers Retry on a failed task and Cancel on a live one, only in an open job, escaped', async () => {
    const { taskActions } = await import(String(new URL('../ui/js/live/jobs.js', import.meta.url)));
    const state = (status: string) => ({ jobs: [{ id: 'j1', status }] });
    const t = (status: string, id = 't1') => ({ id, jobId: 'j1', status });
    assert.match(taskActions(state('open'), t('failed')), /data-live="task-retry" data-id="t1".*Retry/s);
    for (const s of ['running', 'queued', 'blocked']) assert.match(taskActions(state('open'), t(s)), /data-live="task-cancel"/);
    for (const s of ['completed', 'cancelled']) assert.equal(taskActions(state('open'), t(s)), '');
    assert.equal(taskActions(state('closed'), t('failed')), '', 'no controls once the job is closed');
    assert.equal(taskActions({ jobs: [] }, t('failed')), '', 'unknown job: no controls');
    assert.ok(!taskActions(state('open'), t('failed', '"><img src=x>')).includes('<img'), 'escaped');
  });
});

describe('DF-9 repo choice in the Orchestrate dialog', () => {
  const load = async () => (await import(String(new URL('../ui/js/live/jobs.js', import.meta.url)))).repoChoicesHtml;
  const node = (...repos: [string, string][]) => ({ git: { version: '2', repos: repos.map(([repo, access]) => ({ repo, access })) } });
  const boxes = (html: string) => [...html.matchAll(/value="([^"]*)"( checked)?>/g)].map((m) => [m[1], !!m[2]]);

  it('renders nothing without repos', async () => {
    const html = await load();
    for (const caps of [undefined, [], [{}], [node()]]) assert.equal(html(caps), '');
  });
  it('offers the union once, with push-fleet winning over read in any order', async () => {
    const html = (await load())([node(['github.com/acme/app', 'read']), {}, node(['github.com/acme/app', 'push-fleet'], ['github.com/acme/lib', 'read']), node(['github.com/acme/app', 'read'])]);
    assert.deepEqual(boxes(html), [['github.com/acme/app', true], ['github.com/acme/lib', false]]);
    assert.match(html, /acme\/app<\/code> <span class="pill accent">push-fleet/);
    assert.match(html, /acme\/lib<\/code> <span class="pill neutral">read/);
  });
  it('pre-checks only when exactly one repo is push-fleet', async () => {
    const html = await load();
    assert.deepEqual(boxes(html([node(['github.com/acme/lib', 'read'])])), [['github.com/acme/lib', false]]);
    assert.deepEqual(boxes(html([node(['github.com/acme/a', 'push-fleet'], ['github.com/acme/b', 'push-fleet'])])).map((b) => b[1]), [false, false]);
  });
  it('escapes repo and access', async () => {
    const out = (await load())([node(['"><img src=x>', '<b>'])]);
    assert.doesNotMatch(out, /<img|<b>/);
  });
});

// DF-10: an optional job name in Orchestrate; instructions only for interactive sessions.
describe('DF-10 job name and instruction composer', () => {
  it('sends a trimmed, capped name as the title and omits an empty one', async () => {
    const { orchestrateArgs } = await import(String(new URL('../ui/js/live/jobs.js', import.meta.url)));
    assert.deepEqual(orchestrateArgs({ goal: 'g', name: '  Fix login  ', repos: [] }), { goal: 'g', title: 'Fix login' });
    assert.deepEqual(orchestrateArgs({ goal: 'g', name: '   ', repos: ['github.com/acme/app'] }), { goal: 'g', allowedRepos: ['github.com/acme/app'] });
    assert.equal(orchestrateArgs({ goal: 'g', name: 'x'.repeat(300), repos: [] }).title.length, 200);
  });

  it('renders the composer only for an interactive session', async () => {
    const { composerHtml } = await import(String(new URL('../ui/js/live/views.js', import.meta.url)));
    assert.equal(composerHtml(undefined), '');
    assert.match(composerHtml({ spec: { interactive: true } }), /<textarea/);
    const oneTurn = composerHtml({ spec: {} });
    assert.match(oneTurn, /runs one turn on its own/);
    assert.doesNotMatch(oneTurn, /<textarea|<button|<form/);
  });
});
