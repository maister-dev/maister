---
title: "Project platform agents"
description: "Author an agent in a package, attach it to a project, and configure its runner, workspace, memory, permissions, and triggers."
---

Each platform agent starts as a versioned package file. Your project attaches
that agent from a trusted package and stores local runner, trigger, workspace,
memory, and execution settings alongside it.

## 1. Author the agent in a package

Create or fork a local package in Flow Studio. Add
`maister-agents/<agent-id>.md` from the package file tree and fill in the
structured agent form. The file body defines the agent's system instruction.
Its frontmatter sets:

- name, description, workspace mode, session mode, and risk tier;
- supported trigger sources and an optional same-package Flow;
- optional runner, MCP requirements, guardrails, configuration fields, private
  memory recommendation, and project-setting recommendations.

Flow Studio validates the file before you commit or cut a release. Platform
agents live at the package root under `maister-agents/`. Files inside
`capability/**/agents/` define runtime subagents and stay out of the
platform-agent catalog.

After review, create a commit and cut. Install the cut or upstream release,
then attach and trust that package in your project.

## 2. Attach the agent to a project

![Project agent attachments and settings](/assets/screens/en/project-agents.png)

Open **Project → Agents**. The lower list displays agents from attached,
trusted packages. Click **Attach** beside the agent you want. MAIster prefills
the form from the package's recommendations, and a project administrator
chooses the stored values.

Review these settings before enabling the attachment:

| Setting | Project decision |
| --- | --- |
| Runner override | Keep the package or project default, or pick another Ready compatible runner. |
| Workspace | Choose no repository, a read-only checkout, or an isolated writable worktree as allowed by the definition. |
| Branch base | Pick the branch used for taskless or maintenance work. |
| Execution policy | Decide which permissions pass without human approval and whether a budget breach pauses or stops work. |
| Project Brain | Grant read and write access on their own. |
| Agent memory | Keep private Markdown notes across Runs. Turn on **Review agent changes before applying them** to route proposed edits to the Inbox. |
| Context projects | Grant cross-project reach and read-only repository mounts where your installation supports them. |

The attachment acts as the grant. Disabling or detaching it stops future
triggers and revokes live agent tokens.

### Change the project prompt and MCP servers

Open **Project → Agents**, select the agent, and open **Definition**. With
repository-file access, you can read the effective prompt. With
project-settings access, you can click **Edit instance**, update the
instructions, and save. A **!** badge appears if your saved text differs from
the adopted package. Hover or focus the badge to read its hint, and activate it
to compare both versions. To track the package prompt again, click **Restore
package prompt**, then **Save changes**.

The same editor lists inherited MCP servers and lets you add other servers
connected to this project. Clear a local checkbox to remove an added server; a
server declared in the package stays active. Edits take effect on future Runs.
If someone else saves first or the project adopts a new package revision,
reload the definition before saving.

### Read and edit an agent's memory

