# Remote company operational agents and specialists

**Status:** Partially implemented ([ADR-251](../decisions/adr-251.md)). 14 of 16 company execution requirements (`ROC-01..09`, `EDGE-ROC-01..05`) are implemented and verified in the [remote operational traceability matrix](remote-operational-agents-traceability.md); `ROC-10` and `EDGE-ROC-06` remain `Planned` pending external physical multi-machine and live-provider qualification (`QL-ROC-10`, `QL-EDGE-ROC-06`).

## Purpose

Own default-deny company-to-host authorization, personal-host owner offers, company host bindings and readiness, repository-free company `emptyDirectory` workspaces, remote company specialist execution, remote company coordinator Flows (`stand-maintenance`), stand-connector routing separation, and company HITL media and disposal. Project-scoped operational execution belongs to [remote operational execution](remote-operational-execution.md); supervisor-side integrity and `diagnostic_archive` belong to [remote operational integrity](remote-operational-integrity.md).

## Domain entities

- Company host offer: `execution_host_company_offers` recording personal-host owner consent before a company grant can be installed.
- Company host grant: `execution_host_company_grants` binding `(host_id, company_id, revision)` under dual host-admin and company `hosts:manage` authority (see [specialist assignments ERD](../db/specialist-assignments-domain.md)).
- Company host readiness and token grant: `execution_host_company_readiness` and `execution_host_company_run_token_grants` scoping runner smoke evidence and company run bearer tokens without touching `execution_host_run_token_grants.project_id NOT NULL`.
- Company host-owned workspace: `workspaces` row with `ownership_kind = 'host_owned'`, `company_id IS NOT NULL`, `project_id IS NULL`, `branch IS NULL`, and `base_commit IS NULL`, reusing `workspace_input_captures` and Stage C triggers.
- Supervisor company binding: SQLite `v31` `host_company_bindings` applied via `/_workload/company-bindings` and verified via `/_workload/company-facade/:companyId` (`MAISTER_MCP_TOOLSET=company`).

## State machine

This diagram shows the authorization lifecycle for granting an enrolled or direct execution host to a company before repository-free company specialist or coordinator Flow runs can be placed on it.

```mermaid
stateDiagram-v2
    [*] --> Unoffered: Host enrolled (no company access)
    Unoffered --> Offered: Personal host owner creates company offer
    Unoffered --> Granted: Admin grants shared host with company hosts:manage
    Offered --> Granted: Admin grants personal host with active offer
    Offered --> Withdrawn: Personal host owner withdraws offer
    Granted --> Applied: Supervisor commits host_company_bindings install
    Applied --> Ready: Company facade and runner checks succeed
    Applied --> Revoked: Admin revokes grant or owner withdraws offer
    Ready --> Revoked: Admin revokes grant or owner withdraws offer
    Granted --> Revoked: Admin revokes grant before apply
    Revoked --> [*]
```

## Process flows

