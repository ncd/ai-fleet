import type { QuotaPolicy, QuotaSignal, QuotaSource } from './types.ts';

/**
 * Quota belongs to a provider account (not a node). The Hub folds signals from every node and
 * from its own gateway into one state per account.
 */
export interface QuotaState {
  status: 'available' | 'exhausted';
  /** Epoch ms; null while exhausted = no automatic reset (budget/manual). */
  resetAt: number | null;
  source: QuotaSource | null;
}

export function isAvailable(q: QuotaState, now: number): boolean {
  if (q.status === 'available') return true;
  return q.resetAt !== null && now >= q.resetAt;
}

/** A guessed reset (policy fallback) is weaker than anything the provider or Hub actually stated. */
const isExplicit = (s: QuotaSource | null) => s !== null && s !== 'policy_fallback';

export function applySignal(q: QuotaState, s: QuotaSignal, policy: QuotaPolicy, now: number): QuotaState {
  if (s.kind === 'available') return { status: 'available', resetAt: null, source: s.source };

  let resetAt: number | null;
  let source: QuotaSource = s.source;
  if (s.resetAt === null) resetAt = null;
  else if (typeof s.resetAt === 'number') resetAt = s.resetAt;
  else if (typeof s.retryAfterMs === 'number') resetAt = now + s.retryAfterMs;
  else {
    resetAt = now + policy.fallbackCooldownMs;
    source = 'policy_fallback';
  }
  const next: QuotaState = { status: 'exhausted', resetAt, source };

  // Several nodes / the gateway may report the same exhaustion. Merge without ever
  // letting a guess override a stated reset, and otherwise keep the most conservative one.
  if (q.status === 'exhausted' && !isAvailable(q, now)) {
    if (isExplicit(q.source) && !isExplicit(next.source)) return q;
    if (!isExplicit(q.source) && isExplicit(next.source)) return next;
    if (q.resetAt === null || next.resetAt === null) return { ...next, resetAt: null };
    return next.resetAt >= q.resetAt ? next : q;
  }
  return next;
}

const RESET_HEADERS = [
  'anthropic-ratelimit-requests-reset',
  'anthropic-ratelimit-tokens-reset',
  'anthropic-ratelimit-input-tokens-reset',
  'anthropic-ratelimit-output-tokens-reset',
];
const DURATION_HEADERS = ['x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens'];

/** "6m0s", "1.5s", "250ms", "1h2m" → ms. */
export function parseDurationMs(v: string): number | null {
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let total = 0;
  let matched = false;
  for (const m of v.matchAll(re)) {
    matched = true;
    const n = Number(m[1]);
    total += m[2] === 'h' ? n * 3_600_000 : m[2] === 'm' ? n * 60_000 : m[2] === 's' ? n * 1000 : n;
  }
  return matched ? Math.round(total) : null;
}

/**
 * Turn a rate-limited provider (or gateway) response into a quota signal.
 * Order: explicit fleet header → Retry-After → provider reset headers → reset time in body text →
 * unknown (caller applies the account's configured fallback cool-down).
 */
export function parseRateLimit(status: number, headers: Headers, body: string, now: number): QuotaSignal | null {
  if (status !== 429) return null;
  const raw = body.slice(0, 300);

  const fleet = headers.get('x-fleet-quota-reset');
  if (fleet) {
    const t = Date.parse(fleet);
    if (!Number.isNaN(t)) return { kind: 'exhausted', resetAt: t, source: 'reset_header', raw };
  }
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs)) return { kind: 'exhausted', retryAfterMs: Math.max(0, secs * 1000), source: 'retry_after', raw };
    const t = Date.parse(retryAfter);
    if (!Number.isNaN(t)) return { kind: 'exhausted', resetAt: t, source: 'retry_after', raw };
  }
  const resets = RESET_HEADERS.map((h) => headers.get(h))
    .filter((v): v is string => !!v)
    .map((v) => Date.parse(v))
    .filter((t) => !Number.isNaN(t) && t > now);
  if (resets.length) return { kind: 'exhausted', resetAt: Math.max(...resets), source: 'reset_header', raw };

  const durations = DURATION_HEADERS.map((h) => headers.get(h))
    .filter((v): v is string => !!v)
    .map(parseDurationMs)
    .filter((n): n is number => n !== null);
  if (durations.length) return { kind: 'exhausted', retryAfterMs: Math.max(...durations), source: 'reset_header', raw };

  const m = body.match(/resets?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2}))/i);
  if (m) {
    const t = Date.parse(m[1]!);
    if (!Number.isNaN(t)) return { kind: 'exhausted', resetAt: t, source: 'body_text', raw };
  }
  return { kind: 'exhausted', source: 'policy_fallback', raw };
}
