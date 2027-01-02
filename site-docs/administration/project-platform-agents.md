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

You can also review a change from a
[private conversation with the agent](/guides/project-agent-conversations).
After the agent replies, click **Propose an improvement** and choose
**Replace project instructions**. Select supporting sources, explain why the
instructions should change, and click **Preview change**.
Compare the proposed full text with the current
instructions and the package version. Earlier instructions appear only when
MAIster can verify what the selected Run received.

Confirm the replacement or restore the package prompt, then reopen
**Definition** to verify the result. Confirmation updates this project's
agent for future Runs. The package and previous Runs stay unchanged.
If the preview expires or the binding changes, review a fresh comparison.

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

To ask about a specific version, open the note or a saved revision and click
**Discuss this revision**. A note you propose from a private conversation
always goes to review.
See [how to review and share a lesson](/concepts/project-brain-and-agents#review-a-lesson-from-a-private-conversation).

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

Use a trusted package attached to this project. The enabled agent must
declare `kind: code_delivery`, run in `session` mode and support manual
launch. A Flow-bound agent, qualifier, specialist or agent with destructive
risk cannot be the execution target.

1. In **Project → Agents**, edit the attachment. For **Direct task assignment**
   choose **Manual** to make the agent available in the task editor.
   **Automatic** also requires the project queue setting for automatic
   agent launches and a fresh, ready qualification before work can start.
   **Off** keeps the agent out of the target picker.
2. Check the runner and optional concurrent Run limit. A task waits when
   the attachment or project pool has no free slot. Add routing guidance
   to describe the tasks this agent handles. The guidance helps the
   qualifier choose among agents and grants no permissions.
3. Check **Selected skills** and the MCP and tool permissions. After a
   package upgrade, remap missing skills or restore inheritance. Connect
   required servers before launching. Strict native-subagent prohibition stays
   unavailable until adapter verification evidence is available for the
   selected [runtime](/reference/agent-runtimes) and permission mode; reset any
   blocked attachment back to the inherited policy before launching.
4. For writable work, open **Delivery policy override** to check the
   effective strategy, target, push and trigger. Project restrictions
   still apply. A branch-only publication requires automatic push and
   trigger. Direct agents cannot merge automatically.
5. Save, then create or edit a task. In **Execution target** select the
   project agent, review the launch preview and start a primary attempt.
   See [Tasks and Runs](/product-tour/tasks-and-runs) for status and
   [Review and promote](/guides/review-and-promote) for acceptance.

Each attachment keeps its own settings and private memory. Under the review
policy, a proposed lesson becomes available to later tasks for that attachment
only after approval. Approval does not publish the note to Project Brain.

Before detaching, check the affected task count. Finish or settle active work
first. Confirming removal clears the assigned target and returns affected
tasks to manual launch. Select another target before launching them again.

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
