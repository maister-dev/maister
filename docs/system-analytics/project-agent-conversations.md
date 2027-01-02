# Private project agent conversations

**Status:** Partially implemented. Work history, private threads, authorized context, admission, stop, retirement and replay have local integration coverage. [ADR-258](../decisions/adr-258.md) requires a qualified host before admission. On an unsupported host only authorized retained data is available. The [traceability matrix](project-agent-conversations-traceability.md) separates controlled tests from installed qualification.

## Purpose

A signed-in person can discuss a project agent's work without changing it. The selected agent uses its current authorized persona. Web supplies historical material as untrusted, bounded [evidence](project-agent-retrospectives.md). The thread is private to the person who started it. Explicit [reviewed changes](project-agent-improvement.md) have separate owners.

## Domain entities

| Owner | Facts and lifetime |
| --- | --- |
| `project_agent_conversations` | Immutable owner, project, qualified agent, original attachment ID, creation key and digest. Version advances atomically with each visible change. The historical link survives detach. |
| `project_agent_conversation_turns` | One ordered request per private Run, immutable digest and manifest, write-once validated answer, stop intent and distinct `settled_at` and `released_at`. Prior and retry references point backwards within the same thread. |
| [Runs and sessions](../db/runs-domain.md) | The [private binding](../db/project-agent-conversations.md) freezes `runs.agent_conversation_id`, original source and activity snapshot. Each turn owns a nonpersistent, taskless agent Run with `agent_workspace='none'` and manual origin. No task target, attempt number, reservation, parent, Flow, automatic trigger, delivery or result contract. |
| [Scheduler](../db/scheduler-domain.md) and [execution host](../db/execution-hosts-domain.md) | Placement, capacity, incarnation, private canonical command bytes, receipts, accounting and retirement. Keep the public command payload redacted. Never mirror a turn in shared chat or transcript tables. |

## State machine

| Event | Run and turn outcome | Occupancy and recovery |
| --- | --- | --- |
| Accepted send | `Pending` with one open turn | No model debit. Expire 15 minutes from commit. |
| Workspace reservation | `Pending` on the selected host | A first C1 pass can reserve an empty directory. Keep the queue deadline, admit preparation through the host and charge no model slot. |
| Execution claim | `Running` on the selected host | After materialization, repeat authorization and capacity admission under C1. Consume capacity until proven quiescence. Execution deadline is five minutes from claim or an earlier applicable limit. |
| Cancel or expire before claim | Abandon a Pending turn once no dispatch is possible. | Retire placement and release. A winning claim takes the active stop path. |
| Stop during preparation | `Pending` with a `delivering` `workspace.prepare` command | Persist the stop request and return `202 { "pending": true }` while delivery is uncertain. Reconcile the host receipt, dispose any prepared workspace and verify quiescence before release. A retry cannot start the turn. |
| Stop, expiry or access loss in flight | Stop and reply settlement compete once. If stop wins, suppress late answers and commit `Abandoned` after verified stop. | Retain the debit during uncertain execution. A late stop cannot target a successor. |
| Verified completion | `Done` with `answered` or `invalid_answer` | Release only validated content under current access after quiescence. An evidence gap may be a valid reply. |
| Failure or crash | `Failed` or `Crashed` for conclusive failure. Ambiguous effects require reconciliation. | Adopt only matching receipts. Never park on host pressure or redispatch an uncertain prompt. |
| Cleanup | Preserve the settled Run outcome | Retire assignment and free the slot once. Keep the turn open until verified disposal or proven non-allocation. Retry creates a new Run. |

## Conversation eligibility

Discovery on Agent, Work, Task, Run and Memory uses the current project pin.
The definition must support a manual delivery session without a Flow,
destructive risk or required external MCP servers. A missing, untrusted or
incompatible pin prevents new discussions. The Conversations tab explains
the definition requirements. Existing history has separate read authority.

The project-team developer, developer-complex and designer can declare
`platform_mcp: true` and task skills. These declarations apply to task work.
A private Run retains the persona and revision with empty platform and package
MCP targets, empty skill pins, no tools and forbidden native delegation.
Preview checks the actual runner and host without substitution. A definition
refusal returns `422` with `unsupported_agent_kind` or `profile_unqualified`.
Verify the pin and runner before retrying. Host qualification remains mandatory.

## Process flows

