---
title: "Compare Runs in Evaluation Lab"
description: "Launch controlled variants, freeze evidence snapshots, run objective checks and AI judges, and record a human verdict."
---

Evaluation Lab compares multiple Runs of the same task. Use it to answer
concrete process questions: which Flow produced the better implementation,
whether a different coding agent or model raises quality, and whether the gain
justifies extra tokens and wall-clock time.

## Prerequisites

- A project and one task shared by all compared Runs.
- At least two existing Runs, or one or more launch recipes for controlled
  participants.
- A compatible evaluation method and trusted judge agents if your Study uses AI
  judges.

## Create a Study

Open **Project → Evaluations** and create a Study for one task. Add participants
in two modes:

- **Observed**: select an existing Run for retrospective comparison.
- **Launched**: define an immutable recipe and let the Study launch new Runs
  under controlled settings.

A recipe records the pinned Flow revision, optional package pin, slot-keyed
runner or model selection, capability overlay, execution policy, inputs, and
replicate count. Preflight checks compatibility, trust, runner availability,
required artifacts, and verifies that each requested axis threads into the
launch.

## Design useful variants

Change one major variable at a time when you need a clear causal answer:

| Question | Variants |
| --- | --- |
| Which coding agent works better? | Same Flow and task, different runner adapters. |
| Which model gives the best price/quality ratio? | Same adapter, Flow, and capabilities, different model profiles. |
| Does a richer process help? | Same task and comparable models, different Flow revisions. |
| Does extra tooling help? | Same runner and Flow, different MCP and skill overlays. |
| Is recursion worthwhile? | Flat agent, externalized context, depth-1 orchestrator, and depth-2 recursive harness. |

Add replicates if model variance could outweigh the expected difference. One Run
can expose a defect, while multiple replicates establish a stable ranking.

## What the Study freezes

Starting an evaluation seals the participant list and bounded evidence
snapshots. Participants added later stay out of an active execution. MAIster
also snapshots the evaluation method, judge panel, active policy, and candidate
evidence, so later catalog edits never rewrite the meaning of an old score.

Evidence snapshots can include diffs, test and lint reports, judgments,
structured result objects, Run-tree metrics, duration, and token usage.
Unavailable evidence stays marked unavailable; MAIster never turns missing data
into zero.

## Evaluation methods

One evaluation can combine several scoring components:

| Component | Purpose |
| --- | --- |
| Objective check | Reads recorded facts and computes a metric or pass/fail result without calling a model. |
| Scalar judge | Scores each blinded participant against declared criteria. |
| Pairwise tournament | Presents every unordered participant pair to judges and ranks wins and ties. |
| Judge panel | Fans out independent package-defined judge agents and surfaces disagreements or missing quorum. |
| Human review | Resolves disagreements, insufficient evidence, or a consequential final choice. |

Judges evaluate blinded candidates and see only the evidence permitted by the
method. AI judgments serve as advice. Only a person records the conclusive Study
verdict, corrects it with a superseding verdict, or standardizes a winning
recipe.

## Read the result

Assess each participant across four dimensions:

1. **Correctness and evidence**: required checks, artifact freshness, diff, and
   promotion readiness.
2. **Quality judgment**: criterion scores, pairwise outcomes, judge agreement,
   and supporting rationale.
3. **Execution behavior**: retries, rework, crashes, child Runs, and human wait
   time.
4. **Economics**: input, output, cache-read, and cache-creation tokens; elapsed
   time; runner and model attribution; resume overhead; and budget events.

Lower cost proves nothing about quality. Read cost alongside evidence and
verdicts. A cheaper variant can fit routine tasks as the default, while a
stronger model stays right for high-complexity work.

## Compare recursive work

For orchestrated Runs, objective checks can measure child Run count, invalid
result count, result collection and consumption ratios, rework, crashes, tree
tokens, tree wall-clock time, and promotion readiness. Those numbers show how
well a recursive harness used its child Runs; a judge or person still decides
whether the trade-off paid off.

## Standardize a winner

After a conclusive human verdict, a project member can standardize an eligible
launched recipe for a project slot. MAIster runs preflight again at confirmation
and appends an audit revision. Rollback appends another revision without
rewriting history.

Standardizing a recipe leaves Run statuses unchanged and performs no promotion.
Code promotion remains a separate human-governed step.

## Failure signals

- **Preflight refusal**: fix the named compatibility, trust, artifact, or runner
  issue before launching the batch.
- **Partial evaluation**: one or more objective checks, pairs, or judge attempts
  produced insufficient valid evidence.
- **Review required**: judges disagreed or failed to reach quorum.
- **Inconclusive verdict**: available evidence supports no clear winner; keep
  the inconclusive result without forcing a ranking.

## Related guides

- [Tasks and Runs](/product-tour/tasks-and-runs)
- [Flow Studio and package forks](/studio/flow-studio-and-packages)
- [Costs and execution budgets](/operations/costs-and-budgets)
- [Evidence, review, and rework](/guides/review-rework-and-takeover)
