# Project agent retrospective evidence

**Status:** Implemented with local controlled evidence. [Packet construction](../../web/lib/agent-conversations/evidence.ts) and [selection](../../web/lib/agent-conversations/reflection.ts) resolve exact work and citation authority. See the [traceability matrix](project-agent-conversations-traceability.md) for browser and installed qualification.

## Purpose

Explain a particular [work history](project-agent-work-history.md) event or compare selected tasks on request. Separate observed events, recorded reasons, retrospective interpretation and missing evidence. The [private conversation](project-agent-conversations.md) supplies the current agent and authority. No original worktree or private model reasoning is required.

## Domain entities

The [launch witness](../db/task-launch-domain.md), [Run and sessions](../db/runs-domain.md), [human decisions](../db/hitl-domain.md), [retained artifacts](../db/artifacts-domain.md) and [knowledge revisions](../db/brain-domain.md) remain authoritative. A turn manifest freezes references and restrictions, including uncited inputs. An opaque local handle such as `E1` resolves only within that turn to a native key, project, task or Run, exact revision or sequence range, digest, recorded time and any truncation.

## State machine

| Stage | Required transition | If proof fails |
| --- | --- | --- |
| Selection | Verify task, stamped primary, original agent and dated closure, even after reopening. Settled work can instead select a proven participant without implying acceptance. | Reject a mismatched parent. A task without attempts offers context only. Never steer a live Run. |
| Preview | Resolve native access and freeze the explicit selection. Return `profileComparisons` by task and Run before sending. Compare the retained definition digest, instruction digest, runner and model with the current profile. Bind the comparisons to the proof. | Show `same`, `changed` or `unknown` independently per field. Use `unknown` for missing witnesses. An empty array means there was no Run to compare. Omit raw instructions and digests from the comparison. |
| Dispatch | Recheck user and execution principal, exact selection and all dependencies. Pass delimited data with local handles. | Require a fresh preview on drift. Refuse overflow before execution. |
| Settlement | Validate `AnswerV1` and reauthorize every dependency. | Withhold unsupported content as `invalid_answer`. An honest limitation alone can be valid. |
| Inspection | Resolve a cited handle at its original revision and range under current grants. | Conceal the whole derivative on access loss or unverifiable lineage. Never substitute the latest head. |

## Process flows

