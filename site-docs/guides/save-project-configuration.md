---
title: "Save project configuration to Git"
description: "Review and commit MAIster project settings as a separate step from runtime updates, then publish the recorded commit when ready."
---

When you attach, detach, upgrade, or roll back packages in MAIster, or change the default runner, the new settings take effect in project runtime right away. Tracked repository files stay untouched. New Runs pick up the updated runtime configuration, while active and past Runs keep their pinned revisions.

Commit those settings to `maister.yaml` when you want Git to reflect the project's configuration.

## Prerequisites

- Project owner or administrator access, including permission to read repository files
- The configured main branch checked out on the host managing the repository
- A clean working tree and Git index, with no unfinished Git operation
- Package source URLs and paths free of embedded credentials

For a remote project, the execution host maintains the checkout used to save configuration. Confirm the host and branch in the preview. If the host disconnects after confirmation, use the operation's recovery action when the same host reconnects. Check the recorded commit before reviewing a push.

## Review and commit

1. Open **Project → Settings → Git → Configuration in Git**.
2. Refresh status. MAIster compares current project settings and requested package pins against the `maister.yaml` committed on the configured main branch. If the portfolio marks the project **unverified**, run this refresh first.
3. Choose **Review configuration save**. Inspect the full `maister.yaml` diff, target branch, and exact commit message. Read the author notice if Git identity is incomplete.
4. Confirm **Commit reviewed configuration** to create one local commit.
5. Check the result and recorded commit SHA. You can repeat this action for later changes, even on projects that already have a `maister.yaml`.

If you cancel, MAIster leaves the repository untouched. If exported values match Git, MAIster reports no changes and creates no empty commit. Comments and unrelated sections in `maister.yaml` stay intact.

The export writes the project name, branch defaults, default runner, promotion mode, and package pins requested in Settings. You can save a corrected remote source, version, and path while installation is pending or failed; reviewing and saving those coordinates does not fetch the package.

Local pins follow three integrity rules:

- If an unchanged, unresolved local pin already exists in the committed manifest, MAIster keeps it when you save another setting.
- For a new or changed local pin, the directory must be readable at both review and confirmation, with identical contents at both steps.
- For an installed local pin, the directory contents must match the installed revision.

Queue, Project Brain, synchronization policies, and source-only Flow or capability settings have separate owners. Saving this projection does not export every runtime setting or replace unrelated sections of `maister.yaml`.

## Publish the commit

After a local commit succeeds, choose **Review push of this commit**. Inspect the recorded SHA, `origin` URL, destination branch, remote base, and complete outgoing commit list before confirming **Push reviewed commits**. Local saves never push on their own, and this operation never force-pushes.

If the remote rejects a push, your local commit stays saved. Fix the remote access or Git hook problem, then start a fresh push review. If a push ends with an unknown outcome, inspect that same operation before attempting another push. An unresolved push does not block a later local save: choose **Review local configuration again** to review the new change while MAIster retains the earlier push receipt.

## Resolve a blocked or interrupted save

- **Local or staged changes:** inspect and commit or move them yourself. This includes an untracked `maister.yaml` left behind by an older registration flow. MAIster does not stash, discard, or commit unrelated work.
- **Stale or expired review:** generate a new preview and inspect its updated diff before confirming. Changes to runtime configuration, Git state, or access permissions invalidate an earlier review.
- **Commit failure:** check Git hooks, author identity, and signing policy, fix the cause, and review again.
- **Lost response or interrupted operation:** reopen Settings and inspect the operation receipt. Choose **Inspect and recover this operation** when shown. Keep its operation ID and do not start a new save to guess the outcome.
- **Retained private output or unknown locks:** leave the files in place and ask the server operator to inspect the reported operation before recovery or cleanup.

A refused export does not detach packages or undo applied runtime settings. A finished local commit stays saved even when push or receipt recovery needs follow-up.

Read [Project manifest](/reference/project-manifest) for source-owned sections and [Register a project](/guides/register-a-project) for initial setup.
