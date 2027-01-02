---
title: "Review and promote a Run"
description: "Inspect code changes and check results, request rework when needed, and deliver through a merge, pull request, or published branch."
---

## 1. Confirm the target

Check the project, task, workflow revision, base branch, and intended target
branch. If the base branch moved forward, refresh the Run as prompted in the UI
before trusting earlier check results.

## 2. Inspect the result

Read the change summary and the full diff. Next, inspect required test and check
outputs, logs, structured results, human decisions, and attempt history. A green
agent step does not cover missing or stale blocking checks.

### Review a directly assigned agent

Open the task's latest primary attempt. Read the result, limitations and
artifacts. Distinguish checks the agent reports from checks recorded by
MAIster. Missing or malformed required output fails the attempt. A `partial`
or `blocked` result cannot close the task or authorize delivery.

For `repo_read` or `none`, the Run can be **Done** while the task stays in
**Review** on Work. Review the exact report version on the task page and choose
**Accept result**. You need permission to edit the task and read the evidence.
If anything changed, reopen the report before deciding. A helper Run cannot
resolve the task. Writable work still needs verified delivery.

## 3. Decide

- **Accept** if the code changes and required checks are current.
- **Request rework** with concrete comments if the agent should continue.
- **Take over** if a person needs to edit the Run working copy.
- **Stop** if the task should go no further.

### Return an assigned task for corrections

Open **Return for corrections** on the task result or the primary Run in
**Review**. Check the responsible agent, starting point and delivery policy.
Select the relevant comments and choose **Refresh preview**. You can edit
instructions without refreshing. Changing the branch choice refreshes the
preview automatically. Preserve any outstanding work before retrying a blocked return.

Confirm reopening a completed task only when its dependents should wait
again. Submitting queues a new attempt and keeps earlier deliveries in the
history. To continue an existing branch or open pull request, select it in
the preview. The [Git panel](/guides/run-git) asks for fresh confirmation
before updating that branch. Posting a comment alone never starts a return.

## 4. Promote

Project defaults, attachment settings and permitted launch choices determine
the initial strategy. Direct-agent merges require manual approval. For an
eligible Run with a writable worktree, you can select **AI rebase + merge**
manually in **Review**. This option is unavailable in the agent attachment
and launch settings or for automatic delivery. Before automatic publication,
MAIster checks current permissions and delivery holds.

| Strategy | Result | Host requirement |
| --- | --- | --- |
| **Merge** | Merges the Run branch into the selected local target branch. | Clean repository and conflict-free merge |
| **Rebase + merge** | Rebases the Run branch onto the target, then merges. Restores the prior state on conflict. | Clean repository |
| **AI rebase + merge** | Rebases and merges; on conflict, hands off to an AI resolver and returns the Run to **Review** for another promotion. | Clean repository |
| **Pull request** | Pushes a branch and opens a pull request on your Git provider. | Provider authentication and Git push credentials |
| **Publish branch** | Pushes the Run branch under its public name and leaves the target branch untouched. | Git push credentials and a configured remote |

Pick **Publish branch** at task launch if you want a branch without merging.
After required checks and review pass, MAIster pushes the branch and shows the
remote and branch name on the Run page. If the remote rejects the push, the Run
stays in **Review** with the Git error and **Retry delivery**; retries push to
the same destination and never force-push. Publishing a branch leaves the task
open.

MAIster stops at repository delivery. Your existing CI/CD pipeline handles
deployment.

With **Pull request**, automatic completion requires a finalized primary Run
and a confirmed merge. Check **Partial work — keep the task open** before
promoting if the pull request covers part of the task. See
[when the task completes](/guides/run-git#when-the-task-completes).

## Publish before finalization

Use the [Run Git panel](/guides/run-git) to publish a branch and open a pull
request before finalizing the Run. Opening a pull request leaves the Run status
unchanged. Finalize runs as its own action, with readiness checks based on the
Run's current state.

## Conflicts

If promotion hits a conflict, MAIster stops and reports it. Resolve the conflict
in a controlled working copy, rerun affected checks, and inspect the fresh
results. Treat pre-conflict evidence as stale; verify the resolved code with new
checks before approving delivery.
