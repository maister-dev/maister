---
title: "Configure ACP runners and models"
description: "Create host runner profiles, preserve provider authentication, verify readiness, and bind Flow session slots."
---

An ACP runner is a host-scoped launch profile for a coding-agent adapter, model,
provider route, environment references, and permission policy. Projects and
Flows pick from these profiles and cannot spawn arbitrary commands.

## Context window and compaction

Once an agent reports context occupancy, the context bar shows its token counts.
On a Claude runner with an Anthropic-compatible endpoint, the **Window
unverified** advisory warns that the adapter may fall back to an assumed window
size. Set `CLAUDE_CODE_MAX_CONTEXT_TOKENS` in the runner environment to the
model's real capacity. You can still start the Run while this advisory shows.

Claude Code also reads `DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT`,
`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, and `CLAUDE_CODE_AUTO_COMPACT_WINDOW`. Codex
reads `model_context_window` and `model_auto_compact_token_limit` from its
`config.toml`. In a standard Codex setup, each session home links to the
execution host's global Codex configuration, so edits there affect other
sessions on that host. Both sets belong to the agent CLIs themselves.

## Prerequisites

- Global `admin` access.
- The target coding-agent CLI installed on the execution host.
- Provider authentication set up for that CLI, or provider secrets present in
  the supervisor process environment.

![ACP runner catalog and readiness settings](/assets/screens/en/runner-settings.png)

## Supported adapter families

MAIster keeps Claude, Codex, Gemini, OpenCode, MiMo, and Antigravity CLI (`agy`) in one runner catalog.
Supported routes cover Anthropic, OpenAI, Google, agent-native endpoints, and
compatible gateways such as OpenRouter. Diagnostics track each profile's
readiness on its own.

| Adapter | Binary / install | Auth options | Read-only / Librarian | MCP transports |
| --- | --- | --- | --- | --- |
| `claude` | Bundled `claude-agent-acp` | Claude login (`.credentials.json`) or Anthropic / compatible API key via `env:NAME` | Yes (qualifies for Personal & Space Librarian) | Streamable HTTP, stdio, SSE |
| `codex` | Bundled `codex-acp` | `codex-acp login` or OpenAI / compatible API key via `env:NAME` | Flows & Scratch only (not eligible for Librarian) | Streamable HTTP, stdio (no legacy `sse`) |
| `gemini` | `gemini --acp` on host `PATH` | Gemini CLI login or Google Gemini / Vertex / gateway env credentials | Gated by read-only probe | Streamable HTTP, stdio |
| `opencode` | `opencode acp` on host `PATH` | Agent-native config / provider env vars on host | Gated by read-only probe | Streamable HTTP, stdio |
| `mimo` | `mimo acp` on host `PATH` | Agent-native config / provider env vars on host | Gated by read-only probe | Streamable HTTP, stdio |
| `agy` | `agy acp` on host `PATH` | Native `agy acp --login` Google login on host | Gated by read-only probe | Streamable HTTP, stdio, SSE |

| Runner field | Meaning |
| --- | --- |
| ID and label | Stable identity for project defaults and Flow bindings. |
| Adapter | Coding-agent CLI that the supervisor launches through ACP. |
| Model | Model name requested from the adapter or provider. |
| Provider | Native or compatible provider route, with base URL and wire settings where needed. |
| Environment | Values or `env:NAME` references passed to the adapter process. Use references for secrets. |
| Permission policy | Standard interactive prompts or the adapter's supported unattended mode. |
| Enabled | Controls whether new launches can pick the profile. |
| Default | Installation-wide fallback if a project or Flow slot binds no other compatible runner. |

## Create a runner

1. Open **Settings → ACP runners**.
2. Add a runner and choose its adapter family.
3. Set the model and provider route.
4. Put secret values in the supervisor host environment, then enter `env:NAME`
   in the runner field that resolves that variable at launch.
5. Leave the runner disabled until diagnostics report back.
6. Enable it once the row shows **Ready**.
7. Mark a runner as the platform default only if it works as a safe fallback for
   routine work.

Native CLI authentication keeps working. A runner can reuse your existing Codex,
Claude Code, Gemini CLI, or Antigravity CLI (`agy`) login without copying a provider key into MAIster.
The supervisor preserves each adapter's native home directory and login files
according to its launch contract.

## Review execution isolation restrictions

Instance administrators manage the **Platform execution isolation ceiling** in
**Settings** and the **Runner execution isolation policy** on the runner form.
Project administrators and owners can set **Project execution isolation
restrictions** in their project's **Settings** tab.

Choose **Inherit** to clear a policy, or **Set restrictions** to choose network
and workspace access. **Advanced grants and limits** opens the policy JSON.
An omitted field inherits its value. An empty grant list denies every grant in
that list. If a revision conflict appears, reload the saved policy and apply
your edits again. Required isolation is disabled by default. If the form
refuses a required setting, omit the `required` field. Installed protection
requires separate qualification.

## Understand readiness

Readiness combines saved configuration with live host diagnostics. A row shows
as unavailable if the binary is missing, an executable override points to a bad
path, the provider kind lacks support, a referenced environment variable is
absent, or the ACP initialization probe fails.

Normal **Ready** status and read-only eligibility are distinct checks.
Standalone agents with `workspace: none` or `repo_read` need an adapter that
supports read-only sessions and, where required, fresh read-only probe evidence.
A runner can pass normal **Ready** checks for a delivery Flow while still
refusing a read-only platform agent.

In multi-host deployments, each supervisor checks binaries and resolves
`env:NAME` secrets and CLI logins locally. Different supervisor hosts can
therefore run with different model API keys or agent subscriptions—just verify
that any runner selected for a project is **Ready** on the host chosen at
launch. See [Execution hosts](/operations/execution-hosts).

## Configure the personal librarian

Open **Settings → ACP runners**, expand the **Librarian** card, choose its
runner, enable it, and click **Save**. MAIster leaves the librarian disabled by
default with its own runner selection; changing the platform default leaves it
untouched. Open the top-nav **Librarian** panel and send a read-only question to
confirm the setup.

Only an enabled, Ready Claude runner with read-only capability qualifies for
this role. MAIster refuses permission-skipping mode and refuses runner overrides
for `HOME`, `CLAUDE_CONFIG_DIR`, or `CODEX_HOME`. MAIster also refuses Codex for
the librarian because denial of its built-in tools remains unverified and read
operations can bypass ACP permission checks. Codex stays eligible for normal
Flows and scratch Runs. Other adapter families do not qualify for the librarian.

The supervisor must be able to run the MAIster MCP facade, and the facade's API
URL must reach the Web service. A missing facade fails setup. The librarian uses
its restricted MAIster toolset and never inherits arbitrary project MCP servers.

Disabling the librarian stops new responses from entering the pool. Your
personal history stays readable, and operations already admitted finish
reconciling. See the [personal librarian guide](/guides/personal-librarian) for
task creation, confirmation cards, privacy, and memory controls.

### Librarian limits

Set these variables in the Web service environment. Each value must be a
positive integer; invalid values trigger a configuration error. The librarian
response pool runs apart from Flow, scratch, and platform-agent capacity.

| Variable | Default | Controls |
| --- | --- | --- |
| `MAISTER_MAX_CONCURRENT_LIBRARIAN_TURNS` | `3` | Concurrent librarian turns across users. |
| `MAISTER_LIBRARIAN_TURN_MAX_MINUTES` | `10` | Maximum duration of one turn. |
| `MAISTER_LIBRARIAN_CONTEXT_MAX_CHARS` | `60000` | Context character budget. |
| `MAISTER_LIBRARIAN_DAILY_TURNS_PER_USER` | `200` | Daily turn limit per user. |
| `MAISTER_LIBRARIAN_OPERATION_RECONCILE_SECONDS` | `120` | Age threshold for reconciling interrupted operations. |
| `MAISTER_LIBRARIAN_HISTORY_RETENTION_DAYS` | `365` | Message retention. |
| `MAISTER_LIBRARIAN_SNAPSHOT_RETENTION_DAYS` | `30` | Retention of per-turn context snapshots. |
| `MAISTER_LIBRARIAN_CONFIRMATION_TTL_MINUTES` | `60` | Confirmation-card lifetime. |

## ACP as a two-way control channel

Through ACP, the supervisor exchanges prompts and session events in both
directions. That channel lets MAIster:

- show a coding agent's permission request to a teammate without forcing an
  unattended YOLO session;
- return your chosen permission response to the live session;
- interrupt or stop active work;
- send a corrective prompt or resume a supported session;
- stream the agent's progress into the Run workbench.

You get the interactive controls of desktop and terminal coding-agent apps, tied
to a shared task and audit trail.

## Bind runners to Flow work

A Flow can declare named sessions and runner slots. Your project resolves each
slot on package connection or first launch, and MAIster snapshots the chosen
runner on the Run so later catalog edits never rewrite past records.

Nodes can share one session or run in separate sessions. Your team can pair
different coding agents and price-performance tiers with planning,
implementation, verification, and judging. For example, a single Flow can bind a
Claude profile to the `plan` and `review` sessions, a Codex or Gemini profile to
the `implement` session, and a fast low-cost profile to triage or summarization.
Set that policy once so contributors do not switch models by hand on each task.

Pick a stronger model for complex work or evaluation, and a faster or cheaper
profile for routine steps. Check costs in
[Observatory](/operations/costs-and-budgets) and compare output quality in an
[Evaluation Study](/evaluation/run-comparison).

The launch dialog exposes every runner slot, including consensus participants
and the synthesizer. Bind each unresolved slot; MAIster saves each choice right
away and shows it again on future launches. Changing project bindings requires
the project administration rights listed in the dialog.

The read-only **Steering** indicator displays observed adapter support and does
not block launch. The active session's own capability decides whether a
[message while running](/guides/message-a-running-agent) steers the current turn
or enters the queue.

## Failure signals

- `EXECUTOR_UNAVAILABLE`: no enabled, Ready runner meets the required adapter
  capability or read-only probe evidence.
- Configuration ambiguity: multiple profiles match the slot, so you must bind
  one in project settings.
- Soft intent warning: MAIster picked a compatible fallback whose model or
  provider differs from the Flow's requested intent. MAIster saves this warning
  on the Run without exposing secrets.

Fix the cause named in diagnostics: the binary, authentication, environment
reference, provider route, or slot binding. Leave unrelated Flow requirements
intact.
