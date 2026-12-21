# 10. Provider Terms (policy constraints)

> **Status: unverified summary, not legal advice.** It is based on my understanding of the
> providers' published terms and documentation up to 2026. Terms change. Before inviting
> anyone other than the account owner, read the current documents linked below and record the
> date reviewed. Technical limits (rate-limit headers, windows, CLI behaviour) are covered
> separately in [technical-limitations.md](technical-limitations.md).

## 10.1 Rules AI Fleet relies on

| # | Rule we assume | Applies to | How AI Fleet enforces it | Verify in |
|---|----------------|-----------|--------------------------|-----------|
| P1 | A consumer subscription is for **one individual**; sharing or reselling the account or its credentials is not allowed | Claude Free/Pro/Max, ChatGPT Plus/Pro, consumer Gemini | `node_subscription` accounts are `scope=personal`; only `owner_user_id` can create sessions on them (`account_scope_violation`) | Anthropic Consumer Terms; OpenAI Terms of Use; Google Terms of Service |
| P2 | Subscription logins must not power **third-party products or services** offered to others. Developers building on Anthropic's Agent SDK are told to use API-key auth, not a claude.ai login, unless Anthropic approved it | Claude Code / Agent SDK with a subscription; similar posture assumed for other vendors | Mode A is limited to the owner's own machines and own sessions. A hosted, multi-user AI Fleet must use Mode B | Claude Agent SDK documentation (authentication section); Anthropic Commercial Terms |
| P3 | **Never extract or copy** OAuth tokens from a CLI's credential store, or move them between machines | All subscription CLIs | The Hub has no field for them (DB `CHECK`, API refuses `secret`). Agents reference logins by `localRef` only. Each machine logs in itself | Same as P1 |
| P4 | **Do not rotate across accounts to evade usage limits** | All providers, especially subscriptions | Sessions never change account. Quota exhaustion pauses the session; tests assert that a healthy second personal account gets 0 calls | Usage-policy / acceptable-use sections |
| P5 | Usage limits on subscriptions are provider-defined, can change, and include rolling and weekly windows | Claude Pro/Max (session window + weekly limits), ChatGPT plans for Codex | Windows are configuration (`QuotaPolicy.windows`, `fallbackCooldownMs`). Actual provider reset signals take precedence. Nothing is hardcoded to "5 hours" | Provider help-center pages on usage limits |
| P6 | API keys belong to an organisation and may serve automation and multiple users within it, subject to the commercial terms and usage policies | Anthropic API, OpenAI API, Gemini API | Mode B: `scope=tenant`, key encrypted at the Hub, per-session tokens, budgets, audit | Anthropic Commercial Terms; OpenAI Services Agreement; Gemini API Additional Terms |
| P7 | Automated, high-concurrency use of a subscription is a grey area at best | Subscriptions | Concurrency is capped at ≤ 3 per subscription account (`SUBSCRIPTION_MAX_CONCURRENCY`) and defaults to 2 | Same as P1/P5 |

## 10.2 What this means for the product

| Deployment | Mode A allowed? | Mode B allowed? |
|---|---|---|
| One person, their own machines | Yes (P1–P5 respected) | Yes |
| Household or team sharing one Hub, each person using **their own** subscription on **their own** nodes | Yes, if accounts stay personal (already enforced) | Yes |
| Team sharing **one** subscription | **No** (P1) | Use an API key instead |
| AI Fleet offered as a hosted service to others | **No**, unless a provider explicitly permits it (P2) | Yes (customers bring API keys) |

## 10.3 Documents to review (record the date reviewed)

| Provider | Documents | Reviewed |
|---|---|---|
| Anthropic | Consumer Terms (anthropic.com/legal/consumer-terms) · Commercial Terms (anthropic.com/legal/commercial-terms) · Usage Policy · Claude Agent SDK docs, authentication section (code.claude.com/docs/en/agent-sdk) · Claude Code plan/usage-limit help articles | ☐ |
| OpenAI | Terms of Use (openai.com/policies/terms-of-use) · Services Agreement (openai.com/policies/services-agreement) · Usage Policies · Codex plan/usage help articles | ☐ |
| Google | Google Terms of Service · Gemini API Additional Terms (ai.google.dev/gemini-api/terms) · Gemini CLI / Code Assist terms | ☐ |
