import { describe, it } from 'node:test';
import { scenarios } from '../src/sim/scenarios.ts';
import { EXECUTION_MODES } from '../src/shared/types.ts';

// Same scenarios, same agent, same MCP protocol and lifecycle: only the execution mode differs.
for (const mode of EXECUTION_MODES) {
  describe(`execution mode: ${mode}`, () => {
    for (const s of scenarios) {
      it(s.name, async () => {
        await s.run(mode);
      });
    }
  });
}
