// Shared UI helpers: escaping, icons, formatting, status pills, meters and small SVG charts.

export const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const P = {
  home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
  sessions: 'M4 6h16M4 12h16M4 18h10',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  approvals: 'M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6zM8.5 12l2.5 2.5 4.5-5',
  nodes: 'M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01',
  projects: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  accounts: 'M15 7a4 4 0 1 1-3.9 4.9L3 20v-3h2v-2h2l1.6-1.6A4 4 0 0 1 15 7zM16 10h.01',
  terminal: 'M4 5h16v14H4zM8 10l3 2-3 2M13 15h3',
  plus: 'M12 5v14M5 12h14',
  pause: 'M9 5v14M15 5v14',
  play: 'M7 4v16l13-8z',
  stop: 'M6 6h12v12H6z',
  x: 'M6 6l12 12M18 6 6 18',
  check: 'M5 12.5 10 17l9-10',
  send: 'M4 12 20 4l-6 16-3-7z',
  search: 'M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14zM20 20l-4-4',
  sun: 'M12 8a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z',
  monitor: 'M3 4h18v12H3zM8 20h8M12 16v4',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  alert: 'M12 3 2 20h20zM12 10v4M12 17h.01',
  clock: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM12 7v5l3 2',
  cpu: 'M7 7h10v10H7zM10 10h4v4h-4zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4',
  wifiOff: 'M2 8.8a15 15 0 0 1 4.2-2.6M10.7 5.1A15 15 0 0 1 22 8.8M5 12.9a10 10 0 0 1 5.2-2.7M16.8 11.1A10 10 0 0 1 19 12.9M8.5 16.4a5 5 0 0 1 7 0M12 20h.01M3 3l18 18',
  branch: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9',
  message: 'M4 5h16v11H8l-4 4z',
  chevronR: 'M9 6l6 6-6 6',
  chevronL: 'M15 6l-6 6 6 6',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  key: 'M15 7a4 4 0 1 1-3.9 4.9L3 20v-3h2v-2h2l1.6-1.6A4 4 0 0 1 15 7z',
  lock: 'M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4',
  report: 'M6 3h9l4 4v14H6zM14 3v5h5M9 13h7M9 17h5',
  refresh: 'M20 11a8 8 0 0 0-14.6-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5L20 16M20 20v-4h-4',
  bolt: 'M13 2 4 14h7l-1 8 9-12h-7z',
  shield: 'M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z',
  sliders: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4',
  logo: 'M12 3 3 8l9 5 9-5zM3 13l9 5 9-5M3 17.5l9 5 9-5',
  gauge: 'M12 14l4-4M4 18a9 9 0 1 1 16 0',
  folderGit: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 11v4',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
};

export const icon = (name, cls = '') =>
  `<svg class="icon ${cls}" viewBox="0 0 24 24" aria-hidden="true"><path d="${P[name] ?? P.more}"/></svg>`;

// ───────── formatting ─────────
export function rel(ts, now = Date.now()) {
  const s = Math.round((now - ts) / 1000);
  if (s < 0) return `in ${dur(-s * 1000)}`;
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
export function dur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60 ? `${s % 60}s` : ''}`.trim();
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
export const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
export const pct = (x) => `${Math.round(x * 100)}%`;
export function tok(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}
export const usd = (n) => (n < 10 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString()}`);

// ───────── status ─────────
export function statePill(s) {
  const map = {
    running: ['run', 'activity', 'Running'],
    assigned: ['run', 'clock', 'Starting'],
    resuming: ['run', 'refresh', 'Resuming'],
    pausing: ['neutral', 'pause', 'Pausing…'],
    cancelling: ['neutral', 'x', 'Cancelling…'],
    awaiting_input: ['accent', 'message', 'Waiting for you'],
    awaiting_approval: ['warn', 'shield', 'Needs approval'],
    awaiting_answer: ['accent', 'message', 'Question for you'],
    queued: ['neutral', 'clock', 'Queued'],
    disconnected: ['serious', 'wifiOff', 'Disconnected'],
    completed: ['good', 'check', 'Done'],
    failed: ['crit', 'alert', 'Failed'],
    cancelled: ['outline', 'x', 'Cancelled'],
    lost: ['crit', 'wifiOff', 'Lost'],
  };
  if (s.state === 'paused') {
    return s.pauseReason === 'quota'
      ? `<span class="pill warn">${icon('gauge')}Paused · quota</span>`
      : `<span class="pill neutral">${icon('pause')}Paused</span>`;
  }
  const [cls, ic, label] = map[s.state] ?? ['neutral', 'more', s.state];
  return `<span class="pill ${cls}">${icon(ic)}${label}</span>`;
}

