---
title: "Evidence, readiness, and review"
description: "Use current check results and human review to decide when a Run is ready to ship."
---

An agent finishing its work only tells you the step stopped running. Readiness
is a decision backed by the checks, files, and human reviews your workflow
requires.

## Kinds of evidence

A workflow can require shell command outputs, test reports, changed files,
structured agent results, external CI checks, or human approvals. Each piece of
evidence tracks its ID, producing step, status, and whether it still matches
the latest code in the working copy.

## Readiness states

| State | What it means |
| --- | --- |
| Ready | All required checks and outputs exist, match the latest code, and passed. |
| Blocked | A required check failed or a required human decision is still open. |
| Stale | Evidence comes from an older state of the working copy. |
| Missing | A required file or output was not produced. |

Never fill in a missing required output with a placeholder report. Fix the step
that produces it or rerun the check.

## Review

Review puts the code diff, check evidence, Run history, and earlier rework
notes in one screen. A reviewer can approve the result, send the Run back to
the agent for rework, or take over the working copy for local edits. Each
rework cycle adds a fresh attempt while keeping earlier evidence on record.

## Delivery rule

Code delivery (promotion) passes through one readiness check. An agent
finishing a step never merges code on its own. Your team still picks the target
branch and delivery method (pull request, published branch, or local merge).