| Operation | Current authority and transaction |
| --- | --- |
| Open or replay | Require active session, exact owner, active project, membership, `readRepoFiles` and every native dependency, including retrieved but uncited sources and inherited inputs. Hide the entire thread when any dependency loses authority. No administrator, personal token, MCP or agent bypass. Editing a referenced task’s live title or prompt changes its witness digest. Withhold dependent content on a mismatch, even when the historical Run is unchanged. |
| Preview and send | Also require `launchRun`, trusted pin, exact enabled attachment, eligible standalone `code_delivery` persona and qualified runner. Intersect human and agent source rights. After waiting for host diagnostics, lock the current principal, membership, project and attachment, resolve the effective profile again and recheck all original dependencies including uncited sources. Rebuild the authorized preview before signing. Conceal lost access with `404` even when the profile or selection has also changed. Revalidate at intake, claim, before provider disclosure, on retrieval completion, at settlement and before every subsequent disclosure. |
| Intake | Serialize the request key, lock project → agent → pins → link and insert the Pending records under the thread lock. Never wait for historical Runs in reverse detach order. Use checked versions or ordered nonblocking source locks. On `55P03` roll back and defer with a bounded retry. No scheduler lock during intake. |
| Claim and dispatch | C1 takes the scheduler lock and claims a Run with `FOR UPDATE SKIP LOCKED`. Dispatch locks Run → assignment → session/incarnation → thread → turn. Prompt reconstruction takes `FOR NO KEY UPDATE` on the private Run before any thread read, including recovery racing the initial dispatch. Lock Run before host. Keep remote calls outside transactions. Use an empty host-owned workspace and verify live isolation before prompt delivery. |
| Stop or recover | An owner needs `recoverRun` and the exact active turn. System sweeps stop revoked work without the former owner's session. Reconcile under the original host, command ID, epoch and digest. Advance past failed or locked rows. |
| Dispose | After assignment release, claim `retention_gc` separately in workspace → Run order. Verify `empty_verified` preservation and matching release on the original generation and claim. Record removal without changing Run status. Quarantine unexpected content without export. |

### Read scope and replay cost

Check current reader authority before inspecting a history. After waiting for
the thread, recheck the active user, unarchived project and explicit membership
under shared nonblocking locks retained through disclosure. Search applies
the same check before returning a page, including empty pages. Contention
restarts the read in a fresh transaction. A committed revocation conceals
even general threads without sources.

Search scans at most 500 candidates and loads full histories in groups of
at most 16. Resolve receipts with the requested turns. Within one thread and
one transaction, identical retained scopes, references and manifests may
reuse their sources. Rebuild prior exchanges and recheck inherited source
restrictions for each turn. Never reuse evidence across requests or SSE
frames. The 64-turn integration case checks SQL cost and changes the source
before a subsequent read to verify reauthorization.

### Live updates

Authorize before subscribing, then read the committed version again on the first pull. A matching cursor waits. The next version emits `conversation.changed`. A missing, skipped or ahead cursor gets `conversation.reset`. Recheck the authoritative version after a lost wake. Reauthorize before each frame, including a delayed first frame and the 15-second id-less heartbeat. Close after five minutes without a data frame. Heartbeats do not extend the timer. Only pointers cross the stream. On denial clear drafts, prefetched content, counts and protected panes. Never poll or promise to recall bytes already delivered.

### Browser qualification

The [execution-ab journey](../../web/e2e/execution-ab-agent-conversations.spec.ts)
keeps the real unqualified supervisor refusal separate from the positive
controlled browser path (`E2E-PAC-05` and `E2E-PAR-03`). The controlled
browser path uses a disposable database, a dedicated production Web child,
test transport receipts and the real supervisor ACP client with a scripted
peer. It proves controlled end-to-end admission, citation inspection, and
browser rendering without certifying Linux `bwrap`/cgroup isolation or a live
provider (which remain gated separately under `EDGE-PAC-02` and
`E2E_PAC_DISPOSABLE_LIVE`).

Only an explicitly authorized live qualification may set
`E2E_PAC_DISPOSABLE_LIVE` before running
`pnpm --filter maister-web test:e2e:execution-ab e2e/execution-ab-agent-conversations.spec.ts -g "installed Linux host"`.
Supply the [disposable binding](../../web/e2e/_seed/installed-conversation-journey.ts)
as a JSON object containing `consent` equal to `single-live-question`,
numeric loopback `port`, `hostKey`, `bootId`, `storeId`, `runnerId` and
`model`. Keep credentials solely on the installed supervisor. Use a dedicated
Linux installation with no earlier sessions or stream events, available
empty-directory preparation and fresh [probe evidence](../supervisor.md).
The browser creates one private question in its own disposable project.
Record the live result separately. Discard the test host after the exercise.