export const isLive = (s) => ['running', 'assigned', 'resuming', 'pausing', 'awaiting_approval', 'awaiting_answer', 'cancelling'].includes(s.state);
export const isOpen = (s) => !['completed', 'failed', 'cancelled', 'lost'].includes(s.state);

export function modeBadge(mode, long = false) {
  return mode === 'node_subscription'
    ? `<span class="mode" title="Mode A: node-owned subscription — the credential never leaves the node"><b>A</b>${long ? 'Node subscription' : 'subscription'}</span>`
    : `<span class="mode" title="Mode B: hub-owned API key — nodes get session tokens only"><b>B</b>${long ? 'Hub API key' : 'API'}</span>`;
}

/** Threshold level for a utilization 0..1 (status colors always paired with a text label). */
export function level(u, status) {
  if (status === 'rejected' || u >= 1) return { cls: 'crit', label: 'exhausted' };
  if (u >= 0.9) return { cls: 'crit', label: 'very high' };
  if (u >= 0.75) return { cls: 'warn', label: 'high' };
  return { cls: '', label: '' };
}

export function meter(label, u, { status, suffix = '', markAt } = {}) {
  const l = level(u, status);
  const w = Math.max(0, Math.min(1, u)) * 100;
  const mark = markAt ? `<span class="mark" style="left:${markAt * 100}%" title="pause threshold ${pct(markAt)}"></span>` : '';
  return `<div class="meter"><span class="m-label">${esc(label)}</span>
    <div class="bar ${l.cls}"><i style="width:${w}%"></i>${mark}</div>
    <span class="m-value">${pct(u)}${l.label ? ` · <span class="lvl ${l.cls}">${l.label}</span>` : ''}${suffix}</span></div>`;
}

export function progressBar(p, cls = '') {
  return `<div class="bar thin ${cls}" role="progressbar" aria-valuenow="${Math.round(p * 100)}" aria-valuemin="0" aria-valuemax="100"><i style="width:${Math.max(2, p * 100)}%"></i></div>`;
}

export function codeBlock(text) {
  return `<div class="code-block">${esc(text)}<button class="btn sm ghost icon-only copy" data-action="copy" data-text="${esc(text)}" aria-label="Copy">${icon('copy', 'sm')}</button></div>`;
}

// ───────── charts (SVG, hover tooltips via data-tip, table view) ─────────

