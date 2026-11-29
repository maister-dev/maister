---
title: "Flows, nodes, and Runs"
description: "How versioned workflow packages become tracked Run attempts in isolated Git working copies."
---

A **Flow** is a versioned graph of steps that defines how a team delivers work.
A **Run** is one execution of a pinned Flow revision for a single task or
scratch session.

## Flow packages

Each package lives in a Git repository with a version tag and a `flow.yaml`
file. When you install a package, MAIster records the exact Git commit behind
that tag, so moving a tag upstream never mutates an active Run. Any package
containing scripts, hooks, or other executable content stays blocked until a
global administrator approves trust for that version.

## What nodes do

Nodes in a workflow graph handle distinct kinds of work:

- coding or analysis through an ACP agent session;
- shell commands and automated checks;
- human input forms and code reviews;
- conditional routing and bounded rework loops;
- orchestration or multi-agent consensus across child Runs;
- delivery readiness checks.

Every workflow must declare named nodes and valid transitions. Rework loops
have a hard maximum count, and MAIster rejects invalid graphs before any step
starts.

## Life of a Run

When you launch a task, MAIster creates a Run, picks the target branch, sets up
an isolated Git working copy, and starts the first node. Each node execution
records its own attempt. Retries and operator restarts append fresh attempts
rather than overwriting earlier ones.

Open the Run page to track live status, current owner, events, logs, code
diffs, check results, and any questions waiting for a teammate.

## Queues and concurrency caps

MAIster applies separate concurrency limits to delivery Runs and standalone
platform agents. If all slots are busy, a valid launch waits in `Pending` until
a slot opens. `Pending` is normal queueing, not an error; the interface shows
why the Run is waiting and starts it once capacity clears.