**Partially implemented under [ADR-253](../decisions/adr-253.md) (full Triager and downstream Flow isolation qualification remains `Planned` under `EDGE-ISO-23`).** [Isolation](execution-isolation.md#commands-and-independent-authorities) keeps company and project authority separate. Resolve a company workload from its own grant, assignment and approved runner. Independently admit a successor Flow even when the same physical host is eligible.

This sequence shows a remote company coordinator Flow (`stand-maintenance`) executing on projectless remote supervisor Host B while routing `stand_operation_*` calls to the target stand's direct connector owner on Host A.

```mermaid
sequenceDiagram
    autonumber
    participant Web as "Web Control Plane (PG)"
    participant HostB as "Projectless Supervisor B"
    participant HostA as "Stand Connector Host A (Direct)"

    Web->>HostB: applyCompanyBinding, probeCompanyFacade, checkCompanyRunner
    HostB-->>Web: Applied company binding and runner readiness
    Web->>HostB: workspace.prepare (emptyDirectory, companyId, _company)
    HostB-->>Web: handle and gen=1
    Web->>HostB: capture(0), materialize, advance(1), pre_create verify
    HostB-->>Web: clean gen=1
    Web->>HostB: createSession (company-scoped token) and run coordinate node
    HostB->>Web: MCP delegate diagnose-stand (independent remote specialist)
    HostB->>Web: MCP stand_operation_dispatch (approved operation)
    Web->>HostA: Resolve target direct connector owner and dispatch stand.dispatch
    HostA-->>Web: Verified stand receipt
    HostB-->>Web: Export operational_evidence_v2 and exit
    Web->>HostB: terminal verify, stageCPreserve, and stageCRelease
    HostB-->>Web: removed=true (never_registered)
```

## Expectations

- **ROC-01:** `COMPANY_ACTIONS` adds `hosts:manage` (`web/lib/company/types.ts`, `web/lib/company/authority.ts`), and migration `OC` (`0543`) adds default-deny `execution_host_company_offers` (required for personal hosts `owner_user_id IS NOT NULL`), `execution_host_company_grants`, `execution_host_company_readiness`, `execution_host_company_run_token_grants`, and `companies.{default_execution_host_id,execution_host_preference_revision,execution_host_auto_placement}` with zero synthetic projects and zero borrowed project grants.
- **ROC-02:** Migration `OC` (`0543`) makes `workspaces.project_id` nullable, adds `workspaces.company_id` FK (`companies(id)`) with strict XOR CHECK (requiring `project_id IS NOT NULL AND company_id IS NULL AND branch IS NOT NULL` for `legacy_path`, and `company_id IS NOT NULL` implying `ownership_kind = 'host_owned' AND branch IS NULL AND base_commit IS NULL`), reusing `workspace_input_captures` and Stage C triggers while updating `guard_addressed_stop_owner`, `check_company_cancellation_command`, `guard_company_replacement_retry`, `company_flow_retry_has_dispatch_witness`, `guard_execution_host_company_run_token_grant`, and `attention_workspaces_*`.
- **ROC-03:** Admin routes (`PUT`/`DELETE /api/admin/execution-hosts/{id}/company-grants/{companyId}`, personal-host offer routes, and company preference updates) enforce dual host-admin + company `hosts:manage` authority, expected-revision CAS, active personal-host offer checks, and audit logging.
- **ROC-04:** Supervisor SQLite `v31` (`host_company_bindings`) and negotiated ops `applyCompanyBinding`, `probeCompanyFacade`, `checkCompanyRunner` + `company.execution.v1` + `workspace.prepare.company.v1` deliver company bindings, probe `MAISTER_MCP_TOOLSET=company`, run per-host runner checks, advertise `workspaceProtocol: [1]` even when `workspaceSources.size === 0`, and prepare company `emptyDirectory` workspaces with `projectSlug = "_company"` and `workspaces.company_id`.
- **ROC-05:** `web/lib/execution-host/company-placement.ts`, `web/lib/execution-host/company-bindings.ts`, `web/lib/execution-host/transports/ledger-control.ts`, `web/lib/execution-host/workspace-input-authority.ts`, `web/lib/execution-host/project-admission.ts`, and `web/lib/execution-host/operation-demand.ts` enforce applied company grants + `company.execution.v1` when `projectId === null` (eliminating silent no-ops), reuse `web/lib/execution-host/host-capacity.ts` ranking, and narrow `workspaces.projectId` safely across all 19 project-scoped TS consumers.
- **ROC-06:** Company specialist operational launches, intakes, and retries (`company-agent-launch.ts`, `company-retry.ts`, `company-{request,trigger}-intake.ts`) replace hardcoded `localHost` with `web/lib/execution-host/company-placement.ts`, move `diagnostics({ refresh: true })` outside `db.transaction`, read `execution_host_company_readiness`, stamp company tokens via `execution_host_company_run_token_grants` (refusing installation-scoped toolsets on remote hosts), and fix `workspace-prepare-projector.ts` + `prompt-owner-application.ts` + `workspace-stop.ts` for `projectId === null`. For each host, company, grant revision and runner, an older `observedAt` cannot replace a newer result, whether the runner passed or failed. Regrant requires new evidence for every demanded runner.
- **ROC-07:** Company coordinator Flows (`company-flow-launch.ts`, `runner-core.ts` `LoadedCompanyRun`, `runner-graph.ts`, `runner-agent.ts`, `company-flow-{workspace,materialization,terminal}.ts`) load the company `host_owned` `workspaces` row, prepare/materialize remotely via `prepareAddressedCapabilityProfile` (zero Web `mkdir`/`readdir`/`hasManagedWorktreeProvenance`/`adoptWorkspace`), run remote `workspace.integrity.*` on V3 baselines, and support delegated remote children (`stand-maintenance` delegating `stand-operations:diagnostic`).
- **ROC-08:** `web/lib/stand-operations/{restart-dispatch,observe,logs,verify,reconcile,target-registry}.ts` resolve each stand target's owning direct connector transport via `resolveStandTargetTransport` (issuing `stand.dispatch` commands against the stand connector's owning host, never the remote specialist's `actor.host`, keeping `*Stand*` ops `directOnly = 6`), and refuse launch when a stand-target workload's required connector route is unavailable.
- **ROC-09:** Company HITL & cleanup fixes wake the `flow` pool for flow assignment questions (`agent-question.ts:856,1034`), enable company-scoped Structured Ask v2 answer media under `MAISTER_R3_SPECIALIST_FILE_QUESTIONS=1` (`company_grants` `assignments:answer` + active company host grant), exclude company flows from `workspace-gc.ts:294`, and dispose company `emptyDirectory` workspaces via `operational-remote-disposition.ts` (`stageCPreserve`/`stageCRelease`).
- **ROC-10:** Full `stand-operations/v0.1.0` qualification (`diagnostic`, `inspector`, `stand-maintenance` coordinator Flow with `assignment_question_ask`, delegation, interrupted child recovery, separate operation approval, `stand_operation_dispatch` + `verify`, and `operational_evidence_v2` export) executes on a projectless remote supervisor across direct, WSS, and HTTPS, and passes physical multi-machine + CI sign-off alongside project slices.

## Edge cases

- **EDGE-ROC-01:** Host with only a project grant (`company_host_grant_required`), unrelated company admin, personal host without active owner offer (`company_host_offer_required`), stale grant revision, or SQL insert violating `workspaces` company/project XOR or setting `branch` on a company row fails closed (`403`/`409`/`23514`); populated `0542 -> 0543` preserves existing `companies` and `workspaces`.
- **EDGE-ROC-02:** Projectless supervisor (`workspaceSources.size === 0`) without `company.execution.v1` is explicitly refused (`workspace_protocol_unsupported`); cross-company binding or missing applied `host_company_bindings` row (`company_binding_required`) is rejected by `ledger-control.ts` and supervisor; `v30 -> v31` SQLite upgrade preserves integrity snapshots.
- **EDGE-ROC-03:** Remote company specialist or coordinator Flow makes zero `localHost` calls, zero Web FS calls, and zero `diagnostics()` calls inside an open SQL transaction; installation-scoped toolset or cross-company token access fails closed; cancellation intent blocks new `workspace.prepare`/`materialize`/`integrity.{capture,advance}` commands; pre-work replacement retry fences unsettled `workspace.*` commands while succeeding after pre-prompt failure.
- **EDGE-ROC-04:** Remote specialist on Host B calling `stand_operation_*` routes server-side to Host A's direct connector (never Host B's outbound channel); blocked or unavailable connector (`stand_connector_route_unavailable`) refuses launch before prepare and leaves target stand unchanged.
- **EDGE-ROC-05:** Unauthorized or cross-company user cannot upload/read company Structured Ask v2 answer media; dirty company `emptyDirectory` preserves `diagnostic_archive` locally on Host B and retains workspace if preservation fails; `workspace-gc.ts` never touches company flows.
- **EDGE-ROC-06:** Grant revocation before dispatch or during `NeedsInputIdle` resume blocks execution/continuation cleanly; physical two-machine (+ optional third-host) negative controls (no PG access from B, no shared FS, HTTP-only rejected, connector user denied `operational-integrity/`, canary redaction) fail closed when violated.

## Linked artifacts

- [ADR-251](../decisions/adr-251.md) · [Remote operational integrity](remote-operational-integrity.md) · [Remote operational execution](remote-operational-execution.md) · [Traceability matrix](remote-operational-agents-traceability.md)
- [Specialist runtime](specialist-runtime.md) · [Specialist assignments](specialist-assignments.md) · [Specialist cooperation](specialist-cooperation.md) · [Stand maintenance](stand-maintenance.md)
- [Supervisor OpenAPI](../api/supervisor.openapi.yaml) · [Web OpenAPI](../api/web.openapi.yaml) · [Remote operational profile](../api/remote-operational-execution.schema.yaml) · [Specialist assignments ERD](../db/specialist-assignments-domain.md) · [Error taxonomy](../error-taxonomy.md)
- Source seams: [company-agent-launch.ts](../../web/lib/agents/company-agent-launch.ts) · [company-flow-launch.ts](../../web/lib/agents/company-flow-launch.ts) · [runner-graph.ts](../../web/lib/flows/graph/runner-graph.ts) · [restart-dispatch.ts](../../web/lib/stand-operations/restart-dispatch.ts)
