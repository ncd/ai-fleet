import { parseRateLimit } from '../../shared/quota.ts';
import { sleep } from '../../shared/http.ts';
import type { DriverContext, DriverOutcome, SessionDriver } from '../driver.ts';

/**
 * Deterministic stand-in for an AI CLI: one Messages API call per step, checkpoint after each
 * step, pause/cancel only at step boundaries. Used by tests and the A/B evaluation; it exercises
 * the same agent, protocol and credential paths a real driver would.
 */
export class ScriptedDriver implements SessionDriver {
  retryMs: number;

  constructor(opts: { retryMs?: number } = {}) {
    this.retryMs = opts.retryMs ?? 100;
  }

  async run(ctx: DriverContext): Promise<DriverOutcome> {
    const total = ctx.spec.steps ?? 3;
    let step = Number((ctx.checkpoint as { step?: number } | undefined)?.step ?? 0);
    let reportedUnreachable = false;
    while (step < total) {
      const stop = ctx.stopRequested();
      if (stop === 'cancel') return { kind: 'cancelled' };
      if (stop === 'pause') return { kind: 'paused', reason: ctx.pauseReason(), checkpoint: { step } };

      let res: Response;
      try {
        res = await ctx.fetch(`${ctx.access.baseUrl}/v1/messages`, {
          method: 'POST',
          headers: { ...ctx.access.headers, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({
            model: ctx.spec.model ?? 'simulated',
            max_tokens: 16,
            messages: [{ role: 'user', content: `${ctx.spec.prompt} [step ${step + 1}/${total}]` }],
          }),
        });
      } catch {
        if (!reportedUnreachable) {
          ctx.progress('model endpoint unreachable; retrying', { step });
          reportedUnreachable = true;
        }
        await sleep(this.retryMs);
        continue;
      }
      reportedUnreachable = false;
      if (res.status === 429) {
        const body = await res.text();
        return { kind: 'paused', reason: 'quota', checkpoint: { step }, signal: parseRateLimit(429, res.headers, body, Date.now())! };
      }
      if (!res.ok) {
        const body = await res.text();
        return { kind: 'failed', error: `model_http_${res.status}: ${body.slice(0, 200)}` };
      }
      const json = (await res.json()) as { usage?: { input_tokens?: number; output_tokens?: number } };
      ctx.usage({ inputTokens: json.usage?.input_tokens ?? 0, outputTokens: json.usage?.output_tokens ?? 0 });
      step++;
      ctx.saveCheckpoint?.({ step });
      ctx.progress(`step ${step}/${total} done`, { step, total });
      if (ctx.spec.stepDelayMs) await sleep(ctx.spec.stepDelayMs);
    }
    if (ctx.input) {
      // Interactive follow-up: one model call carrying the instruction.
      const res = await ctx.fetch(`${ctx.access.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { ...ctx.access.headers, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: ctx.spec.model ?? 'simulated', max_tokens: 16, messages: [{ role: 'user', content: ctx.input }] }),
      }).catch(() => null);
      if (!res || !res.ok) return { kind: 'failed', error: `follow-up call failed: ${res?.status ?? 'network'}` };
      ctx.progress(`follow-up done: ${ctx.input.slice(0, 60)}`);
      return { kind: 'completed', summary: `follow-up handled: ${ctx.input.slice(0, 120)}` };
    }
    return { kind: 'completed', summary: `${total} steps completed` };
  }
}
