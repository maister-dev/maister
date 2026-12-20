# External agents and schedules

**Status:** Implemented M1 and M2 (EXAS-01–08). See M1, M2 in the [external operations contract](external-operations.md).

## Purpose

Manage effective project agents and user-configured schedules without exposing platform maintenance jobs or interactive credentials.

## Domain entities

[Binding revisions](../db/agents-domain.md) fence settings and rule changes. [Occurrence attempts](../db/scheduler-domain.md) preserve outcomes independently of live schedules.

## State machine

The lifecycle below tracks an external agent binding or schedule mutation from preview through reservation, admission, and observation.

```mermaid
stateDiagram-v2
    [*] --> Previewed
    Previewed --> Reserved
    Reserved --> Admitted
    Admitted --> Observed
    Previewed --> Refused
    Observed --> [*]
    Refused --> [*]
```

## Process flows

The request flow below shows how configuration reads, previews, revision checks, occurrence claims, and attempt reporting compose.

```mermaid
flowchart LR
    A["Read effective configuration"] --> B["Preview native admission"] --> C["Check current revision"] --> D["Claim occurrence"] --> E["Report attempt and Run"]
```

A stale preview requires another review. A committed reservation survives caller disconnect and reconciles its own occurrence stamp. Display the actual failure even on HTTP success.

## Catalog access

Use explicit `agents:read` with a P, U or S credential. Users also need current `readRepoFiles`. The project pin determines the effective definition. Each cursor belongs to a credential and visible catalog revision. Missing and inaccessible definitions share the same response. Runtime readiness is a point-in-time observation and reserves no capacity. Agent evidence retains the token recipient for disclosure checks.

### Binding changes (Implemented)

A P or U token needs exact `agents:configure` and current `editSettings`. Preview the entire proposed mutation. The resulting digest covers the credential, target, definition, input, installation, immutable link identity, link and schedule revisions, pending attempts, active Runs and related links. The preview reports counts only. A change to that basis invalidates the proposal. The write transaction acquires the same locks as Web and binds its receipt to the native link ID. Detach revokes the live agent tokens and removes its schedules. Historical attempts survive. A configuration update replaces only the public fields and preserves hidden values. A runner deletion invalidates the link revision even when the foreign key is cleared implicitly.

### Agent launch (Implemented)

P and U callers need explicit `agents:launch` with `launchRun`. The catalog, preflight, allocation and dispatch compare the current installation, link and schedule revisions, definition, configuration and resolved runner. An unavailable host changes readiness independently of runner identity. A standalone launch uses only declared non-secret inputs. A per-integration key serializes allocation outside the transaction. The operation, audit and native Run commit together, before dispatch. A queued receipt confirms admission. The caller needs `runs:read` to see execution state. Inspect the result separately.

Task-bound launches also require `runs:launch`. Pass `intent: automatic` and `schemaVersion` 1 for direct placement or 2 for versioned placement. The task owner validates qualification, revisions and settings under token authority. The receipt points to the native intent or source request. Edits require `tasks:update` and a separate reviewed task update. Protected selections return `open_web`. Standalone Flow carriers and worktrees requiring unmanaged local Git preparation also require Web review. Native dispatch rechecks authority, including Flow intents and the selected runner snapshot.

### Attempt history and retry (Implemented)

Use `agent_attempts` with `agents:read` and `runs:read`. The cursor binds the caller, project, definition and read window. Check activity access and per-Run disclosure on every page. A queue position is a snapshot. Read process outcome, result validity and authorized pending questions independently. Stop, discard and operator messages resolve the visible Run project for global PATs and retain the native owner and attempt guards.

For eligible pre-work failures submit `attemptId` and `retrySelector` with `runs:recover` and `agents:launch` in addition to read access. Task targets require `runs:launch`. Interactive task retry requires Web review. The qualified request UUID separates tokens, while the native intent records the user and serializes competing attempts for one source. The worker rechecks the originating grant before allocation and dispatch.

### One-time schedules (Implemented)

A P or U caller with `schedules:read` and board access can list schedules, read one and inspect its dispatch history. Use `schedules:manage` for preview, create, reschedule, rearm and cancellation, and `schedules:trigger` for immediate dispatch. Writes require current `manageSchedules` and `launchRun`. Preserve the Web launch request on edits and check `launchUnattended` when required. Compare `targetRevision` to the current task revision at edit time. The scheduled owner resolves the current task input again at dispatch.

Supply an absolute `at` instant and a timezone. The native calculator retains the earlier or later occurrence across a clock change. Mutation replay binds the quoted ETag and the selection to the credential, action, schedule and operation key. Replaying an earlier mutation returns its original revision. A new stale command fails. The run-now receipt acknowledges a durable reservation. Read `scheduled_launch_attempts` to distinguish dispatch failure from successful admission and check the resulting Run with `runs:read`. An accepted system reservation survives creator loss. Automatic task launch requests under bearer authority remain subject to credential revocation.

