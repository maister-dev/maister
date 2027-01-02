---
title: "Manage a Run's Git worktree"
description: "Commit, preserve, or discard local changes, publish and update a branch, open a pull request, and restore a removed working copy."
---

Open the Git panel from a Run's actions menu. It supports workflow,
platform-agent, and scratch working copies whenever no agent is writing to them.
Publishing a branch or opening a pull request leaves the Run status unchanged.

## Prerequisites

- Project `member` access or higher.
- A Run in **Review**, **Crashed**, **Failed**, **Done**, or **Abandoned** with
  an available working copy (`git worktree`) and no conflicting operation.
- In **Human working**, only the owner of an open rework claim can operate the
  working copy; finalization, archive, and drop stay locked during the claim.
- For publishing a branch: Git push credentials and a configured remote. For a
  pull request: Git provider authentication and publication to `origin`.

Each disabled action states which precondition is missing. Even a stopped or
failed Run may contain useful changes; check its diff before deciding what to
keep.

## 1. Commit or discard local changes

The **Tree** section lists tracked and untracked edits. **Commit** records a
snapshot. **Discard** saves a rescue snapshot first, then resets the working
tree and deletes untracked files. Its output gives you the rescue ref and a
copyable restore command. If staged files differed from the working tree, the
rescue commit's second parent holds that staged version.

Commit or discard local edits before updating the branch or opening a pull
request. Rescue refs survive archive and drop, though they do not replace a
remote backup.

## 2. Publish a branch

Select a remote and verify the public branch name. The default project template
is `feature/{task_key}-{slug}`; the internal Run branch keeps its original name.
An existing upstream or recorded publication fixes the public name.

After **Return for corrections**, a fresh attempt publishes to a new branch
unless you explicitly chose to continue the existing one. MAIster suggests
the project template followed by a hyphen and the first eight characters of
the new Run ID. If that name is already taken, choose an unused name.

A successful publish records the remote and branch and prints checkout commands.
If a push would overwrite remote history, MAIster displays the affected ref and
remote commit before offering a confirmed retry. Any newer remote commit
requires a fresh confirmation.

### Update an existing branch and original pull request across follow-up Runs

When a follow-up Run continues a verified predecessor's published remote branch
(for example after **Return for corrections** on an open pull request), the
**Publish** section displays the reviewed source commit, destination remote
branch, expected prior head, protected integration target, and original open
pull request link. If the previous Run has a private commit or preserved
snapshot that differs from the published head, MAIster blocks continuation.
Check that work and choose a fresh attempt to keep it.

Review the exact commit to publish, destination, prior head and integration
target in the Git panel. Confirm the update manually. MAIster fast-forwards
the original branch and keeps the same pull request. If the local commit or
either branch tip changed, refresh the preview and review the new values.
A closed pull request blocks the update.

If the push succeeded but the provider could not confirm the pull request,
choose **Retry verification**. This checks the recorded head without another
push. If the push outcome is unknown, **Verify and retry update** checks the
remote first and may repeat the push against the unchanged original head.
Review any change to the integration target before confirming again.

## 3. Update from another branch

In **Update**, select the Run's base, target, or published branch, then choose
rebase or merge. Check the push option: it starts enabled for a published
branch. If the push would drop remote-only commits, integrate the published
branch first or confirm replacing the displayed remote head.

If a mechanical conflict occurs, MAIster restores the pre-update state and lists
affected files. MAIster offers an AI conflict resolver only in **Review**. Update is
unavailable for scratch Runs, orchestrator children, shared worktrees, launched
evaluation participants, and already-promoted Runs. Other eligible Git actions
remain available on their own.

Follow the latest update in the Git panel or the Run timeline. Both show the
target branch and current phase, plus before/after commits, the resolver
session, and the push result once recorded. On a selected supervisor, conflict
resolution runs on the execution host that owns the working copy.

Inspect the diff and regenerate affected check results after changing the
branch.

## 4. Open a pull request and finalize

After publishing, open **PR**, enter a title, description, target branch, and
draft setting. The working copy must be clean and its `HEAD` must match the
published head on `origin`. Scratch Runs keep their locked target branch. If an
open pull request for the same head and target exists, MAIster returns it
without editing its title or draft state. Draft handling depends on your Git
provider; verify the resulting pull request there.

**Finalize** marks the Run **Done**; it makes no claim that the provider merged
the pull request. From **Review**, normal readiness and target-drift checks
apply. From **Crashed**, **Failed**, or **Abandoned**, finalization requires a
separate confirmation and makes no claim that readiness checks passed.

Finalization checks the recorded pull request's actual head. MAIster refuses a
closed pull request; if a pull request merged before later local commits
existed, those extra commits need a new pull request. A **Done** Run keeps
its recorded pull request. Use another attempt for further delivery.

### When the task completes

For work that resolves the task, automatic completion requires both a
finalized Run and a confirmed merge of its recorded pull request, in either
order. Only the newest primary attempt for the current task assignment can
complete the task. A helper Run cannot take its place. If completion is
refused, check the reason on the task page.

For a partial delivery, check **Partial work — keep the task open** before
opening the pull request or promoting. That choice locks when the pull
request opens. MAIster leaves the task open and omits its generated GitHub
closing reference. Check your own description for closing keywords too.

For a resolving pull request linked to an issue on the same GitHub host,
MAIster adds `Closes owner/repo#N` to the generated description. GitHub
closes the issue when the pull request merges into the default branch.

## 5. Restore a removed worktree

If the working copy is missing, **Reattach** replaces the other Git panel
sections. MAIster checks sources in order: the local Run branch, the published
branch, and the archive ref. Restoring preserves Run identity and does not
restart the agent. If no source remains or another directory occupies the target
path, MAIster reports a refusal. Eligible terminal working copies receive a new
cleanup window after restoration.

Cleanup also saves staged content that a working-tree snapshot would overwrite.
**Reattach** restores the working tree without checking out that separate index
snapshot; see
[recover staged work after cleanup](/operations/troubleshooting#recover-staged-work-after-worktree-cleanup).

Archive and drop confirmations highlight commits absent from any remote and can
publish them before removal. Verify that publication succeeded before relying on
the remote copy. Wait for the check to finish. If it cannot verify publication,
choose **Check again** or explicitly acknowledge the risk of losing unpublished
work before continuing.

Operational agents use a result-and-evidence view with automatic workspace
cleanup and offer no Git delivery actions; see
[operational agents](/guides/operational-agents).

## Related guides

- [Review and promote](/guides/review-and-promote)
- [Review, rework, and human takeover](/guides/review-rework-and-takeover)
- [Run history and Run workspace](/product-tour/run-history-and-workbench)
