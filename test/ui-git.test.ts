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
