---
title: "Diagnose and restart a configured stand"
description: "Assign stand maintenance to a specialist, approve one systemd restart, and verify independent health evidence."
---

## Prepare the stand and specialists

You need MAIster engine 3.12.0 or newer, a Ready Claude ACP runner, and a Linux stand running the MAIster stand helper. The operator configures target identity, mTLS peers, exact `systemd` service and scope, permitted actions, an independent health probe, and the exact runbook revision. Keep credentials in server service configuration.

1. [Install and trust the reviewed `stand-operations` package revision](/guides/package-sources-and-versions). Verify that the resolved commit matches the approved package pin.
2. In **Settings → Company specialists and coordinators**, bind `stand-operations:coordinator` and `stand-operations:diagnostic` to that reviewed revision and a Ready runner. Bind `stand-maintenance` as a workspace-free, result-only company Flow, and assign an authorized user to its `operator` role.
3. Grant the diagnostic specialist current read access to the assignment, target, logs, and runbook. Grant the coordinator permissions to delegate work, accept child results, and request the configured restart. Both requester and operator need their own current grants. The **Assisted** execution policy can admit scoped tools while keeping the human gate and exact restart approval.

## Submit and verify an assignment

1. Open **Work → Specialist assignments**, choose the coordinator and target component, and describe the symptom and expected result. Company assignments need no project.
2. Track progress through **Working context** and **Execution and delegated work**. If the specialist asks a question, answer in **Inbox** so your reply stays tied to the assignment.
3. In **Stand operations**, verify the component, operation ID, and intent digest. Enter a reason and choose **Approve this restart**. Continue the Flow's authorization step in **Inbox**. Operation approval and the Flow step response are two separate actions.
4. Check **Effect receipts** and **Verification receipts**. A successful restart produces an applied receipt for the original operation and a separate healthy probe receipt. Open the result and choose **Accept verified outcome** once the evidence satisfies the requested checks.
5. If the result contains a knowledge draft, choose **Submit retained knowledge drafts**. Review the proposal and its evidence in [Knowledge](/guides/company-brain). Assignment acceptance, publication, and factual confirmation each have their own controls.

## Schedule read-only health checks

In **Settings → Company specialists and coordinators**, pick a reviewed `stand-operations:inspector` binding and an allowed component. Enter the cron expression, time zone, and recurring request, then turn on the schedule. The specialist runs the component's configured health probe. A healthy result with no changes stays in assignment history; repeated failed probes update one incident.

When target configuration changes, turn off the old schedule and create a reviewed appointment.

## Recover an uncertain effect

If the coordinator stops before dispatching the restart, a user with current recovery access can choose **Recover** on the assignment. MAIster verifies that the earlier session has stopped, then resumes the same Run while keeping its operation intent and earlier accepted work.

If a restart response drops, open the original operation and choose **Check the original receipt**. Its effect can stay unknown and keep the resource held. An authorized operator can check current service state, leave the hold in place, or approve a separate recovery assignment when eligible. A successor operation needs a new exact approval. Once an applied receipt appears, choose **Run health check** to gather independent evidence.
