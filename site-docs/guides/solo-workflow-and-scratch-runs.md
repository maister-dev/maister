---
title: "Solo workflow and Scratch Runs"
description: "Start in familiar agent chat using Scratch Runs or your Personal Librarian, then move repeating tasks into versioned Flows when you are ready."
---

You do not need a team or a custom workflow package to use MAIster. A solo engineer can install MAIster on one machine, connect private repositories, and work in a familiar conversational mode inside isolated Git worktrees. When a pattern repeats, you turn it into a versioned Flow with automated checks.

## Prerequisites

- MAIster running locally or on your server (see [Quickstart](/quickstart)).
- At least one **Ready** ACP runner enabled under **Settings → ACP runners** (for example Claude Code, Codex, Gemini CLI, OpenCode, MiMo, or Antigravity CLI `agy`).
- At least one registered project repository where your account has **member** or higher role (viewers cannot launch Scratch Runs).
- For a project-less **local-package Studio assistant** session: an active account (no pending password change), ownership by the launching user, and the package's active edit lock.

## Start a Scratch Run (familiar chat mode)

A **Scratch Run** opens a conversational coding-agent session outside the task board, while still giving you an isolated Git branch, live steering, diff inspection, and branch/PR delivery.

![Scratch workspace launcher with prompt input, model selector, work mode, repository selector, and capabilities](/assets/screens/en/scratch-run.png)

1. Press `Cmd/Ctrl+K` from anywhere in MAIster (or open `/scratch-runs/new` or click **Launch scratch run** on a project header).
2. Choose the **project**, **machine** (project default, automatic eligible host, or a pinned execution host), and **base branch** (plus optional workspace/branch name). When selecting a remote execution host, branches and runners load from that host's approved repository and runner readiness.
3. Select the **runner and model** (for example Claude, Codex, Gemini, OpenCode, MiMo, or `agy`), **reasoning effort**, and **work mode**:
   - **Auto** — lets the agent execute within the runner's permission policy.
   - **Plan first** — asks the agent to propose a plan before editing files.
   - **Manual approval** — pauses for permission prompts on sensitive actions.
4. Check the **Capabilities** pill to review which skills and MCP servers enter this session.
5. Attach files (up to 10 files, 25 MiB each, 100 MiB total), paste screenshots, add workspace-relative file paths (`file_path`), issue links, or notes, describe what you want, and start the session. You may start with an empty prompt when no files are uploaded (the dialog opens waiting for your first message), whereas **attaching uploaded files at launch requires a non-empty initial prompt**. While a remote execution host prepares the workspace and publishes attachments, the Run view shows the current preparation stage (or a blocked banner if setup fails) instead of a misleading busy state; closing the launcher or losing the connection after acceptance preserves the Run (keeping **Open run** and **Stop** available while the dialog stays open), and retrying an unchanged launch or follow-up message after a drop avoids duplicate submissions.

## Steer, inspect, and ship

Inside an active Scratch Run:

- **Continue the dialogue** — send follow-up prompts, uploaded files, pasted screenshots, or structured metadata attachments (`+ Attachment`) even while the agent is busy (see [Message a running agent](/guides/message-a-running-agent)). A follow-up message with empty text requires at least one uploaded file (including a pasted PNG/JPEG screenshot) or a workspace-relative `file_path` reference; issue links and notes alone are insufficient. Inline previews show verified PNG/JPEG images up to **8 MiB**; larger images up to 25 MiB show a download link for the original file instead. Local-package Studio assistant sessions require your active edit lock for follow-ups and uploads and cannot accept a second message while a turn is already running. On remote execution hosts, workspace-relative file references are resolved securely on the owning host, and stopping a Run during `Pending` preparation settles it cleanly as **Abandoned** (**Stop** is temporarily disabled while the initial session-creation handoff is in flight).
- **Inspect changes** — switch between the transcript, **Files**, **Diff**, **Evidence**, and **Timeline** tabs without leaving the browser.
- **Deliver code** — commit, sync with the base branch, publish a branch, or open a pull request directly from the Run's [Git panel](/guides/run-git).
- **Keep clean boundaries** — if you abandon an experiment, MAIster cleans up the isolated worktree without touching your main checkout.

## Reuse knowledge and save a lesson

Scratch can read project knowledge while its project grants hold. A private Scratch can also read the owner's pages when personal memory is enabled.

Reading personal pages or explicitly extracting a personal lesson keeps that Run private and blocks Git publication from it. Start a separate project-visible Scratch to share work with the team.

On a project-visible Run, select a message or result and choose **Suggest a project lesson**. On a private Run, choose **Suggest a personal lesson**, or use **Extract lessons into My Memory** after completion. Review the source and diff before accepting a suggestion. **Suggest personal lessons after my private Scratch Runs** is an independent setting and starts off. Manual extraction is available in either state.

