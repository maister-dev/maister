---
title: "Troubleshooting"
description: "Diagnose launch, workspace, agent runtime, evidence, and promotion failures without hiding the root cause."
---

Start on the Run page and record the Run ID, active node, attempt, and reported
error code together. Fix the stated precondition before retrying.

## Run stays Pending

Check the queue reason and instance concurrency budgets. Pending work starts
once a compatible slot opens. When the configured runner fails readiness checks,
fix its diagnostics; raising concurrency will not unblock the launch.

## Launch fails before agent work

Verify that the parent repository is clean, the target branch exists, no other
Run owns the Run branch, and the worktree path is free. Check that the selected
Flow revision and runner still exist and remain trusted.

## A workspace integrity check reached a limit

Open the Run's integrity details. Identify the stage, the affected workspace,
and the first limit reached. The byte count measures what the scan read before
stopping. Measure the full working copy before changing the size limit. For an
entry limit, inspect generated and ignored files. For a timeout, check disk and
Git performance on the execution host.

A global administrator can adjust limits in **Settings → Workspace integrity
checks**. Other users can give the administrator the Run ID and its
measurements.

| Setting | Built-in default | Allowed range | Web service environment variable |
| --- | ---: | ---: | --- |
| Total size (MiB) | 1,024 | 1–8,192 | `MAISTER_WORKSPACE_INTEGRITY_MAX_SIZE_MIB` |
| Duration (seconds) | 120 | 1–240 | `MAISTER_WORKSPACE_INTEGRITY_MAX_DURATION_SECONDS` |
| Filesystem entries | 100,000 | 1–500,000 | `MAISTER_WORKSPACE_INTEGRITY_MAX_ENTRIES` |

Each saved field takes effect on the next check. Resetting a field restores its
web environment value, or the built-in default when unset. A separate fixed
1 MiB limit applies to Git's `config.worktree` file. If that file exceeds 1 MiB,
ask the repository operator to inspect the Git configuration.

## Agent runtime is unavailable

Open platform runner settings and read the readiness reason codes. On the
supervisor host, verify that the adapter binary is installed, the service
account holds valid credentials, and every configured `env:NAME` reference
resolves. MAIster never substitutes another runtime.

## A saved answer has not resumed the Run

Read the saved choice and delivery status on the human-in-the-loop request card.
Use the identical-answer retry action when offered; never submit a different
choice to clear the wait. A session-ended error requires the recovery or
relaunch action shown in the UI. See
[saved answers and delivery](/guides/human-in-the-loop).

## A Run is Crashed

Inspect the failure classification, failed node, and retained work. **Recover**
re-enters the eligible execution path; in a Flow, it resumes graph execution so
one finished agent turn never counts as completing the whole Flow. A node
without a resumable session may require the author's `retry_safe` declaration
before MAIster repeats it. Follow the refusal message and avoid repeating a
command that has side effects.

Use the [Git panel](/guides/run-git) to save or publish useful work, or to
reattach a missing worktree before an eligible recovery. Reattach restores the
files alone and does not resume execution.

After a confirmed supervisor restart, MAIster can resume an interrupted coding
or judge step in a top-level project Flow if the supervisor can restore the
agent session. Inspect the existing Run before starting another attempt. If
recovery needs your input, use the action on that Run page. A Flow in **Failed**
may offer
[Restart this node](/product-tour/run-history-and-workbench#retry-a-failed-flow-step)
with a choice of worktree state.

## Recover staged work after worktree cleanup

Before archive, drop, or automatic cleanup removes a worktree, MAIster preserves
its changes. This includes orphan worktrees once MAIster verifies their
ownership. When someone or an agent stages a file in the Git index and later
edits or deletes it, MAIster saves the index before capturing the working-tree
snapshot. A preservation failure aborts removal.

MAIster stores the staged version in the second parent of a local
`refs/maister/rescue/<runId>/<n>` reference and logs its name in the web service
`rescueRef` field. For an orphan worktree, MAIster stores the working-tree
snapshot on a `maister/orphan/...` branch; that snapshot excludes the earlier
staged version of the file.

On the execution host, open the project's parent repository and list retained
refs:

```bash
git for-each-ref --format='%(refname)' refs/maister/rescue/ refs/heads/maister/orphan/
```

Match the Run ID and read the staged file without changing your checkout.
Replace `<runId>`, `<n>`, and `path/to/file` with the actual values:

```bash
git show 'refs/maister/rescue/<runId>/<n>^2:path/to/file'
```

Use [Reattach](/guides/run-git#5-restore-a-removed-worktree) when the Run still
exists and you need its working tree back. Reattach restores the working tree
and leaves the preserved index in its rescue ref. Rescue refs live on the local
repository alone and provide no remote backup.

## Transcript or status stops advancing

Check both the Run connection indicator and execution-host health. A connected
browser does not prove that host events and derived Run views have caught up.
Inspect web and supervisor logs for stalled delivery, worker failures, or lag.
Brief subscriber pauses under load catch up from durable events; never delete
runtime state to force a refresh. See
[Execution hosts](/operations/execution-hosts).

## Evidence is missing or stale

Open the responsible node attempt. **Missing** means the declared producer
delivered no artifact. **Stale** means the workspace changed afterward. Rerun
the producer or required check against the current code; never upload a
placeholder or mark it ready by hand.

## Promotion fails

For pull requests, verify provider authentication, remote permissions, and
`git push` credentials in the web service environment. For local merge, confirm
the target repository is clean. A merge conflict requires manual resolution
followed by fresh evidence for the resolved code.

## Collect before escalation

Include the Run ID, node and attempt IDs, error code, relevant structured logs,
runner readiness result, and the exact operation that failed. Strip tokens,
credentials, repository secrets, and private source code before sharing a
report.