| Source | Permitted conclusion | Boundary |
| --- | --- | --- |
| `taskLaunchInputForRun` and retained profile | Original input, persona origin, selected capabilities, package pin, model and runner where witnessed | Label later clarifications and settings changes. A digest proves identity only. Separate configured, dispatched and provider-confirmed values. |
| Structured result and checks | Exact validity, revision, accepted hash and observed verification | Distinguish a reported command from an observed check and a superseded result from an accepted revision. |
| Decisions, human answers and review | Attributed public rationale, anchored feedback, later return and correction | Start at `readAuthorizedTaskEvidence` and recheck each source. Use feedback packets only with genuine gate evidence. |
| Transcript, tools and Git | Public message ranges, safe tool outcomes, retained changes, artifact revisions, publication and merge receipts | Omit thoughts, arguments, secrets and unrestricted logs. A request cannot prove success. A reported commit cannot prove merge or deployment. |
| Memory | Show the [evidence level](project-agent-improvement.md#evidence-of-later-use) for each revision at the relevant time | A later approval cannot explain an earlier decision. Avoid causal claims based on timing. |

For a [settled Run](../../web/lib/agent-conversations/work-reference.ts), require a terminal status, recorded end time, the original attachment and a primary, explicit auxiliary, specialist or carrier witness. Recheck the entire predecessor chain and the specialist's exact input revision. A later assignment cannot upgrade a participant to primary.

For [returned work](../../web/lib/agent-conversations/return-evidence.ts), use the retained launch context and verify the predecessor result revision and digest. Check the first four feedback references against their original project, task or review Run, ID, timestamp and canonical digest. Record a gap on changed or missing feedback. Never reconstruct an open review gate or copy a newer comment. Losing a previously cited source invalidates dependent history. Only a verified continuation receipt supports a same-PR publication claim.

[Transcript evidence](../../web/lib/agent-conversations/retrospective-evidence.ts) selects the last four retained public assistant or tool records. Replay resolves the original message IDs and sequences. Tool evidence gives only an allowed kind and normalized status. A nonterminal status leaves the outcome unconfirmed. The human can inspect the native message anchor. The packet excludes arguments, raw tool output and private reasoning.

[Artifact evidence](../../web/lib/agent-conversations/artifact-evidence.ts) checks up to three current Run-retained diffs, commit sets or files. A complete inline diff of up to 64 KiB requires a matching SHA-256 before excerpting. Git ranges require full commit hashes. For an execution object, reauthorize the owning Run and exact object, verify the hash and cite generation metadata only. Mark missing bytes explicitly. These reads need no original workspace, provider request or execution host connection.

For each send allow a nonblank question of up to 4,000 Unicode code points, 24 evidence items, 2,000 code points per excerpt and 48 KiB of serialized untrusted context. Reserve space for required instructions and the answer. Mark truncated excerpts. Never silently drop a required anchor. Limit serialized answers to 16 KiB UTF-8.

[Work selection](../../web/lib/agent-conversations/work-packet.ts) preserves each selected Run's execution witnesses, closure, delivery, result, reviews, corrections, human answers, decisions and memory evidence. Within a comparison, first collapse identical reviews from the same author and Run. When the automatically collected records exceed the budget, give the remaining space to checks, diffs, commits, configuration, task text, instructions, other artifacts, transcript and tool records, in that order. Retain original citation order and all source restrictions. Mark affected execution witnesses with `evidenceSubset: true` in the manifest and show `evidence_subset` in preview and history. Replay uses the original selection, including older manifests without the marker. Refuse an oversized mandatory selection or final context, including explicit references, prior exchanges, aliases and the question.

Each fact and recorded reason quotes text within every cited excerpt or selected Unicode span. For a human answer, only the separately recorded reason can support a rationale. A question on the same record cannot. The [validator](../../web/lib/agent-conversations/answer.ts) checks the digest of the exact redacted text. A separate digest binds the identity, provenance, range, author and limitations. Interpretations and improvement suggestions need evidence and explicit labels. A general clarification may stand alone. A reviewer can still disagree with a supported interpretation.

## Expectations

- **PAE-01:** Assemble the exact historical packet with `taskLaunchInputForRun`, `retainedProjectAgentProfile`, the retained result and authorized decisions. Integration after reassignment, prompt edit, package upgrade and cleanup must retain original facts, refuse mismatched task/Run anchors and distinguish an unrecorded actor from denied access.
- **PAE-02:** Validate sections, handle membership, revision, claim class and span before displaying any answer. Integration must accept a supported fact, gap and interpretation together. Reject invented handles, unsupported claims, private thoughts, arbitrary paths, raw URLs and Markdown links without streaming fragments or issuing a repair Run.
- **PAE-03:** Resolve authorized decisions, transcript excerpts, redacted outcomes, retained diffs, delivery and memory revisions after workspace cleanup with the original host offline. Integration must distinguish superseded data and unavailable bytes. Use recorded object ownership, never an implicit checkout, provider query or synthetic gate.
- **PAE-04:** In the browser show Available, Injected, Consulted and Applied separately alongside model changes, missing rationale and contradictory reviews. Open the exact `/work/runs/{runId}/decisions/{evidenceId}` where supported. A missing reason must remain missing.
- **PAR-01:** Freeze the explicit selection and `selectionDigest` across paging, timezone boundaries and reassignment. Integration must accept up to ten tasks, twenty distinct Runs, a half-open UTC window of 90 days and the packet byte limit. Exceeding any bound returns `422`. A concurrent edit cannot silently change the set. Show safe exclusions without hidden counts.
- **PAR-02:** Compare concrete findings in one turn, deduplicate repeated comments and attempts, align feedback with effective revisions and cite every supporting task. Integration with three completed primaries, retained transcript, two supporting reviews, a contrary review and duplicates must fit the bounded selection and surface the contrary case. Every substantive answer, including facts or rationale alone, must cite all available selected reviews, corrections, decisions and human answers. A gap alone is valid. With fewer than two independent supporting tasks report no demonstrated recurrence.
- **PAR-03:** A process-backed journey in English and Russian must inspect three tasks, compare feedback with a later revision, reject an overgeneralization and optionally open a reviewed draft. Verify a partial selection and keyboard return to filtered Work. Require one requested turn, zero scheduled or autonomous follow-ups and no private telemetry.

## Edge cases

- **EDGE-PAR-01:** Revoke one of three sources during comparison, after settlement and before approval. Integration must conceal the whole thread, selection, preview and exported derivatives on owner and reviewer paths. Close SSE and refuse retries, export or approval before effect. Access denial (`404`) takes precedence over stale proof (`409`). A new selection needs explicit preview. Do not disclose titles, counts, prompts, summaries or citations from the invalidated comparison.

## Linked artifacts

- [Review comments](review-comments.md), [knowledge workspace](shared-knowledge-workspace.md), [event plane](execution-event-plane.md), [runtime objects](execution-runtime-objects.md) and [ADR-258](../decisions/adr-258.md)
- [Launch input](../../web/lib/tasks/launch-execution-input.ts), [profile](../../web/lib/agents/project-instance-profile.ts), [result view](../../web/lib/run-results/retained-result-view.ts) and [decisions](../../web/lib/knowledge-learning/decision-history.ts)
- [Memory disclosure](../../web/lib/brain/injected-memory-read.ts) and [retained object access](../../web/lib/execution-host/runtime-object-access.ts)
