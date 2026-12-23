# UI checks (headless Chrome via CDP, no dependencies)

Require a local Google Chrome. Not part of `npm test`.

| Script | Mode | What it does |
|---|---|---|
| `flows.mjs` (`npm run ui:check`) | MOCK (`npm run ui` on :5173) | 26 click-through checks of the prototype; asserts store state after UI actions |
| `shots.mjs <outdir> <w>x<h>[@mobile] "<route>\|<name>[\|<query>]" …` | MOCK | Screenshots with true device emulation; reports horizontal overflow and JS errors |
| `live-check.mjs <url> <png> [text-to-wait-for]` | LIVE (Hub `/app/`) | Signs in with `FLEET_TOKEN` (env; typed into the form, never printed), waits for text, screenshots, reports badge/storage/JS errors |
| `live-orchestrate.ts [<dir>]` | LIVE (own Hub + in-process agents, fake orchestrator CLI) | O8.0: top bar Orchestrate (goal only, creates an orchestrated job); Sessions → Advanced lists only nodes offering the chosen driver, accounts by driver kind; manual session runs on the chosen node; dialog on top; no JS errors (11 checks) |
| `live-retry.ts [<dir>]` | LIVE (own Hub + in-process script-runner node) | DF-1: job page shows Retry on a failed task and Cancel on a running one; Retry starts a new attempt, Cancel ends the task; no error dialogs or JS errors (4 checks) |
