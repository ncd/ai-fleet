/**
 * Runs the A/B scenario suite against both execution modes and prints a Markdown comparison.
 * Usage: npm run ab-eval [-- <repetitions>]
 */
import { scenarios, type Metrics } from '../src/sim/scenarios.ts';
import { EXECUTION_MODES, type ExecutionMode } from '../src/shared/types.ts';

const reps = Number(process.argv[2] ?? 3);

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function summarize(runs: Metrics[]): Metrics {
  const out: Metrics = {};
  for (const key of Object.keys(runs[0] ?? {})) {
    const vals = runs.map((r) => r[key]);
    out[key] = vals.every((v) => typeof v === 'number') ? median(vals as number[]) : String(vals[0]);
  }
  return out;
}

const results: Record<string, Record<ExecutionMode, { pass: number; fail: number; metrics: Metrics; errors: string[] }>> = {};
for (const sc of scenarios) {
  results[sc.name] = {} as any;
  for (const mode of EXECUTION_MODES) {
    const runs: Metrics[] = [];
    const errors: string[] = [];
    for (let i = 0; i < reps; i++) {
      try {
        runs.push(await sc.run(mode));
      } catch (err) {
        errors.push((err as Error).message);
      }
    }
    results[sc.name]![mode] = { pass: runs.length, fail: errors.length, metrics: runs.length ? summarize(runs) : {}, errors };
    process.stderr.write(`${sc.name} / ${mode}: ${runs.length}/${reps} passed\n`);
  }
}

console.log(`\n### A/B results (${reps} runs per scenario and mode; numbers are medians)\n`);
console.log('| Scenario | Metric | A: node_subscription | B: hub_api |');
console.log('|---|---|---|---|');
for (const [name, r] of Object.entries(results)) {
  const a = r.node_subscription;
  const b = r.hub_api;
  console.log(`| **${name}** | pass rate | ${a.pass}/${reps} | ${b.pass}/${reps} |`);
  const keys = [...new Set([...Object.keys(a.metrics), ...Object.keys(b.metrics)])];
  for (const k of keys) console.log(`| | ${k} | ${a.metrics[k] ?? '–'} | ${b.metrics[k] ?? '–'} |`);
  for (const e of [...a.errors.map((x) => `A: ${x}`), ...b.errors.map((x) => `B: ${x}`)]) console.log(`| | error | ${e} | |`);
}