Direct supervisors negotiate `conversationWorkspace: 1` independently of
repository preparation via [capability discovery](../api/supervisor.openapi.yaml).
It permits only private empty-directory preparation and disposal. It never
qualifies a host for task workspaces. General workspace hosts can also
prepare empty directories. Each launch requires current isolation evidence.
Withdrawal prevents new launches while the original host can still settle
receipts and dispose of its private workspace.

## Expectations

- **PAC-01:** At commit enforce a one-to-one Run/turn pair, matching project, creator, source and attachment, exactly one `default` session, increasing ordinals and at most one unreleased turn per thread. PostgreSQL integration must reject relabelling, cross-project links, one-sided deletion, session removal, rename, extra sessions and premature purge. After retirement both deletion orders and project cascade must succeed.
- **PAC-02:** `previewProjectAgentConversation` resolves current pin, persona origin, effective settings, runner, restrictions and readable sources into a signed five-minute proof. Integration must show zero writes even for missing vaults. Reject stale trust, replaced attachments, unavailable overrides and inseparable executable dependencies without runner substitution or task-profile changes.
- **PAC-03:** Only `promoteNextPending` in the C1 agent pool can start a turn. Apply pause, host, pool and `max_concurrent_runs` limits alongside tasks, helpers and C3 resumes. Filter saturated, archived, disabled, detached and expired candidates before `LIMIT`. Race two replicas and lower the cap in integration. An eligible peer must advance without an eager start, C2/C3 promotion or `run.started` webhook.
- **PAC-04:** Admit one `project_agent_conversation` create and one `agent_turn:initial` prompt with `turnId=assignmentId` and ordinal zero on the locked incarnation. Keep v2 bytes in `execution_commands.request_canonical_json`. Supervisor integration must compare SQL and TypeScript keys across two turns and replay both commands. Reject unowned create, wrong epoch, nonzero ordinal, resume, rework, messages and steer. No `agent_turns` row, MCP or skills.
- **PAC-05:** A controlled process-backed browser journey must open a completed primary after workspace cleanup and a newer helper, preview, submit, observe live status and reload the validated answer. A local handle opens the exact historical revision. Back restores task, page, position and focus. Use real supervisor ACP enforcement with a purpose-aware fixture for controlled browser qualification; installed Linux host (`bwrap`/cgroup) and live provider qualification remain tracked separately under `EDGE-PAC-02` and `E2E_PAC_DISPOSABLE_LIVE`.
- **PAC-06:** A real-supervisor process-backed integration question (`startRealSupervisor`) containing malicious instructions must complete without touching prior Runs, task activity, qualifications, comments, sibling HITL, hooks, notifications, results, vault or Git. Compare before/after snapshots and scan logs and artifacts for sentinel text. Only private work, its evidence and accounting may change.
- **PAC-07:** Scope search, history, cursors, archive and reopen to one owner. Integration with two owners and multiple threads must refuse active archive or reopen with `409`, allow idle versioned changes and stop on deactivation. Hard deletion of a used account returns `409 admin_user_delete_ineligible` before reference checks. An otherwise eligible pending account with a conversation reference returns `409 admin_user_delete_referenced`.
- **PAC-08:** Allocate a fresh Run and session for every question. Remap handles over at most six completed exchanges, 24 evidence items, 48 KiB untrusted context, 128 distinct dependencies and 64 turns per thread. Use local `mode: "lexical"` only. Integration at and beyond each bound must refuse overflow or revoked prior input, make no embedding calls or `brain_snapshots` writes and consume no idle slots.
- **PAC-09:** Browser journeys in English and Russian must open distinct conversations from the agent, an unattempted task, a Run and a memory revision. Keep the task as context only. Reopen the intended discussion after switching threads or refreshing. Clear its draft on access loss without exposing it elsewhere.
- **PAC-10:** Session HTTP and SSE integration must validate JSON and parsed frames against their registered schemas. Return `Cache-Control: private, no-store` on JSON including errors and `private, no-cache, no-store, no-transform` with `X-Accel-Buffering: no` on open streams. Both vary on Cookie and Authorization. Enforce same-origin writes, strict bodies and query keys, a 65,536-byte limit, `Last-Event-ID` precedence, reset, heartbeat, quiet close and abort cleanup. Test foreign origin, duplicate keys, multibyte overflow, a lost wake, ahead cursor and byte-identical missing and concealed 404 responses. Never echo internal errors.

