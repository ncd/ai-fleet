import { randomBytes } from 'node:crypto';

/**
 * O8C-4 (A-21, DG-PUB): one-time publish permits. A node may push a task branch only with a permit
 * the Hub issued right after a live D23 check. A permit is bound to node, session (the attempt), repo,
 * branch and head SHA, lives 60 s, and is consumed atomically by the first claim that presents it.
 *
 * Kept in memory on purpose: a Hub restart drops all permits, so nothing issued before the restart can
 * be used after it; the node simply asks again (and the Hub checks D23 again). Node.js runs each call
 * to completion, so check-and-consume below cannot interleave with another consume.
 * A permit is permission to try, not evidence: the push is still verified on GitHub (O8d-5).
 */

export const PERMIT_TTL_MS = 60_000;

export interface PublishPermit {
  id: string;
  nodeId: string;
  sessionId: string;
  repo: string;
  branch: string;
  headSha: string;
  issuedAt: number;
  expiresAt: number;
}

export type ConsumeResult = { ok: true; permit: PublishPermit } | { ok: false; reason: string };

export class PermitStore {
  private readonly permits = new Map<string, PublishPermit & { used: boolean }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  issue(p: Omit<PublishPermit, 'id' | 'issuedAt' | 'expiresAt'>): PublishPermit {
    this.sweep();
    const at = this.now();
    const permit: PublishPermit = { ...p, id: randomBytes(24).toString('base64url'), issuedAt: at, expiresAt: at + PERMIT_TTL_MS };
    this.permits.set(permit.id, { ...permit, used: false });
    return permit;
  }

  /** Check every binding and mark the permit used, in one synchronous step. Any mismatch also burns it. */
  consume(id: string, want: { nodeId: string; sessionId: string; repo: string; branch: string; headSha: string }): ConsumeResult {
    const p = this.permits.get(id);
    if (!p) return { ok: false, reason: 'publish_permit_unknown' };
    if (p.used) return { ok: false, reason: 'publish_permit_used' };
    p.used = true;
    if (this.now() > p.expiresAt) return { ok: false, reason: 'publish_permit_expired' };
    if (p.nodeId !== want.nodeId || p.sessionId !== want.sessionId) return { ok: false, reason: 'publish_permit_wrong_attempt' };
    if (p.repo !== want.repo || p.branch !== want.branch || p.headSha !== want.headSha) return { ok: false, reason: 'publish_permit_mismatch' };
    return { ok: true, permit: { id: p.id, nodeId: p.nodeId, sessionId: p.sessionId, repo: p.repo, branch: p.branch, headSha: p.headSha, issuedAt: p.issuedAt, expiresAt: p.expiresAt } };
  }

  /** Drop every unused permit of an attempt (cancelled, revoked or ended). */
  revokeSession(sessionId: string): void {
    for (const [id, p] of this.permits) if (p.sessionId === sessionId) this.permits.delete(id);
  }

  private sweep(): void {
    const cutoff = this.now() - 10 * PERMIT_TTL_MS;
    for (const [id, p] of this.permits) if (p.expiresAt < cutoff) this.permits.delete(id);
  }
}