## Try a different request from the same point

Choose **Continue from here** beside a sent request with a saved checkpoint.
Edit the text or keep it as written, review its attachments, then choose
**Send**. A new Scratch Run opens with the conversation and workspace files as
they were before that request. You can return to the original Run to compare
the outcomes. Project Scratch Runs record these checkpoints when a request
starts a turn in a local Git worktree.

## Pair with your Personal Librarian

Press `Alt+L` or click **Librarian** in the top-right header to open your persistent assistant panel alongside any screen.

![Personal Librarian side drawer open next to a project board](/assets/screens/en/personal-librarian.png)

For a solo engineer, the Personal Librarian acts as a cross-project command center:

- Ask which branches, runs, or tasks across your repositories need attention.
- Draft structured tasks from rough notes and launch them on a specific Flow or runner.
- Save personal preferences and recurring project context in **Memory**.
- Review linked work updates without switching tabs.

Read the full [Personal Librarian guide](/guides/personal-librarian) for memory, privacy, and confirmation card controls.

## Use Product view for quick prototyping

Even when working alone, switching to **Product** view in the top bar gives you a clean chat-first rail across your projects, versioned HTML artifact previews with element-level feedback, and one-click **Send to task** handoff when a prototype turns into real implementation work. See [Work in the Product view](/guides/product-workspace).

## When to move from Scratch Runs to a Flow

Keep using Scratch Runs for one-off investigations, spikes, and quick fixes. Move a workflow into a versioned [Flow package](/studio/flow-studio-and-packages) when:

- You repeat the same prompt structure (for example plan → implement → run tests → code review) across multiple tasks.
- You want **different harnesses or models for different steps** (for example one model to write the plan and review code, another to implement).
- You want automated blocking checks, CI waits, or repeatable evidence before merging.
- You want to compare two models or prompt strategies on the exact same task in [Evaluation Lab](/evaluation/run-comparison).

You can mix both modes in the same repository: run Scratch chats for exploration and pinned Flows for standard delivery.

## Failure signals

- **Runner unavailable in the Scratch launcher** — Open **Settings → ACP runners** and confirm at least one runner shows **Ready**.
- **Scratch Run queued instead of starting immediately** — Global concurrency (`MAISTER_MAX_CONCURRENT_RUNS`) is full; it starts automatically once an active slot frees up.
- **Dirty parent repository refusal** — Commit or stash uncommitted edits in the local parent checkout, or run on a remote supervisor with its own host-owned repository cache.

## Continue a private Scratch Run from MCP

Use your personal token with `scratch:read`. Call `scratch_options` and
`scratch_list`. With `scratch:start` and project launch rights, choose a
runner and send up to 60,000 characters to `scratch_start`, optionally passing
up to 10 sealed `inputIds` (100 MiB aggregate). To attach files, reserve a draft
with `scratch_input_reserve` (omit `runId` for launch under `scratch:start`, or
supply `runId` for an existing Run under `scratch:message`), upload the raw
bytes over authenticated HTTP `PUT` to the returned `putPath` with
`application/octet-stream`, and read `scratch_input_status` for `sealed` and
its `inputId`. Drafts expire after 15 minutes and enforce the target host's
negotiated upload limit (25 MiB per file on direct or multi-window hosts, 8 MiB
on single-window outbound hosts, and explicit refusal on unsupported
placements). A 202 reserves a Run. Check `scratch_get` for its state.

Use `scratch:message` and the latest `turnId` for `scratch_send` (with optional
run-bound `inputIds`). Set `clientMessageId` and `operationKey` to the same new
value. Reuse both after a timeout. Read delivery with `operation_get` and
replies with `scratch_messages`. Wait with `scratch_wait` and refresh after
cursor expiry. Dialogs sealed by a personal memory read stay in Web.

For `scratch:control`, check the current attempt and revision. Stop and discard
require confirmation. Branching and discard require a local path-backed
workbench; recovery also supports prepared host-owned workspaces on their
approved placement. Recovery and branching require `scratch:start` and project
launch rights. Branching requires repository file access.
Before sharing, use `scratch_handoff_preview` with
`scratch:share`, `tasks:read` and `tasks:update`. Verify the audience and
confirm within five minutes. Copying selected messages also needs
`comments:create`. Linking shares the entire conversation with the project.

## Related guides

- [Quickstart](/quickstart)
- [Path to agentization](/concepts/path-to-agentization)
- [Work with your personal librarian](/guides/personal-librarian)
- [Assemble packages with public skills and MCPs](/studio/skills-and-mcp-catalog)
