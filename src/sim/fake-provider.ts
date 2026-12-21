import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readJson, sendJson } from '../shared/http.ts';

/**
 * Simulated model provider with per-ACCOUNT rolling-window quota. Several credentials can map to
 * one account (the same subscription logged in on two machines), so quota is shared exactly like
 * a real provider account. `resetSignal` controls which rate-limit signal it emits.
 */
export type ResetSignal = 'retry_after' | 'reset_header' | 'body_text' | 'none';

interface Bucket {
  windowMs: number;
  maxRequests: number;
  resetSignal: ResetSignal;
  hits: number[];
}

export interface ProviderCall {
  credential: string;
  account: string;
  status: number;
  at: number;
}

export class FakeProvider {
  url = '';
  calls: ProviderCall[] = [];
  private credentials = new Map<string, string>();
  private buckets = new Map<string, Bucket>();
  private server: http.Server | null = null;

  addAccount(account: string, opts: { windowMs: number; maxRequests: number; resetSignal?: ResetSignal }): void {
    this.buckets.set(account, { windowMs: opts.windowMs, maxRequests: opts.maxRequests, resetSignal: opts.resetSignal ?? 'retry_after', hits: [] });
  }

  addCredential(credential: string, account: string): void {
    this.credentials.set(credential, account);
  }

  callsFor(account: string, status?: number): ProviderCall[] {
    return this.calls.filter((c) => c.account === account && (status === undefined || c.status === status));
  }

  async start(): Promise<string> {
    this.server = http.createServer(async (req, res) => {
      const auth = req.headers['authorization'];
      const credential = typeof req.headers['x-api-key'] === 'string'
        ? req.headers['x-api-key']
        : typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const account = this.credentials.get(credential);
      const now = Date.now();
      if (!account || req.url !== '/v1/messages' || req.method !== 'POST') {
        this.calls.push({ credential, account: account ?? '?', status: 401, at: now });
        return sendJson(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid credential' } });
      }
      await readJson(req);
      const b = this.buckets.get(account)!;
      b.hits = b.hits.filter((t) => t > now - b.windowMs);
      if (b.hits.length >= b.maxRequests) {
        const resetAt = b.hits[0]! + b.windowMs;
        const headers: Record<string, string> = {};
        let message = 'rate limited';
        if (b.resetSignal === 'retry_after') headers['retry-after'] = String((resetAt - now) / 1000);
        if (b.resetSignal === 'reset_header') headers['anthropic-ratelimit-requests-reset'] = new Date(resetAt).toISOString();
        if (b.resetSignal === 'body_text') message = `Claude usage limit reached. Your limit resets at ${new Date(resetAt).toISOString()}`;
        this.calls.push({ credential, account, status: 429, at: now });
        return sendJson(res, 429, { type: 'error', error: { type: 'rate_limit_error', message } }, headers);
      }
      b.hits.push(now);
      this.calls.push({ credential, account, status: 200, at: now });
      sendJson(res, 200, {
        id: `msg_${now}`, type: 'message', role: 'assistant', model: 'simulated',
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
        usage: { input_tokens: 12, output_tokens: 8 },
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const closed = new Promise<void>((r) => this.server!.close(() => r()));
    this.server.closeAllConnections();
    await closed;
  }
}
