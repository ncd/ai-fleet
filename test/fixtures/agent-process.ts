// Runs a Native Agent in its own OS process (for real SIGKILL restart tests).
// Usage: node test/fixtures/agent-process.ts <options.json>   (serializable AgentOptions without drivers)
import { readFileSync } from 'node:fs';
import { NodeAgent, type AgentOptions } from '../../src/agent/agent.ts';
import { ScriptedDriver } from '../../src/agent/drivers/scripted.ts';

const opts = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as Omit<AgentOptions, 'drivers'>;
const agent = new NodeAgent({ ...opts, drivers: { scripted: new ScriptedDriver({ retryMs: 50 }) } });
await agent.start();
process.stdout.write('ready\n');
setInterval(() => {}, 1 << 30); // stay alive until killed