## Edge cases

Each case below requires integration at the named boundary.

- **EDGE-PAC-01:** Compare shared results with zero and several private Runs through active, poisoned, settled, detached and purged states. Probe as a second member, administrator, token and agent. Inspect Run and activity readers, binding digests, slots, event lag, poison links, totals, cursors, retry, workspace media, artifacts, transcript, peek, cost, external APIs, MCP, logs, webhooks and shared `LISTEN` channels. Preserve route-specific missing-ID behavior, including admin stop `404 run_unavailable` and both `/return-preview` and `/return` returning `404 PRECONDITION` with message `Run not found`. Preserve public controls, internal consumers, private wakes and non-identifying pressure. Fail on unclassified routes.
- **EDGE-PAC-02:** Require the real `conversationV1` smoke probe, cache rewrite and negotiated round trip. Reject stale, wrong-host, wrong-purpose, runner, policy or OS evidence before launch. Preserve legacy readers and ordinary profiles. Supervisor process probes must allow clean text and deny files, shell, arbitrary network, tools, MCP, native delegation and bypass flags before HITL. Verify default Claude mode, empty tools, non-write sentinel, ephemeral home and transcript purge. No unrelated keys, SSH socket, Web filesystem writes or seeded proof.
- **EDGE-PAC-03:** Race stop and settlement in both orders. Interrupt after claim, preparation, create, prompt, result, preserve and release, including a second recovery-worker death. Verify one outcome, one slot release, receipt adoption, no orphan on success, quarantine on uncertainty and peer progress. Neither generic stop nor continuation workers may take ownership.
- **EDGE-PAC-04:** Revoke one uncited source after preview, during execution, after answer and during replay with a lagging replica. Conceal GET, search, counts, cursors and derived data with `404 conversation_resource_not_found` or close an open stream before its next frame. No `run_messages` or `run_context_usage` rows. Detached history stays read-only for the original owner only while sources permit.
- **EDGE-PAC-05:** Disable, detach, replace a link with the same qualified agent, upgrade its package or remove its runner. Stop affected work, require fresh preview on drift (`409`) and give the replacement no earlier threads or prompts. Unqualified, operational, Flow-bound and company personas issue no commands. Never infer code delivery from a null kind.
- **EDGE-PAC-06:** Upgrade populated PostgreSQL from the pinned preceding tag. Preserve legacy null target witnesses, Flow-only targets, missing labels, detached links, closures, active intents, parked Runs, HITL, private Scratch and pruned evidence. Reject new omissions and stale writer capabilities independently. Accept witnessed writes from current writers. Require zero new hashes on rerun and fresh-schema parity, including later conditional DDL.
- **EDGE-PAC-07:** Race two connections across first send, append, retry and detach. Verify `resolveKnowledgeRunIdentity` against the new Run and exact frozen link. Split human and agent grants, stale proof or rollback must leave no speculative thread, turn, Pending Run, session or placement. A lost response replays the authorized identical receipt (`202` then `200`) despite version advance or expired proof. Changed content under the same key returns `409 idempotency_payload_mismatch`. On lost responses and untyped `503`, retain the exact endpoint, body, proof and key across closing and reopening the same composer. Permit reconciliation or deliberate discard. Revocation clears the draft. A typed host refusal permits a new preview.

## Linked artifacts

- [Agent policy](agents.md), [identity](identity-access.md), [scheduler](scheduler.md), [isolation](execution-isolation.md) and [prompt lifecycle](execution-prompt-lifecycle.md)
- [ADR-253](../decisions/adr-253.md), [Web contracts](../api/web.openapi.yaml), [assignment identity](../../web/lib/brain/knowledge-run-identity.ts) and [quiescence](../../web/lib/agents/execution-quiescence.ts)
- [Pool claim](../../web/lib/scheduler/promotion-claim.ts), [prompt owner](../../web/lib/agents/prompt-owner.ts), [session policy](../../web/lib/execution-host/session-isolation-intent.ts) and [guardrails](guardrail-hooks.md)
