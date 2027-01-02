---
title: "Project Brain, embeddings, and platform agents"
description: "Index project docs, retain lessons from runs, recall context for agents, and turn recurring findings into reviewed improvements."
---

**Project Brain** is a knowledge layer scoped to one project. It combines
vector and keyword search over canonical repository files with governed memory
saved from past runs. Platform agents can read or propose updates to that
knowledge only when the project grants them explicit access.

For company-wide assertions, evidence, publication and confirmation, see [structured knowledge review](/guides/company-brain). Company Knowledge works without a repository and manages access on its own.

## Prerequisites

- Postgres with the `pgvector` extension and Brain migrations applied.
- Permission to change project settings if you need to turn on Project Brain.
- Explicit Brain read or write permissions on any platform agent’s project attachment.

![Project Brain sources, indexing, and governed knowledge](/assets/screens/en/project-brain.png)

## Two layers of knowledge

| Layer | What it stores | Who owns truth |
| --- | --- | --- |
| Indexed sources | Parsed chunks from canonical repository files such as docs, architecture decisions, and source code. | The repository stays authoritative. Search returns a snippet and a pointer to the file. |
| Owned memory | Lessons, observations, and project facts captured from Runs, checks, or agent actions. | MAIster tracks lifecycle, confidence, and expiration. |

When a decision or guideline already has a canonical file in the repository, an
agent must propose an edit to that file instead of adding a competing memory
entry.

## Configure optional model providers

As a global administrator, open **Settings → Project Brain providers** and set:

- embedding base URL, model name, vector dimensions, and an `env:NAME` API key
  reference;
- an optional separate base URL, model, and key reference for distillation
  (otherwise distillation reuses the embedding provider route).

API key values stay in the web service environment. Changing the model or
vector dimensions starts a fresh immutable embedding generation and queues
reindexing rather than overwriting existing vectors in place.

## Turn on Brain for a project

After the Brain migrations are applied, enable Brain in **Project → Settings → Brain**. Open **Project → Brain** to add sources and run keyword searches. An embedding provider adds vector search. A distillation model is needed to extract lessons automatically from Runs.

Enable **Automatically suggest lessons from completed task runs** to receive evidence-backed proposals from eligible newly finished task Runs. A reviewer decides whether to publish each proposal. Authorized users can extract lessons manually from finished Runs with the setting on or off.

Each source is a repository-relative file path or bounded glob. MAIster reads tracked files from the project’s default branch and indexes excerpts with links to the originals. Enabling embeddings later lets the scheduler add vectors for previously indexed content. Ignored, untracked, absolute and out-of-repository paths are refused.

A plain path targets one tracked file. If a filename contains glob characters
(such as brackets), escape them with a backslash, for example
`web/app/\[slug\]/page.tsx`. Any unescaped glob operator puts the entire
selector in glob mode.

Scheduler jobs run indexing in the background. Repository updates can queue a
source for reindexing, and you can also trigger indexing by hand. Each source
row shows its last indexed timestamp and a clear error if a path, glob, parser,
or provider blocked indexing.

## Set authoring guidance and knowledge language

The control plane ships the `memory-authoring` guide. Installation administrators can compare the effective text with the current built-in, publish a full replacement or restore the built-in in Brain settings. An installation replacement survives upgrades. The page editor, eligible Runs and personal Librarian use the effective revision.

Set the installation's **Default knowledge language** separately. Choose **Knowledge language** in the project's Brain settings to override it for generated project drafts. Existing pages, quoted evidence and manually written Markdown keep their original language.

## Search and ambient context

Search uses the available signals.

- Keyword matching across indexed chunks and owned memory.
- Similarity to the query vector when an embedding provider is available.
- Confidence and lifecycle state for memory entries.

Search returns a bounded excerpt and a link for indexed files. In the Run Inspector, you can check which facts accompanied a prompt and which records the agent looked up later. Older history can lack the original message or excerpt.

Ambient memory is on by default. Platform and project defaults, the Flow or agent definition, and the Run setting determine whether a Run uses it. Each native Flow agent receives facts it can read as background information. If embeddings are unavailable, keyword retrieval still works. A Run can start without matching facts. A retry of a prompt that already received facts must still have access to those original sources.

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
reviews, pull-request help, or knowledge upkeep. You can also assign a task
directly to an eligible project agent that supports code delivery.

Open the agent in the project and select **Work → Tasks**. Use the filters to
narrow tasks by task key or title, responsibility (assigned, previously
assigned, primary, helper, qualifier, Flow initiator, specialist, carrier task,
or node participant), outcome, delivery status, and date range (**From** /
**Through**; undated assignments remain discoverable when no date filter is
set). The separate **Runs** and **Trigger attempts** views stay available
alongside **Tasks**. Under **Detached agents with retained history**, you can
also open previously attached agents whose link was removed and inspect their
authorized task history without reattaching them.

