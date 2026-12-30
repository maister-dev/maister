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

A successful publish records the remote and branch and prints checkout commands.
If a push would overwrite remote history, MAIster displays the affected ref and
remote commit before offering a confirmed retry. Any newer remote commit
requires a fresh confirmation.

### Update an existing branch and original pull request across follow-up Runs

When a follow-up Run continues a verified predecessor's published remote branch
(for example after **Return for corrections** on an open pull request), the
**Publish** section displays the reviewed source commit, destination remote
branch, expected prior head, protected integration target, and original open
pull request link. Updating that existing branch is always manual-only: confirm
the exact destination and prior head in the Git panel to fast-forward the
original branch without rewriting history or opening a duplicate pull request.
If the remote branch moved, the target drifted, or the pull request closed,
MAIster blocks the push and shows conflict inspection instead of overwriting
remote commits.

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
existed, those extra commits need a new pull request.

### When the task completes

The task moves to **Done** on its own once the Git provider reports the pull
request merged **and** you finalize the Run, in either order. Completion happens
only while this Run remains the task's newest attempt. Check **Partial work:
keep the task open** before opening the pull request (or before promoting) if
the pull request does not finish the task; that choice locks once a pull request
exists. If MAIster refuses automatic completion, the task page states why and
leaves **Complete task** available.

If the task came from a GitHub issue on the same GitHub host, the generated
description ends with `Closes owner/repo#N`. GitHub closes the issue once the
pull request merges into the repository's default branch; MAIster does not mark
the issue closed.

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
the remote copy.

Operational agents use a result-and-evidence view with automatic workspace
cleanup and offer no Git delivery actions; see
[operational agents](/guides/operational-agents).

## Related guides

- [Review and promote](/guides/review-and-promote)
- [Review, rework, and human takeover](/guides/review-rework-and-takeover)
- [Run history and Run workspace](/product-tour/run-history-and-workbench)
