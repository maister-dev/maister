# MAIster — Vision

## One-liner

**MAIster is a shared workspace where teams run AI agents across projects on
their own execution hosts.**

It turns backlog tasks into supervised delivery Flows and supports manual
scratch workspaces for direct coding-agent dialog. The challenges it answers
and its core functions are described in the [README](../README.md#the-60-second-model).

## Why

A teammate should be able to pick up a task, see what an agent did, and make
the next decision from the project board and Run history. This applies to
software delivery and to work such as handling support requests or feedback.
Teams can select configured execution hosts today. Cloud execution nodes are
a future direction.

## Current validation focus

The product spine has been dogfooded and MAIster has installations by other
users. Current validation tests whether versioned processes from core packages
run repeatably across different internal/private projects, reach review with
trustworthy evidence, and require less human attention than ad-hoc agent
operation.

This stage prioritizes process qualification, launch preflight, actionable
diagnostics, private-project safety, and outcome telemetry over adding more
agent adapters or generic workflow surface.

## Core product spine

```text
Project -> Flow package -> Task / Scratch run -> Run -> Workspace -> Headless Agents -> HITL -> Evidence Gates -> Review -> Promote
```

## Product principles

1. **Flow over prompt**
   Task-board delivery work should be launched through reusable Flows, not
   ad-hoc agent prompts. Scratch runs are the explicit manual workspace path:
   visible, auditable, outside the board unless linked to a task, and still
   backed by a run/workspace/supervisor contract.

2. **Flow packages as delivery products**
   Flows should be installed, trusted, versioned, upgraded, rolled back, and
   inspected as managed packages. A run must always know the exact Flow
   revision it used.

3. **Workspace as first-class object**
   A Flow launch or scratch launch creates an isolated workspace:
   branch/worktree/config/progress/cleanup/promotion.

4. **Web UI first**
   Review, intervention, dialogue and validation require a rich surface. Telegram is useful later for notifications and quick decisions.

5. **Human participates where Flow says**
   HITL is not global. Each Flow node defines whether human input is must/can/autonomous.

6. **Evidence over chat sludge**
   Specs, plans, diffs, tests, gate results, reviews and HITL responses must be
   stored as typed artifacts with current/stale readiness state.

7. **Start personal, not enterprise**
   Optimize for one owner and small teams first: low ops, fast iteration, single host. Enterprise governance later if needed.

## Product validation goal

Keep the implemented spine reliable on **several real projects in parallel**:

1. Register multiple projects via per-project `maister.yaml` (each with its own
   list of Flows).
2. See active workspaces across projects in a project-grouped Portfolio/left-rail
   surface with status labels, launched-by display, and a per-project scratch
   `+` action.
3. For each project, manage a **task board** — 4 task states rendered as 7
   derived columns (`Backlog · Prepare · InProduction · OnReview ·
   InDelivery · Crashed · Done`).
4. Create backlog tasks (title + prompt + Flow from project's `flows[]`).
5. Click **Launch** on a Backlog task → workspace auto-created via git
   worktree → Flow launched. Task moves to In Flight. Retry-friendly: a task
   may spawn many runs over its lifetime (1:N) — if a run fails or is
   abandoned, the task returns to Backlog with the Launch button re-enabled.
6. Start a scratch workspace outside the task board from a compact command box:
   write the prompt first, keep project/base branch/optional branch/name in the
   composer, and adjust executor profile, work mode, reasoning effort,
   optional issue/files, and run-scoped MCP/skill/rule/agent-pack profile
   through expandable controls.
7. Run coding agents headlessly inside the worktree through ACP — `claude`
   and `codex` as the ready default adapter families, plus diagnostics-gated
   `gemini` / `opencode` / `mimo` / `agy`.
8. Show run progress, logs, dialog turns, and HITL in the Web UI through
   durable SSE.
9. Let the user answer permission and structured-form HITL requests.
10. Show diff and promote a ready run branch to the selected target branch.
11. Run up to 6 flow/scratch sessions concurrently across projects
    (`MAISTER_MAX_CONCURRENT_RUNS`, global cap; platform agents have a
    separate cap of 3); runs above the cap queue as `Pending`.

Qualification succeeds when a core process records its prerequisites, exact
package and engine compatibility, expected artifacts/gates, failure taxonomy,
and recovery guidance, then completes repeated runs on more than one private
project. Product telemetry should measure time-to-first-success, review reach,
human-attention time, promotion outcome, and repeat usage without retaining
private source, prompts, diffs, secrets, or artifact bodies.

## Current product target

The immediate product target is to qualify core-package processes for daily
work on private projects. The implemented runtime substrate must remain
reliable while this validation proceeds:

- Flow package lifecycle: install, trust, enable, upgrade, rollback, disable and
  keep active runs pinned to their original package revision.
- Flow graph maturity: typed node lifecycle, node settings, rework routes,
  manual takeover, and an append-only run ledger.
- Typed artifacts and evidence graph: every important output, decision, gate,
  returned commit set and stale/current state is inspectable in the UI.
- Scoped capability materialization: each AI session gets only the declared
  skills, MCP servers, tools, settings and restrictions for that session scope.
- Manual scratch intake: a scratch run is a conversation-like active workspace
  outside the task board unless explicitly linked to a task, with the same
  supervisor, worktree, HITL, capability snapshot, diff, promote, and discard
  accountability as Flow runs. Scratch `WaitingForUser` is shown as its own
  active workspace status even though the shared run lifecycle remains
  `Running`.
- Gate readiness: command checks, skill checks, AI judgments, external checks,
  required artifacts and human reviews all feed one readiness summary.
- External operations: API tokens and a thin MCP facade let CI/scripts/agents
  create tasks, launch runs, report gate evidence and read readiness without
  bypassing audit.
- Branch-targeted promotion: the operator selects base and target branches; no
  deploy or release management is implied.

## Phase 2: mature the harness

Phase 2 should not be "more integrations" first. The original gate — run a
controlled Flow end to end — cleared with the M20 dogfood (2026-07-15); the
harness work below is now partly built. Four of the six layers have shipped
foundations (tagged per R6); "Eyes" and narrow "Hands" remain the open ones.

The harness has six layers:

1. **Eyes**
   Agents need runtime and visual feedback, especially for Web UI work. Add
   preview URLs, port mapping, browser automation, screenshots, DOM inspection,
   user-flow traces and visible app/test service state as run evidence.

2. **Knowledge** *(Implemented — Project Brain, ADR-122/127/128: owned tier,
   indexed Consultant tier, recall/retain MCP tools, proposals bridge; see
   `system-analytics/project-brain.md`. Company Brain, ADR-202: company- and
   project-owned records with evidence, proposal review and separate
   confirmation; see `system-analytics/company-brain.md`)*
   Project context must be curated, short and fresh. Promote local references,
   dependency notes, project rules, Flow docs and accepted lessons as managed
   artifacts with review and staleness signals.

3. **Hands**
   Tools should be narrow and task-shaped. Build on scoped capability
   materialization with tool-count budgets, sandbox profiles and explicit
   permission policies for tools that touch files, terminals, network or
   secrets.

4. **Automation** *(Implemented — guardrail/hook engine ADR-108/130, run
   schedules M28, project automations ADR-139, domain-event bus ADR-086)*
   Formatting, linting, status pings, review checks, slash commands, skills and
   recurring routines should be visible project automation. They should not be
   hidden local magic.

5. **Observability** *(Partially implemented — Observatory M23 + ADR-134,
   assistant pulse ADR-152; the human-facing run-summary/attention digest and
   notification routing remain open)*
   The user should know what finished, what is blocked, what changed and what
   needs review without watching logs. Add run summaries, health signals,
   recovery events and notification routing.

6. **Economics** *(Implemented for tokens/time — budget axis ADR-101/117/125:
   warn → escalate → terminate with `BUDGET_EXCEEDED`, cost rollups, breach
   HITL; USD pricing and `maxCostUsd` enforcement deliberately deferred)*
   Tokens, context, browser/process memory and noisy commands are product
   constraints. Track cost per run, node, executor, gate and tool surface.

Phase 2 should expand Flow templates, previews, knowledge, automation,
notifications, economics and intake only after the current package/graph/gate
foundation exists. The background-agent substrate shipped (M34: catalog, five
triggers, read-only enforcement, quarantine, triage) without the originally
gating noise controls — draft/publish, dedup, severity, cooldowns and human
feedback remain roadmap for agent OUTPUT surfaces; external board sync still
waits for them.

## Later / outside current validation

- Telegram approvals;
- managed preview hosting and strong container/VM sandboxing;
- enterprise SSO, organization administration and compliance reporting;
- Temporal-class durable orchestration;
- judge calibration lab (calibration/longitudinal read models beyond the
  shipped ADR-145/147 judge panels);
- full Kanban (Done as drag-target / WIP limits / swim-lanes);
- cross-project task moves;
- GitHub issue / Linear / YouGile sync;
- public package marketplace and remote reputation.

## Typed Plan review (Implemented — ADR-137)

Planning is reviewed from immutable, strict `plan-document` and `plan-review`
artifacts rather than prose interpretation. Assumptions are accepted with their
server-derived defaults; blockers become bounded Flow-native decision requests
and the final answer reworks the plan before a fresh approval. The Inbox remains
a projection over HITL and assignments, while package-pinned historical runs
retain their previous behavior. See [ADR-137](decisions.md#adr-137-typed-plan-review-artifacts-and-flow-native-decision-requests).
