import { icon, codeBlock } from '../ui.js';

const AGENT = [
  ['Install & enroll', 'fleet-agent enroll --hub http://<hub-tailscale-ip>:7700 --code <one-time-code> --name <machine>'],
  ['Run as a service', 'fleet-agent service install     # launchd · systemd · Windows service\nfleet-agent service status'],
  ['Local policy (Hub cannot change it)', 'fleet-agent policy show\nfleet-agent policy edit         # workspace roots, modes, agents, max sessions\nfleet-agent pause               # local kill switch: accept nothing new'],
  ['Link a subscription login (mode A)', 'fleet-agent login claude --profile claude-personal   # wraps `claude login` with CLAUDE_CONFIG_DIR\nfleet-agent login codex  --profile codex-personal'],
  ['Diagnose', 'fleet-agent status\nfleet-agent logs --follow\nfleet-agent doctor              # CLI versions, logins, connectivity'],
];
const OPERATOR = [
  ['Nodes', 'fleet nodes\nfleet enroll-code'],
  ['Dispatch and follow a session', 'fleet run --node macbook --workspace ~/Workspace/ai-fleet --interactive "Fix the flaky test"\nfleet events <session-id> --follow'],
  ['Talk to a running session', 'fleet send <session-id> "Also update the changelog"\nfleet pause <session-id> · fleet resume <session-id> · fleet cancel <session-id>'],
  ['Reports and approvals', 'fleet report <session-id>\nfleet approvals\nfleet approve <approval-id> --comment "ok"'],
  ['Use any MCP client (e.g. Claude Code) as the orchestrator', 'claude mcp add --transport http fleet http://<hub>:7700/mcp \\\n  --header "Authorization: Bearer $(cat ~/.config/ai-fleet/owner.token)"'],
];

const block = ([title, cmd]) => `<div class="field"><label>${title}</label>${codeBlock(cmd)}</div>`;

export default {
  title: () => [{ label: 'CLI & agent' }],
  render: () => `
    <div class="page-head"><div class="grow"><h1>CLI & agent</h1><p>The Native Agent has no UI of its own: it is a headless daemon operated with <code>fleet-agent</code> on each machine. <code>fleet</code> talks to the Hub from any terminal.</p></div></div>
    <div class="grid cols-2">
      <section class="card"><div class="card-head">${icon('nodes')}<h2>fleet-agent · on each node</h2></div><div class="card-body stack">${AGENT.map(block).join('')}</div></section>
      <section class="card"><div class="card-head">${icon('terminal')}<h2>fleet · operator CLI</h2></div><div class="card-body stack">${OPERATOR.map(block).join('')}</div></section>
    </div>
    <div class="notice info mt">${icon('alert', 'sm')}<span>Prototype: these commands show the planned CLI surface (backlog V4). Today the Hub and agent run via <code>npm run hub</code> / <code>npm run agent</code>.</span></div>`,
};