Expand a task to compare attempts and see who delivered the accepted result.
Select **Discuss this Run** to [ask the agent about that attempt](/guides/project-agent-conversations), or choose
**Compare work** to select finished Runs across up to **10 tasks** and
**20 Runs** within a **90-day** UTC window. Multi-task comparisons inspect only
the chosen Runs, surface contrary cases alongside repeated findings, and require
at least two independent supporting tasks before reporting a recurring pattern.
A private conversation requires a Linux supervisor in local-direct mode with
verified Claude isolation; see
[private project agent conversations on Linux](/operations/execution-hosts#private-project-agent-conversations-on-linux)
for operator setup. You can still browse authorized work history without that
setup.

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

## Review a lesson from a private conversation

For a one-time exception, open the conversation from the task or its Run.
Select **Only for this task** before previewing your question. To refer to
the exception later, select the same option for that task in this conversation.
Other questions leave it out. You can open the task to edit it separately.
The exception stays private and cannot become a proposed improvement.

To suggest a lasting rule, ask a separate question with the option cleared.
Asking the agent to remember something leaves its notes and instructions unchanged.

1. With access to repository files and project settings, open your
   conversation with the agent. After a reply, click **Propose an improvement**.
   Choose a note to create, correct or retire. Enter the path, such as
   `deployment.md`, select at least one source you can share and explain the
   change. Private messages, transcripts, and tool activity stay out of the proposal.
2. For a new or revised note, write the full text without secrets. For
   example, “Check the release manifest before deploying.” Click **Preview
   change**, check the diff and audience, then **Submit for memory review**.
   The proposal goes to **Inbox** even if automatic memory edits are enabled.
3. Check **Memory → Revision history** after approval. Pending and rejected
   changes leave the note unchanged. If someone edited it first, compare
   against the current version and review the new diff.
4. To share an approved note, enable Project Brain and use an account that
   can propose knowledge in this project. Choose **Promote a reviewed note**,
   enter the same path and confirm a separate proposal. **Brain state decision**
   records the decision upon acceptance without publishing a searchable
   Project Brain entry. For a searchable lesson, choose
   **Searchable Project Brain record** and open the published revision after
   approval.

Reviewers see the proposed text and authorized sources. Your conversation
stays private. If the source is withdrawn, its dependent record can become
unavailable.

## Check whether a later Run used the lesson

Open **Discuss this Run** on the later primary attempt. Ask “Which version
of `deployment.md` did you read? What confirms that you checked the release
manifest?” Open the memory citation and compare its revision with the one
you approved.

| Label | What the Run confirms |
| --- | --- |
| **Memory was available** | The agent could see this revision. A path alone tells you nothing about whether it read the note. |
| **Included in the context** | The text of this revision reached the session in its prompt. |
| **Memory search hit** | Search returned a snippet. The agent may never have opened the note. |
| **Consultation was recorded** | The agent opened this revision. A partial read confirms only the excerpt it received. |
| **Evidence of application was recorded** | The agent read the full approved revision, the accepted result identified it as applied, and an independent check matched both the revision and the result. |

If the agent named the lesson and its exact revision in an accepted report,
open the completed task and choose **Review lesson use**. You need permission
to edit the task and read the evidence. Compare the approved note with the
result. For example, check that the report actually includes the release
manifest check the note requires. Choose **Confirm I verified the result**
only after you verify it yourself.

**Withdraw my verification** permanently withdraws your check for that
result and revision. The accepted report and other reviewers’ checks stay
in place.

If the evidence is missing, use of the note is unknown. A matching result
alone cannot tell you why the agent made a decision.

## Personal librarian memory

Your [personal librarian](/guides/personal-librarian) keeps a private chat and
personal memory for your account. It can search project knowledge you have
access to, while keeping your saved preferences, goals, commitments, and notes
out of Project Brain and shared agent memory. Edit those items through the
librarian's **Memory** button.

## Signs something is wrong

- **Brain tab missing or Brain cannot be enabled** — Ask an administrator to check the Brain migrations and your project settings permission.
- **Source error** — Check the relative path, glob, file format and access to the tracked file.
- **Lexical-only search** — Keyword search is available. An administrator can check the embedding provider for semantic search.
- **No ambient context** — Check the installation and project switches, the Run override, and access to matching records.

## Related guides

- [Scheduler and platform agents](/administration/scheduler-and-platform-agents)
- [Structured results and Run context](/studio/structured-results-and-context)
- [Project workspace](/product-tour/project-workspace)
