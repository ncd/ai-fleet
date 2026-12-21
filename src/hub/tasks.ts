import { ToolError } from '../shared/mcp.ts';
import type { NodeCapabilities, SessionState, TaskRequires, TaskStatus } from '../shared/types.ts';

/** Pure task-model helpers (O2). The Hub owns persistence; these hold the rules. */

export const TASK_LIMITS = {
  tasksPerJob: 200,
  dependsOn: 20,
  inputs: 20,
  requiredTools: 20,
  maxAttempts: 5,
};

const TOOL_REQ = /^([A-Za-z0-9._+-]{1,64})(?:>=(\d+(?:\.\d+){0,3}))?$/;
const LABEL_KEY = /^[a-z0-9_.-]{1,32}$/;
const LABEL_VALUE = /^[A-Za-z0-9_.:-]{1,32}$/;
const WORD = /^[a-z0-9_]{1,24}$/;
export const TASK_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function validateRequires(raw: unknown): TaskRequires {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ToolError('invalid_spec', 'requires must be an object');
  const r = raw as Record<string, unknown>;
  const out: TaskRequires = {};
  if (r.tools !== undefined) {
    if (!Array.isArray(r.tools) || r.tools.length > TASK_LIMITS.requiredTools) throw new ToolError('invalid_spec', 'requires.tools must be a short list');
    out.tools = r.tools.map((t) => {
      if (typeof t !== 'string' || !TOOL_REQ.test(t)) throw new ToolError('invalid_spec', `bad tool requirement: ${String(t).slice(0, 80)}`);
      return t;
    });
  }
  if (r.labels !== undefined) {
    if (!r.labels || typeof r.labels !== 'object' || Array.isArray(r.labels)) throw new ToolError('invalid_spec', 'requires.labels must be an object');
    out.labels = {};
    for (const [k, v] of Object.entries(r.labels)) {
      if (!LABEL_KEY.test(k) || typeof v !== 'string' || !LABEL_VALUE.test(v)) throw new ToolError('invalid_spec', `bad label requirement: ${k.slice(0, 40)}`);
      out.labels[k] = v;
    }
  }
  for (const k of ['os', 'arch'] as const) {
    if (r[k] === undefined) continue;
    if (typeof r[k] !== 'string' || !WORD.test(r[k] as string)) throw new ToolError('invalid_spec', `bad ${k} requirement`);
    out[k] = r[k] as string;
  }
  const unknown = Object.keys(r).filter((k) => !['tools', 'labels', 'os', 'arch'].includes(k));
  if (unknown.length) throw new ToolError('invalid_spec', `unknown requirement: ${unknown[0]!.slice(0, 40)}`);
  return out;
}

/** "3.12.16" ≥ "3.10"? Dotted numeric; a missing or non-numeric version never satisfies a minimum. */
export function versionAtLeast(version: string | null, min: string): boolean {
  if (!version) return false;
  const v = version.split(/[-+]/)[0]!.split('.').map(Number);
  const m = min.split('.').map(Number);
  if (v.some((x) => !Number.isFinite(x))) return false;
  for (let i = 0; i < m.length; i++) {
    const a = v[i] ?? 0;
    if (a !== m[i]) return a > m[i]!;
  }
  return true;
}

/** Does a node's registry satisfy the task's requirements (the driver is checked separately)? */
export function satisfies(caps: NodeCapabilities, req: TaskRequires): boolean {
  for (const t of req.tools ?? []) {
    const [, name, min] = t.match(TOOL_REQ)!;
    const tool = (caps.tools ?? []).find((x) => x.name === name);
    if (!tool) return false;
    if (min && !versionAtLeast(tool.version, min)) return false;
  }
  for (const [k, v] of Object.entries(req.labels ?? {})) {
    if (caps.resources?.labels?.[k] !== v) return false;
  }
  if (req.os && caps.resources?.os !== req.os) return false;
  if (req.arch && caps.resources?.arch !== req.arch) return false;
  return true;
}

export function requirementText(agent: string, req: TaskRequires): string {
  const parts = [`driver ${agent}`, ...(req.tools ?? []), ...Object.entries(req.labels ?? {}).map(([k, v]) => `${k}=${v}`)];
  if (req.os) parts.push(`os ${req.os}`);
  if (req.arch) parts.push(`arch ${req.arch}`);
  return parts.join(', ');
}

/**
 * I1: the task status implied by its current attempt. Terminal task statuses are final and are
 * never derived (a late result on a lost attempt does not revive a task).
 */
export function statusFromSession(state: SessionState): TaskStatus {
  switch (state) {
    case 'queued':
    case 'assigned':
      return 'queued';
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'failed':
    case 'lost':
      return 'failed';
    default:
      return 'running';
  }
}

export { safeRelPath } from '../shared/paths.ts';
