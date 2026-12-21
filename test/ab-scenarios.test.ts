import { describe, it } from 'node:test';
import { scenarios } from '../src/sim/scenarios.ts';

// Mode A. The same scenarios for mode B run as an extension test (test/ext/, `npm run test:ext`).
describe('execution mode: node_subscription', () => {
  for (const s of scenarios) {
    it(s.name, async () => {
      await s.run('node_subscription');
    });
  }
});
