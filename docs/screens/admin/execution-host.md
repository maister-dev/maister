# Execution host diagnostics

- **Type:** screen (global admin).
- **Route:** `/admin/execution-host`.
- **Status:** Implemented (P0-7, 2026-09-22).
- **Source:** `web/app/(app)/admin/execution-host/page.tsx`,
  `web/components/admin/execution-host-status.tsx`,
  `web/components/admin/execution-host-invitation.tsx`,
  `web/components/admin/execution-host-active-slots.tsx`,
  `web/components/admin/execution-host-company-grants.tsx`.
- **Behavior:** [`../../system-analytics/execution-hosts.md`](../../system-analytics/execution-hosts.md),
  [`../../system-analytics/remote-operational-company.md`](../../system-analytics/remote-operational-company.md),
  [ADR-233](../../decisions.md#adr-233-per-conversation-visibility-controls-for-project-scoped-scratch-runs),
  [ADR-251](../../decisions/adr-251.md).

## Poison diagnostics navigation

The poison pager keeps the exact total. First returns to the head.
Previous and Next seek across groups of 20 using the same ordered poison
population. A continuation can become empty while operators rearm or delete
rows. First remains available there.

## JTBD

When an execution run appears stuck, I need one platform page that says whether
the host is ready, event ingestion or projection is behind, a consumer is
poisoned, durable workers are alive, accepted commands are open, and the
scheduler clock is running.

## Roles and navigation

The request proxy performs a fresh DB-authoritative active-admin lookup before
the route can stream, and `requireGlobalRole("admin")` rechecks the same policy
before the detailed collector. A global admin receives the page. An
authenticated member/viewer, including a live-demoted prior admin session,
receives literal HTTP 403 with no diagnostic payload. Anonymous access keeps
the existing login boundary. Settings → Execution hosts, the admin left rail
and the admin form of the platform-status pill link here. Other signed-in
users receive the coarse health-only lag decoration.

The scheduler panel links to `/admin/scheduler`; non-private run rows link to
authorized run details (`title: null`, `href: null`, `canOpen: false` for
another user's `private` scratch). Diagnostic panels are read-only; the
**Active Slots** panel *(Implemented — ADR-233)* exposes one scoped mutation route
for global admins (`POST /api/admin/execution-host/slots/{runId}/stop`).
Successful stops return `{ ok, runId, runStatus, supervisorStopped }` with
only operational fields.

The instance invitation form uses the [admin invitation API](../../api/web.openapi.yaml).
Before issuance, platform links open the localized installation instructions.
The administrator selects a personal owner by email or explicitly chooses the
shared instance. The issue response supplies a one-time token in a focused
field. The copy button copies `maister-supervisor start --web <origin> --invitation` without the token.
The operator pastes the token at the hidden prompt. Scripts can use
`--invitation-stdin`. Cancellation sends the original invitation revision in
`If-Match`.

The host inventory shows 20 rows by default with first/next navigation. The page cursor is tied to the active administrator. The inventory stream sends revision pointers. The browser refreshes the authorized page on change and removes the inventory when it receives a scope reset. Drain and resume compare the displayed enrollment revision. Revocation confirmation names the host label and host key before sending the revision-checked request.

## Layout

1. The host row shows its readiness, key, boot, last contact and version.
   Enrolled rows include connection state, the negotiated transport and any
   observed Upgrade refusal, occupied and total slots, build, backend, daemon
   and workload environments, and protocol versions. An offline row retains its
   last transport and dated metadata observation. These fields describe a host
   connection and its capabilities. Repository and runner readiness are separate.
2. Stream row: state, manager watermarks, host head/unACKed/age/pressure,
   subscriber pauses and closes by reason (disconnect/protocol/floor/shutdown;
   "unavailable" when the host does not report them — Implemented, ADR-167
   amendment 2026-09-25), last error, claim owner/expiry and separately labeled lag
   verdict. The pressure cell (Implemented — ADR-183) renders the host's
   pressure episode — since, duration, unacknowledged rows at its start and the
   count of earlier (completed) episodes — in a warning tone while the host is
   pressured, "Not pressured" in the good (green) tone otherwise, and the
   missing marker when the host does not report it
   (`adminExecutionHost.pressure.*`). Pressure is
   the manager being behind (unacknowledged rows at the soft budget), never a
   lag verdict. Whenever the host reports `newWorkRefusedBy`, the cell also
   shows a warning badge "Refusing new work: {limit}" with the limit named
   (`adminExecutionHost.pressure.limit.*`: storage, unACKed backlog, retained
   backlog, control reserve) — a host can refuse new work without being
   pressured, e.g. when SQLite headroom is short, and then shows the badge
   instead of "Not pressured" (Implemented — ADR-183 amendment 2026-09-28).
3. Top 20 eligible consumer/run backlogs with exact totals and truncation.
4. Stable poison pagination, including terminal runs. A complete row exposes a
   copy-only, shell-quoted `execution:projection:rearm` command containing
   consumer, run, event, cursor and error generation. Invalid evidence renders
   an explanation and no command.
5. Current-process durable worker health plus the latest persisted sweep
   snapshot; each is labeled with observer and sample time.
6. Open command counts, oldest accepted age and timestamped last-sweep impasse,
   then one labelled group per execution host (display name + host key) with
   three host-span settlement counts (ADR-167 D5 amendment). Each counts that
   host's `settled_from = 'host_span'` prompt commands, windowed on
   `completed_at` (the settlement time) from the collector's sample time, and
   carries EN/RU help text:
   - **Awaiting canonical event (7 d)** — `terminal_event_id` still unbound and
     not quarantined. Clears within minutes when ingestion keeps up; if it stays
     above zero, check that host's stream lag. Past 7 d (=
     `COMMAND_REPLAY_GRACE_DAYS`) a row leaves the count and the reconcile sweep
     logs it as `command-terminal-evidence-missing`.
   - **Settled from host span (1 h)** — every host-span settlement in the last
     hour, in any state. Volume only; near zero while canonical ingestion keeps
     up, and it overlaps the other two.
   - **Conflicts after settlement (7 d)** — rows carrying
     `application_error.reason = 'prompt_terminal_conflict'`, bound or not,
     applied or not: the canonical event, a replayed receipt or a protocol
     check disagreed after the host-span settlement. Never expected; read
     `application_error.causeCode`, and treat an applied row as a run that
     advanced on disputed evidence.

   The two state counts are disjoint: an unbound quarantined row is a conflict
   only. Every unretired host is listed, with zeros when it has nothing in the
   window, and a retired host only while it has rows in the 7-day window; with
   neither, the group renders an explicit empty line.

   Below them, **Stranded agent messages** (ADR-182 queue invariant, D-M3):
   the count of runs holding a `queued` agent message older than 10 min with
   no owned turn claimed or dispatched and no agent prompt application open —
   excluding a `NeedsInputIdle` run with `resume_requested_at` set, which the
   resume arm and the freed-slot gate own while it waits for capacity; a
   terminal run stays counted — and up to 20 rows: run link, run status, the
   turn ordinal ("turn #N") and age. It is read live through the sweep's own
   report (`reportStrandedAgentTurns`, without a logger, so a page view logs
   no WARN), outside the lag model's snapshot; the persisted observation never
   carries it. A failed read shows "unavailable" in place of the count and no
   rows, and the lag panel still renders. Read-only; an empty state says there
   are none. The scheduler's `system_sweep` runs the same report, logs WARN
   `agent-message-stranded` once per stranded run per call (at most 50) and
   carries the count as `strandedAgentTurns` on its summary — `null` when the
   read failed.
7. Scheduler clock summary and link.
8. **Active Slots** *(Implemented — ADR-233)* — active runs occupying concurrency
   slots (`activeSlots` projected by `getAdminExecutionHostStatus` reusing
   `loadRunTimings` and `run_cost_rollups`): shows author, project, type
   (`Flow`, `Agent`, `Project scratch`, or anonymized `Private scratch`),
   status, elapsed wall-clock time, execution time, token/cost usage, and an
   operational **Stop** action backed by `ConfirmDialog` calling
   `POST /api/admin/execution-host/slots/{runId}/stop` (honoring
   `promoteNextPending`). For `private_scratch` rows belonging to another user,
   the row renders the anonymized `Private scratch` badge with `title: null`,
   `href: null`, and `canOpen: false` — never exposing conversation title,
   prompt, branch, diff, or clickable detail links.

### Execution isolation status (Implemented)

The host readiness cell shows **Execution isolation** with verified capability,
legacy execution only, or isolation unavailable. The panel includes the OS
when it is known and a corrective action for hosts without current verified
capability. Reconnect an unavailable host, refresh its evidence after checking
supervisor readiness, or select an eligible host as indicated.

The page and inventory API require an active platform administrator. The
existing inventory stream refreshes the view on inventory changes and hides it
when administrator access is lost. A verified capability describes the host.
Workload and runner eligibility is resolved in the [launch dialog](../chrome/launch-dialog.md#execution-isolation-preview-implemented).
Installed qualification remains a separate gate. [Execution isolation contract](../../system-analytics/execution-isolation.md)

## States and data

The RSC renders live, host-down-with-manager-evidence, unsupported-old-host,
partial/stale and empty states; route failures use the existing app error
boundary. Ready and behind may be true together; lag never disables launch.
Tables scroll within their panels at narrow widths, and every colored state has
text. EN/RU catalogs have identical keys.

Host health is sampled separately from one read-only Postgres observation and
is not presented as an atomic snapshot. The host and stream listings are capped
at the 20 most recent rows rather than paged; only the poison list paginates.
Only the supported local host is contacted. Current projection ownership comes
from active assignments. The chrome summary uses the request-cached `/health`
sample only and makes no consumer/history query.

Panels degrade independently. The host list, the lag collector and the stored
sweep observation are read concurrently and settled separately, so a collector
that exceeds its SQL budget — the condition an operator most often opens this
page to diagnose — renders one unavailable panel while the host rows, the
stored sweep evidence, worker health and the clock summary stay visible.

`proxy.ts` checks the current account before React starts streaming and rewrites
denied requests to `/access-denied/execution-host`. That route sits outside the
authenticated app's loading boundary and calls `forbidden()` before the response
starts. Next.js sends HTTP 403 with the localized denial page.

The page's own check is the second half and closes the role-change race: its
read calls `requireGlobalRole("admin")` BEFORE it parses the poison cursor or
issues any query, so an unauthorized caller cannot distinguish a malformed
cursor from a well-formed one, and a demotion between the proxy read and the
render is still refused.

*(Implemented — ADR-233)* For active `private` scratch runs belonging to another
user, `getAdminExecutionHostStatus` omits `title`, prompt, branch, error text,
and detail URLs from the serialized `activeSlots` DTO, and
`POST /api/admin/execution-host/slots/{runId}/stop` returns strictly
`{ ok, runId, runStatus, supervisorStopped }`; direct content routes continue
returning `404 PRECONDITION { reason: "run_unavailable" }` to the global admin.

## Acceptance

- Admin direct and client navigation render all panels in EN and RU.
- Authenticated member/viewer navigation is HTTP 403 and does not serialize the
  detailed DTO.
- Poison evidence exactly matches the rearm command; missing generation/event
  produces no unsafe command.
- Expanded, collapsed and mobile rail links work and do not add a second host
  request or a heavy database query.
- A member sees the coarse platform summary in both rail states with NO link to
  this page, and the rail omits the admin nav entry entirely.
- Playwright owns the admin, member, live-demotion, EN/RU and three rail-mode
  cases in `admin-execution-host.spec.ts`; the explicit `AUTHED_SPEC` entry
  keeps the file out of the unauthenticated project. The production integration
  case in `clock-boot.integration.test.ts` also verifies HTTP 403 and checks that
  the denied response omits diagnostics.
- *(Implemented — ADR-233)* Active Slots renders anonymized `Private scratch`
  rows (`title: null`, `href: null`, `canOpen: false`, zero prompt/title/diff
  leakage) and operational **Stop** (`ConfirmDialog` →
  `POST /api/admin/execution-host/slots/{runId}/stop` returning strictly
  `{ ok, runId, runStatus, supervisorStopped }`) while keeping direct content
  routes at `404`. If the Run settles before the stop applies, the panel
  refreshes Active Slots and announces the observed state from
  `409 slot_already_settled`.

The common installed command and installation links are specified in [ADR-243](../../decisions/adr-243.md).

Personal host browser authorization is an instance opt-in. **Personal host registration** shows the current policy and allows an administrator to change it. A stale revision requires an explicit reload. Invitation issuance and cancellation remain available. See [Connect computer](../connect-computer.md).

**Company execution host grants and placement preferences** *(Implemented — [ADR-251](../../decisions/adr-251.md))* appears when the active global administrator also holds `hosts:manage` for one or more companies (`listAdminCompanyHostGrants`). It excludes retired and credential-revoked hosts, lets multi-company administrators switch between managed companies, and lists active enrolled remote hosts with shared vs personal-owner-offer status. **Authorize for company** sends `PUT /api/admin/execution-hosts/{hostId}/company-grants/{companyId}` with `expectedRevision`; destructive **Revoke company grant** requires confirmation through the shared `ConfirmDialog` before sending `DELETE` with `If-Match`. Below the grants table, **Company placement preferences** configures the default company execution host and automatic placement (`PATCH /api/companies/{companyId}/execution-host-preferences` with `expectedRevision`). Unauthorized callers receive HTTP 403 on the page and zero company grant counts; outcomes emit shared toast feedback (`useOptionalFeedback`), render inline `role="status"`/`role="alert"` copy (`403 company_host_offer_required`, `409` stale revision), and restore keyboard focus to the triggering button after both success and error.
