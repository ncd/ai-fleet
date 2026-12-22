# AI Fleet – Personal AI Infrastructure (Design)

Status: **v0.2 — design + A/B vertical-slice prototype (`src/`, `test/`).** Date: 2026-12-21.

AI Fleet is a control plane for *your own* machines (desktop, laptop, cloud VM,
servers), the AI provider accounts that live on them, and the AI agents they
run. You submit a task from a PWA. A worker machine runs it through an executor
(Orca, a direct CLI, or later an API). You follow its progress, approve risky
steps and read the results from any device.

## Start here (current plan)

- [development-plan.md](development-plan.md) — roadmap to a complete product, status, critical path, decision gates
- [implement-backlog.md](implement-backlog.md) — task-level backlog with acceptance criteria and states
- [decision-log.md](decision-log.md) — frozen decisions, autonomous assumptions, owner gates

## Documents

| # | Doc | What it answers |
|---|-----|-----------------|
| 1 | [architecture.md](architecture.md) | Components, deployment, data flows, key decisions |
| 2 | [domain-model.md](domain-model.md) | Entities, relationships, state machines |
| 3 | [security.md](security.md) | Trust zones, credential isolation, worker security, multi-tenancy |
| 4 | [api-contracts.md](api-contracts.md) | REST API, worker WebSocket protocol, executor port |
| 5 | [orca-adapter.md](orca-adapter.md) | How Orca plugs in without lock-in |
| 6 | [risks.md](risks.md) | Architectural risks and mitigations |
| 7 | [backlog.md](backlog.md) | Original M0–M8 milestones (superseded as a plan by development-plan.md) |
| 8 | [architecture-review.md](architecture-review.md) | v0.2 review: Hub & distributed agents; kept/changed decisions; gaps |
| 9 | [ab-evaluation.md](ab-evaluation.md) | A/B prototype results and the default-mode recommendation |
| 10 | [provider-terms.md](provider-terms.md) | Provider terms we rely on (policy), and how they're enforced |
| 11 | [technical-limitations.md](technical-limitations.md) | Provider and prototype technical limits |
| 12 | [sprint-mvp-validation.md](sprint-mvp-validation.md) | Approved MVP validation sprint (V0–V6) |
| 13 | [ui-prototype.md](ui-prototype.md) | Clickable PWA prototype (mock data): structure, design system, approach |
| 14 | [orchestration-and-human-input.md](orchestration-and-human-input.md) | Orchestrator-led dispatch, participants, orchestrator failure/handoff, approvals vs replies vs questions |
| 15 | [proposal-orchestrator.md](proposal-orchestrator.md) | O0–O7 and G1 (as built) |
| 16 | [plan-o8-git-workspaces.md](plan-o8-git-workspaces.md) · [plan-o8a.md](plan-o8a.md) | O8 Git workspaces (D1–D25) and O8a as built |
| 17 | [plan-o9-stats.md](plan-o9-stats.md) | O9 Stats proposal |

## Five decisions that shape everything

1. **Workers dial out; the control plane never dials in.** Each worker runs a
   small daemon (`fleetd`) that keeps one outbound WSS connection open. No
   inbound ports, no VPN required, and laptops behind NAT work.
2. **Subscription credentials never leave the machine they were created on.**
   AI Fleet stores *metadata* about the accounts (label, provider, which worker,
   health). The login tokens stay in the CLI's or Orca's own store on that
   machine. This one rule takes care of most of the ToS risk and most of the
   credential-theft risk.
3. **The worker has the final say.** A local policy file on each machine
   (allowed repos and paths, executors, concurrency, whether a local approval is
   needed) is enforced by `fleetd`, and the control plane cannot override it. A
   compromised server must not mean every machine is compromised.
4. **Orca sits behind an `Executor` port.** AI Fleet owns the canonical task and
   run state and stores Orca IDs only as external references. A direct-CLI
   executor ships too, so Orca can always be swapped out.
5. **Multi-tenant schema from day one, single-tenant product at first.** Every
   row carries `tenant_id` and Postgres RLS is on from the first migration. The
   MVP only ever has one tenant (you).

## MVP definition (the first thing worth using)

> From my phone, I can see which of my machines are online and which agent CLIs
> and accounts each one has. I can send a prompt to a repo on a chosen machine,
> watch it run through Orca, get a push notification when it finishes or needs
> approval, and read the result.

Milestones M0–M4 in [backlog.md](backlog.md) deliver this. Multi-worker fan-out,
multiple users, central API-key vault and hardening come after.
