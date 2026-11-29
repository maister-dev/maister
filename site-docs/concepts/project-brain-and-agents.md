---
title: "Project Brain, embeddings, and platform agents"
description: "Index project docs, retain lessons from runs, recall context for agents, and turn recurring findings into reviewed improvements."
---

**Project Brain** is a knowledge layer scoped to one project. It combines
vector and keyword search over canonical repository files with governed memory
saved from past runs. Platform agents can read or propose updates to that
knowledge only when the project grants them explicit access.

For company-wide assertions, exact source evidence, and separate publication
and fact-confirmation steps, use
[structured knowledge review](/guides/company-brain). Company Knowledge works
without a repository and manages access on its own.

## Prerequisites

- Postgres with the `pgvector` extension and Brain migrations applied.
- Global embedding and distillation model providers configured by an admin.
- Project Brain turned on in project settings.
- Explicit Brain read or write permissions on any platform agent's project
  attachment.

![Project Brain sources, indexing, and governed knowledge](/assets/screens/en/project-brain.png)

## Two layers of knowledge

| Layer | What it stores | Who owns truth |
| --- | --- | --- |
| Indexed sources | Parsed chunks from canonical repository files such as docs, architecture decisions, and source code. | The repository stays authoritative. Search returns a snippet and a pointer to the file. |
| Owned memory | Lessons, observations, and project facts captured from Runs, checks, or agent actions. | MAIster tracks lifecycle, confidence, and expiration. |

When a decision or guideline already has a canonical file in the repository, an
agent must propose an edit to that file instead of adding a competing memory
entry.

## Configure providers

As a global administrator, open **Settings → Project Brain providers** and set:

- embedding base URL, model name, vector dimensions, and an `env:NAME` API key
  reference;
- an optional separate base URL, model, and key reference for distillation
  (otherwise distillation reuses the embedding provider route).

API key values stay in the web service environment. Changing the model or
vector dimensions starts a fresh immutable embedding generation and queues
reindexing rather than overwriting existing vectors in place.

## Turn on Brain for a project

Open **Project → Settings → Brain**. MAIster blocks activation until global
embedding and distillation settings are complete. Once enabled, open
**Project → Brain** to add sources and track indexing.

Each source is a repository-relative file path or bounded glob. MAIster reads
tracked files from the project's default branch, splits them with a typed
parser, stores source pointers and excerpts, and generates embeddings. Ignored,
untracked, absolute, or out-of-repo paths are refused.

A plain path targets one tracked file. If a filename contains glob characters
(such as brackets), escape them with a backslash, for example
`web/app/\[slug\]/page.tsx`. Any unescaped glob operator puts the entire
selector in glob mode.

Scheduler jobs run indexing in the background. Repository updates can queue a
source for reindexing, and you can also trigger indexing by hand. Each source
row shows its last indexed timestamp and a clear error if a path, glob, parser,
or provider blocked indexing.

## Search and ambient context

When MAIster runs a search (recall), it embeds the query once and blends:

- vector similarity against the active embedding generation;
- keyword match across indexed chunks and owned memory;
- confidence score and lifecycle state for memory entries.

Recall makes no chat-completion call. Indexed matches return a bounded excerpt
and a pointer to the source file. Each search logs the query, model, returned
IDs, scores, and pointers so you can audit which context an agent received.

A workflow Run can also opt into ambient Brain context. MAIster searches using
the task title and description, places the top active hits into
`.maister/run.json`, and labels them as background context rather than
commands. If the embedding provider is down, the Run continues without ambient
context and logs a warning. Knowledge never leaks across projects unless you
configure an explicit link.

## From lessons to reviewed improvements

Terminal Run and check events can distill into bounded lessons. If a new lesson
looks close to an existing one, MAIster stores it alongside the original and
flags a possible conflict for review; similarity never merges records or picks
a winner on its own. Time-bound items expire through the scheduler, while
project state facts stay active.

Recurring findings can turn into concrete improvements:

1. MAIster clusters related memory records.
2. A teammate or the `core:improver` agent drafts a proposal.
3. A reviewer accepts, rejects, or revises the proposal.
4. Accepted changes to rules, skills, or workflows become unpublished local
   drafts in Flow Studio.
5. Changes to documentation, roadmaps, or project state become board tasks that
   go through your normal workflow.

Project Brain never publishes a package or writes repository files on its own.
Proposals, tasks, Studio drafts, reviews, and delivery gates stay visible.

## Platform agents

A platform agent is a packaged actor with its own runner policy, workspace
mode, tool profile, triggers, budget, and project attachment. Use platform
agents for recurring routines such as task triage, log checks, dependency
reviews, pull-request help, or knowledge upkeep. Use a Flow when you want a
reusable delivery workflow that builds and verifies code changes.

Built-in examples from the `core` package:

| Agent | What it does |
| --- | --- |
| `core:triager` | Suggests a workflow, agent profile, branch, priority, relations, clarifying questions, and auto-queue eligibility for incoming tasks. |
| `core:improver` | Spots recurring Project Brain evidence and drafts improvement proposals for review. |
| `core:experiment-judge` | Scores blinded Evaluation Study participants under a versioned evaluation method. |

Each project attachment sets `can read Brain` and `can write Brain` grants
separately. Write access lets an agent save lessons and draft proposals, never
publish them.

For pull-request status tracking, the scheduler watches PR state on its own and
spawns a bounded ACP session only when a merge conflict needs resolution, rather
than running a permanent background agent.

![Platform agent catalog and attachments](/assets/screens/en/platform-agents.png)

## Browse agent memory

Open **Knowledge → Agent memory**, then pick a project attachment or
installation binding. The same agent can hold separate notes in each scope. The
catalog shows whether memory is active, disabled, or waiting for activation.
Where legacy notes exist, click **Read legacy memory** to view the older
project note.

Open **Revision history** on any note to browse saved versions, compare one
with the current text, or restore it as a new version if your role permits. The
diff view shows the start of each version and notes when changes fall outside
the preview. If a record was redacted or source access was revoked, old links
may stop working. Open the current note to edit it or propose shared knowledge.

Click **Propose from this note** to inspect the target and exact source
revision, then follow the receipt link to the pending review. Any published
knowledge record links back to its exact source note under current access rules.

## Personal librarian memory

Your [personal librarian](/guides/personal-librarian) keeps a private chat and
personal memory for your account. It can search project knowledge you have
access to, while keeping your saved preferences, goals, commitments, and notes
out of Project Brain and shared agent memory. Edit those items through the
librarian's **Memory** button.

## Signs something is wrong

- **Brain tab missing**: Project Brain is turned off for the project or global
  Brain migrations are missing.
- **Cannot enable Brain**: finish configuring both embedding and distillation
  providers in global Settings first.
- **Source error**: fix the repository-relative path, narrow an overbroad glob,
  fix parser issues, or check provider access.
- **Embeddings unavailable**: retry transient network errors; fix keys or URLs
  for authentication or request errors.
- **No ambient context**: the Run did not opt in, Brain is off, no match passed
  the confidence threshold, or recall degraded safely during a provider outage.

## Related guides

- [Scheduler and platform agents](/administration/scheduler-and-platform-agents)
- [Structured results and Run context](/studio/structured-results-and-context)
- [Project workspace](/product-tour/project-workspace)
