// Extension (mode B, simulated provider — no real API credits). Run with `npm run test:ext`.
import { describe, it } from 'node:test';
import { scenarios } from '../../src/sim/scenarios.ts';

describe('execution mode: hub_api (extension)', () => {
  for (const s of scenarios) {
    it(s.name, async () => {
      await s.run('hub_api');
    });
  }
});
