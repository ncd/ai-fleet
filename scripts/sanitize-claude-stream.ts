/**
 * Turn raw `claude -p --output-format stream-json --verbose` output into a committable fixture.
 * Allowlist per event type: keeps the fields our parser relies on, drops everything personal
 * (hooks, plugins, skills, memory paths, sockets, uuids, usage scopes) and rewrites paths/ids.
 *
 *   node scripts/sanitize-claude-stream.ts <raw.jsonl> <out.jsonl> [--root <dir-to-replace>]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';

const [input, output, ...rest] = process.argv.slice(2);
if (!input || !output) {
  console.error('usage: sanitize-claude-stream.ts <raw.jsonl> <out.jsonl> [--root <dir>]');
  process.exit(2);
}
const rootIdx = rest.indexOf('--root');
const roots = [rootIdx >= 0 ? rest[rootIdx + 1] : undefined].filter((x): x is string => !!x);

const ids = new Map<string, string>();
const fakeId = (real: string, prefix: string) => {
  if (!ids.has(real)) ids.set(real, `${prefix}-${String(ids.size + 1).padStart(4, '0')}`);
  return ids.get(real)!;
};

function scrubText(v: unknown): unknown {
  if (typeof v === 'string') {
    let s = v;
    for (const r of roots) s = s.split(r).join('/work').split(`/private${r}`).join('/work');
    s = s.replace(/\/(private\/)?var\/folders\/[^\s"']+?\/T\/[\w.-]+/g, '/work');
    s = s.split(homedir()).join('/home/user');
    return s.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, 'user@example.com');
  }
  if (Array.isArray(v)) return v.map(scrubText);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubText(x)]));
  return v;
}

const pick = (o: any, keys: string[]) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));

function content(blocks: any[]): any[] {
  return (blocks ?? []).flatMap((b): any[] => {
    if (b?.type === 'text') return [{ type: 'text', text: b.text }];
    if (b?.type === 'tool_use') return [{ type: 'tool_use', id: fakeId(b.id, 'toolu'), name: b.name, input: b.input }];
    if (b?.type === 'tool_result') {
      const c = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
      return [{ type: 'tool_result', tool_use_id: fakeId(b.tool_use_id, 'toolu'), content: c.slice(0, 400), is_error: b.is_error }];
    }
    return []; // thinking & other internal blocks are dropped
  });
}

const out: string[] = [];
for (const line of readFileSync(input, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  let ev: any;
  try { ev = JSON.parse(line); } catch { continue; }
  const sid = ev.session_id ? fakeId(ev.session_id, 'session') : undefined;
  let o: any = null;
  if (ev.type === 'system' && ev.subtype === 'init') {
    o = { ...pick(ev, ['type', 'subtype', 'apiKeySource', 'permissionMode', 'model', 'claude_code_version']), session_id: sid, cwd: '/work/repo',
      tools: (ev.tools ?? []).filter((t: string) => !t.startsWith('mcp__') || t.startsWith('mcp__fleet-node__')),
      mcp_servers: (ev.mcp_servers ?? []).filter((m: any) => m.name === 'fleet-node').map((m: any) => pick(m, ['name', 'status'])) };
  } else if (ev.type === 'assistant' || ev.type === 'user') {
    o = { type: ev.type, session_id: sid, parent_tool_use_id: ev.parent_tool_use_id ? fakeId(ev.parent_tool_use_id, 'toolu') : null,
      message: { role: ev.message?.role, ...(ev.message?.model ? { model: ev.message.model } : {}), content: content(ev.message?.content) } };
    if (!o.message.content.length) o = null;
  } else if (ev.type === 'rate_limit_event') {
    const { usageScopes: _drop, ...info } = ev.rate_limit_info ?? {};
    o = { type: ev.type, session_id: sid, rate_limit_info: info };
  } else if (ev.type === 'result') {
    o = { ...pick(ev, ['type', 'subtype', 'is_error', 'result', 'terminal_reason', 'stop_reason', 'duration_ms', 'num_turns', 'total_cost_usd']), session_id: sid,
      usage: pick(ev.usage, ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) };
  }
  // hook_started / hook_response / thinking_tokens and anything unknown are dropped on purpose.
  if (o) out.push(JSON.stringify(scrubText(o)));
}
writeFileSync(output, out.join('\n') + '\n');
console.log(`${output}: ${out.length} events (from ${input})`);