After the operator has
[activated the memory vault](/operations/deployment#activate-the-agent-memory-vault),
open **Project → Agents**, select the agent, and open its **Memory** tab.
Browse Markdown notes under `/memories`, search by text or tag, and open any
note to inspect its revision history and backlinks. Reading requires
repository-read access; editing requires project-settings access. If another
teammate saves first, reload their revision and apply your edits on top.

An eligible agent starts with its accessible index (`/memories/index.md`, if
present) and a list of paths, then reads extra notes on demand. A Flow node can
use its assigned agent's vault once MAIster verifies that identity and the
attachment has memory enabled. Private notes stay with the agent across package
upgrades. Edits coming from webhook-triggered Runs and tasks from external
sources go to review even under the automatic write policy. Sharing a note with
Project Brain requires a proposal.

## 3. Configure triggers

The same edit dialog manages active trigger bindings:

| Trigger | Configuration |
| --- | --- |
| Manual | Launch from the agent row or a task. Start here for your first check. |
| Cron | Enter a cron expression and IANA timezone. The shared scheduler clock dispatches each run. |
| Domain event | Choose MAIster event kinds such as task or Run changes. |
| Mention | Allow `@package:agent` in task comments. |
| Webhook | Call the authenticated external launch endpoint with a project token. |
| Flow | Reference the agent as a Flow participant or bind the definition to a same-package Flow. |

**Project → Automations** shows schedules and the latest safe outcome for cron
and event bindings. Return to **Project → Agents** to change them.

### Add a recurring request

Each cron schedule has an optional **Request at launch** field. Example:

```text
Check the project's open blockers and summarize changes since yesterday.
```

The request accompanies the agent's standing instructions without altering the
reusable definition, permissions, human approvals, or completion rules. MAIster
passes the text as a literal string with no placeholder expansion. It accepts
multiline and Unicode text up to 8000 characters after trimming outer
whitespace and normalizing line endings.

Save and reload to confirm the stored value. Clear the field and save to return
to the standing instructions. Requests on separate schedules stay independent.
Editing or deleting a schedule changes future launches only; queued work,
active Runs, resumes, and eligible retries keep their original input.

Open **History**, **Attempts**, or the Run inspector to read the effective
request. Reading the text requires repository-content access. Viewers see only
the recorded status, and older Runs may show that the request went unrecorded.

MAIster does not support launching a subagent straight from a cron schedule.
For an agent that drives a Flow, every successful path must include an
`ai_coding`, `judge`, or `orchestrator` action. A Flow that can finish without
one rejects a nonempty request; optional AI gates and consensus-only paths do
not satisfy that check. An empty request keeps the usual behavior.

## 4. Test and inspect

Launch the enabled attachment by hand. A standalone agent creates a normal Run
with `run_kind=agent`. An agent driving a same-package Flow creates a Flow Run
and injects its persona into the coding nodes.

For code-delivery work on an existing task, check the task revision, resolved
agent and workspace, and runner and model in the launch preview, then press the
separate **Launch** button. An accepted request can wait before a Run exists;
follow its receipt and resulting Run link. A Flow-driving agent runs its
declared Flow. Missing or failed triage requires no manual assessment form
before an authorized manual launch. See
[confirm before launching](/product-tour/tasks-and-runs#confirm-before-launching)
for how automatic and manual launch decisions work apart from each other.

Open the Run to inspect its session, prompt, tool activity, human requests,
token usage, cost, and terminal result. MAIster quarantines a writable agent if
the dirty-workspace guard detects edits outside its declared contract; a
project administrator must inspect and release it.

## Check a delivery agent on a remote project

Verify the execution host in the Run and confirm which workspace the agent requested. After a successful turn, a delivery agent with `none` or `repo_read` can finish as **Done**. Work in a writable worktree follows the project's review process. For a shared workspace, inspect the parent Run's changes. Check the result and Git delivery separately before relying on a commit or pull request.

This workflow covers project delivery agents. Operational agents (`kind: operational`) also execute on authorized remote execution hosts according to their declared workspace profile (`none`, explicit-ref `repo_read`, or dedicated `worktree`) with supervisor-owned integrity checks; see [operational agents](/guides/operational-agents) and [execution hosts](/operations/execution-hosts).

## Assign an agent directly to tasks

A project can assign tasks directly to an eligible attached code-delivery agent
instead of a Flow. Each task targets either a Flow or one attached project
agent, never both at once.

**Prerequisites:** The agent must be enabled, come from a trusted attached
package, run in `session` mode with `kind: code_delivery`, support the `manual`
trigger, use an eligible workspace mode (`worktree` for code changes, or
`repo_read` / `none` for non-code specifications and reviews), and have no
Flow, qualifier, specialist, or destructive-risk declaration.

1. Open **Project → Agents**, click **Edit** on the eligible attachment, set
   **Direct task assignment** to **Manual** (or **Automatic** once the project
   also opts into automatic agent launches in task-queue settings), and save.
2. Create or edit a task on the project board and select the agent under
   **Assigned agent** (or clear it to switch back to a Flow). Packages can ship
   multiple distinct stems with `route_when` guidance (such as a standard
   developer and a complex-refactor developer); each stem keeps its own runner,
   model, and isolated private memory vault in project settings.
3. Open **Launch** on the task, review the assigned agent, resolved runner, and
   delivery policy, and start the primary attempt.
4. Review the Run's validated result (`complete`, `partial`, or `blocked`):
   code-delivery worktrees follow review and promotion, while non-code
   `repo_read` or `none` tasks finish only after explicit human acceptance of
   the retained report. Missing or malformed structured output fails the attempt
   explicitly, and `partial` or `blocked` results stay in **Review** without
   unlocking completion.

Auxiliary helper Runs launched on the same task remain separate from primary
attempt history and never mark the task complete. Private lessons proposed under
the review memory policy stay pending until approved in the Inbox, then become
searchable on subsequent tasks for that attachment without leaking to other
attachments or Project Brain.

## Deliverable kind

The package sets `kind: code_delivery` (the default) or `kind: operational`
along with a versioned completion contract. The project attachment keeps the
declared kind and contract. Operational sessions keep standard tool approvals
and isolation, and their validated result determines Done or failure regardless
of workspace access. See [operational agents](/guides/operational-agents).

## Check a launch from an integration

Use a user token with `agents:read` and access to the repository. Start with
`agent_list` and inspect the selected binding using `agent_get`. Check the
project, package version, runner and any blockers with the person requesting
the change. Give `agents:configure` only to a client that can edit bindings.

For a manual Run, grant `agents:launch` and check `agent_preflight` with the
current `effectiveRevision`. Follow `open_web` for protected choices. After
`agent_launch`, use `runs:read` to check the attempt and its result separately.
For retry and binding steps, see [Connect an external client](/administration/mcp-and-secrets).

## Related pages

- [Scheduler and project automations](/administration/scheduler-and-automations)
- [Repository and project packages](/product-tour/project-repository-and-packages)
- [Project Brain and platform agents](/concepts/project-brain-and-agents)
- [Run history and Run workspace](/product-tour/run-history-and-workbench)