/** Stacked bars: days × series. Thin bars, 2px surface gaps, rounded data end at top. */
export function stackedBars(days, series, { height = 180, unit = 'h' } = {}) {
  const W = 640, H = height, padL = 34, padB = 22, padT = 8;
  const totals = days.map((d) => series.reduce((a, s) => a + (d.values[s.key] ?? 0), 0));
  const max = Math.max(1, ...totals);
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const bw = Math.max(3, ((W - padL) / days.length) * 0.62);
  const x = (i) => padL + ((W - padL) / days.length) * (i + 0.5);
  const y = (v) => H - padB - (v / top) * (H - padB - padT);
  let g = '';
  for (let v = 0; v <= top; v += step) {
    g += `<line class="grid-line" x1="${padL}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${v}${unit}</text>`;
  }
  let bars = '';
  days.forEach((d, i) => {
    let acc = 0;
    const segs = series.filter((s) => (d.values[s.key] ?? 0) > 0);
    segs.forEach((s, j) => {
      const v = d.values[s.key];
      const y0 = y(acc), y1 = y(acc + v);
      const h = Math.max(0, y0 - y1 - (j < segs.length - 1 ? 2 : 0));
      const isTop = j === segs.length - 1;
      const r = isTop ? Math.min(3, bw / 2, h) : 0;
      const tip = `${d.label}\n${series.map((ss) => `${ss.label}: ${(d.values[ss.key] ?? 0).toFixed(1)}${unit}`).join('\n')}`;
      bars += `<path data-tip="${esc(tip)}" fill="var(${s.color})" d="${roundTopRect(x(i) - bw / 2, y1 + (j < segs.length - 1 ? 0 : 0), bw, h, r)}"/>`;
      acc += v;
    });
  });
  const ticks = days.map((d, i) => (i % Math.ceil(days.length / 6) === 0 ? `<text x="${x(i)}" y="${H - 6}" text-anchor="middle">${esc(d.short)}</text>` : '')).join('');
  const table = `<details class="table-view"><summary>View as table</summary><table><tr><th>Day</th>${series.map((s) => `<th>${esc(s.label)}</th>`).join('')}</tr>${days
    .map((d) => `<tr><td>${esc(d.label)}</td>${series.map((s) => `<td>${(d.values[s.key] ?? 0).toFixed(1)}</td>`).join('')}</tr>`)
    .join('')}</table></details>`;
  return `<div class="legend">${series.map((s) => `<span><i style="background:var(${s.color})"></i>${esc(s.label)}</span>`).join('')}</div>
    <svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Stacked bar chart">${g}<line class="axis-line" x1="${padL}" x2="${W}" y1="${y(0)}" y2="${y(0)}"/>${bars}${ticks}</svg>${table}`;
}

function roundTopRect(x, y, w, h, r) {
  if (h <= 0) return '';
  if (r <= 0) return `M${x},${y}h${w}v${h}h${-w}z`;
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}z`;
}
function niceStep(max) {
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
}

/** Sparkline (single series → no legend). */
export function sparkline(values, { color = '--running', max = 1, label = '' } = {}) {
  const W = 200, H = 34;
  const n = values.length;
  if (n < 2) return '';
  const pts = values.map((v, i) => [(i / (n - 1)) * W, H - 3 - (Math.min(v, max) / max) * (H - 6)]);
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
  const last = pts[n - 1];
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(label)} trend">
    <path d="${d}" fill="none" stroke="var(${color})" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>
    <circle cx="${last[0]}" cy="${last[1]}" r="3" fill="var(${color})" data-tip="${esc(label)}: ${Math.round(values[n - 1] * 100)}%"/></svg>`;
}

/** Weekday × hour heatmap, sequential blue ramp. */
export function heatmap(matrix) {
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const max = Math.max(1, ...matrix.flat());
  const steps = ['--q0', '--q1', '--q2', '--q3', '--q4', '--q5', '--q6'];
  let html = '<div class="heat"><span></span>';
  for (let h = 0; h < 24; h++) html += `<span class="hl" style="text-align:center">${h % 6 === 0 ? h : ''}</span>`;
  matrix.forEach((row, d) => {
    html += `<span class="hl">${days[d]}</span>`;
    row.forEach((v, h) => {
      const k = Math.min(steps.length - 1, Math.round((v / max) * (steps.length - 1)));
      html += `<span class="cell" style="background:var(${steps[k]})" data-tip="${days[d]} ${String(h).padStart(2, '0')}:00\n${v} busy minutes"></span>`;
    });
  });
  html += '</div>';
  html += `<div class="heat-scale">less ${steps.slice(1).map((s) => `<i style="background:var(${s})"></i>`).join('')} more</div>`;
  return html;
}

/** Share bars (one bar per category, categorical slots in fixed order). */
export function shareBars(rows) {
  const total = rows.reduce((a, r) => a + r.value, 0) || 1;
  const max = Math.max(...rows.map((r) => r.value), 1);
  return rows
    .map((r) => `<div class="share-row"><span>${esc(r.label)}</span>
      <div class="bar" data-tip="${esc(r.label)}: ${tok(r.value)} tokens (${Math.round((r.value / total) * 100)}%)"><i style="width:${(r.value / max) * 100}%;background:var(${r.color})"></i></div>
      <span class="num muted" style="text-align:right">${Math.round((r.value / total) * 100)}% · ${tok(r.value)}</span></div>`)
    .join('');
}