### Recurring task schedules (Implemented)

Use `task_schedule_update` with the full `taskSchedule`, its current `expectedRevision` and a new operation key. Set `enabled` to false to pause and true to resume. Explicit trigger remains available while paused under native policy. Configuration saves advance the revision. A tick changes it only if incompatibility disables the schedule. Manual and automatic fires retain one native occurrence identity across recovery. A `queue_one` catch-up keeps the original attempt while blocked and through dispatch. Edits can cancel it before admission. An admitted launch blocks configuration changes until first dispatch or settlement. `task_schedule_run_now` can return HTTP 200 and `launch_failed`. Inspect the reason and use `task_schedule_attempts` with the original schedule ID even after deletion.

### Project agent rules (Implemented)

Use `agent_schedule_preview` before changing one rule. Bind the proposal to the token, installation, project link and current revisions. Review the number of other bindings and enabled rules with the same cron and timezone, event kind or mention source. A concurrent change invalidates the digest. The editor needs current settings, repository and launch access. The full replacement preserves other rule identities, telemetry, source reviews and private requests. Only cron accepts request text. A pinned specialist needs explicit `reviewForAssignments` for cron and event sources. The context list separately controls sharing of the producing Run. The collection includes `binding` even before the first rule exists. A mention follows the comment author's authority.

Only an enabled cron rule offers manual firing. The operation claims one durable native attempt and snapshots the request without advancing the next calendar occurrence. Match the receipt to `agent_schedule_attempts`. Run links require separate Run access and disclosure checks.

### Unified calendar (Implemented)

`schedule_list` pages all three project stores by owner and immutable ID. Its signed cursor belongs to one token and project. The collection includes mention grants. It omits platform maintenance jobs, private request text and mutation credentials. Use the owner detail to inspect permitted changes. The last attempt uses the native ID, including the same one-time reservation after a worker takes over.

`schedule_preview` accepts a `schedule` containing one owner draft. Optional `from` selects an absolute reference instant for calculation only. Calendar previews give the next five instants in the chosen timezone. The cron calculator shifts a skipped wall time forward by the gap and fires once in a repeated hour. For a one-time launch the absolute offset selects the occurrence. Events and mentions have no invented next fire. Submission always rechecks the current target.

## Error codes and reasons

| HTTP | Code | `details.reason` | When |
| --- | --- | --- | --- |
| 401 | `UNAUTHENTICATED` | — | Missing, malformed, expired, or revoked bearer token. |
| 403 | `UNAUTHORIZED` | `public_credential_required` | Missing required scope (`agents:*` / `schedules:*`), revoked project membership, or non-public credential. |
| 404 | `PRECONDITION` | — | Unknown or inaccessible project, agent, link, schedule, or attempt (existence-hidden). |
| 409 | `CONFLICT` | `agent_binding_changed`, `stale_revision`, `external_resync_required`, `idempotency_payload_mismatch` | Link, schedule, or installation revision drifted since preview, cursor expired, or operation key reused with different payload. |
| 422 | `CONFIG` | — | Invalid cron expression, timezone, configuration schema field, or request body. |
| 503 | `EXECUTOR_UNAVAILABLE` | `external_write_paused`, `delivery_unavailable` | External writes for this family are drained or the target host is unavailable. |

## Expectations

- **EXAS-01:** Authorized catalog pages distinguish installed agents from current bindings and show effective blockers.
- **EXAS-02:** An attach requires absence. Edits compare the link identity, revision, installation and previewed schedule impact.
- **EXAS-03:** Preflight and execution share the effective input and native admission policy. A task-bound launch retains its task intent.
- **EXAS-04:** Attempt history distinguishes queue, execution outcome, evidence validity and eligible recovery actions.
- **EXAS-05:** One-time changes compare the quoted revision and preserve the original launch identity on replay.
- **EXAS-06:** The native occurrence stamp owns one attempt across scheduled and manual claims, even after schedule deletion.
- **EXAS-07:** Agent rule saves compare both schedule and binding revisions, preserving hidden request fields.
- **EXAS-08:** Browser and tool previews agree on next occurrences and timezone for every supported automation kind.

## Edge cases

- **EDGE-EXAS-02:** Detach followed by reattach cannot satisfy a stale link check even when both numeric revisions match.
- **EDGE-EXAS-04:** Two different callers cannot win one retry source or mint a missing interactive task grant.
- **EDGE-EXAS-06:** A racing cancellation reports the winning admission. A failed launch remains visible after HTTP 200.
- **EDGE-EXAS-08:** Ambiguous and nonexistent local times use the native daylight-saving policy.

## Linked artifacts

- [Primary tests and delivery tasks](external-api-mcp-traceability.md)
- [HTTP contract](../api/external/operations.openapi.yaml)
- [Native owner](../../web/lib/run-schedules/dispatch.ts)
- [Related contract](project-automations.md)
