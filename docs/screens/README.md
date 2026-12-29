# Screens reference (`docs/screens/`)

> A maintained, **screenshot-free** reference of MAIster's user-facing screens
> and the shared chrome that frames them. It answers "what is this screen for,
> who can use it, how do you get here, and what does it show" — without a single
> image. Behavior lives in [`system-analytics/`](../system-analytics); this
> reference describes the **surface**, and links to the behavior docs for the
> "why".

This folder follows the `docs/` contract in [`../CLAUDE.md`](../CLAUDE.md):
Markdown + Mermaid only (no screenshots — R1), English only (R8), Mermaid for
every diagram (R2). `pnpm validate:docs` must pass.

## What belongs here — classification rule

One file per:

- **screen** — a route the user navigates to (`/inbox`, `/mcps`, a board).
- **block** — a self-contained panel reused across screens (the HITL inbox
  block, the active-workspaces list).
- **chrome** — persistent shell present on every screen (left rail, status bar,
  top nav, launch dialog).
- **primitive** — a reusable UI building block shared across screens, blocks and
  chrome that must look identical everywhere (tabs, chips/badges, card shells).
  Collected in `components.md`.

Keep the tree **flat plus `chrome/`** while small. Once an IA area reaches **≥ 3
files**, group it into an area subdirectory (`project/`, `admin/`, `flows/`, …).
Cross-cutting chrome always stays under `chrome/`.

```
docs/screens/
  README.md          # this file — index + IA map + template + classification rule
  components.md      # shared UI primitives (Tabs, chips/badges, card shells)
  chrome/            # cross-cutting shell present on every screen
    left-rail.md     # nav sections + collapsed icon rail + flyouts + launch + Needs-you badge
    active-workspaces.md # per-project live-run rows inside the rail (block)
    status-bar.md    # footer supervisor status (single source)
    top-nav.md       # breadcrumb + locale/theme/user menu
    launch-dialog.md # scratch/launch popover + Cmd/Ctrl+K
    librarian-panel.md # top-nav Librarian entry + personal right-side panel (Implemented)
  runs/              # run ledger + detail area (flow, scratch, shared blocks)
    list.md          # /runs run ledger
    flow-run.md      # /runs/:runId flow/agent run landing surface
    scratch-run.md   # /scratch-runs/:runId conversation-first surface
    run-inspector.md # shared right sidebar for run info + actions
    git-panel.md     # shared run git panel (commit/discard/publish/update/PR/reattach)
    workbench.md     # shared Files/Diff/Evidence/Timeline workbench
  projects/          # project onboarding + settings surfaces
    project-board.md # /projects/:slug board + card editing
    task-detail.md # /projects/:slug/tasks/:number task page
    add-project.md   # /projects/new add-project form
    project-settings-execution-hosts.md # Project grants and runner checks
    project-settings-git.md # /projects/:slug?tab=settings Git section (block)
  inbox.md           # /inbox
  login.md           # /login local credentials, registration, and OIDC/GitHub SSO
  account.md         # /account personal profile, password, personal API tokens
  admin-users.md     # /admin/users account management (admin)
  mcps.md            # /mcps (admin)
  settings-personal-execution-hosts.md # /settings personal offers and status
  settings-acp-runners.md # /settings ACP runner catalog (admin block)
```

## Per-doc template

Every screen/block/chrome doc follows this section order. Omit a section only
when it genuinely does not apply (say so in one line rather than leaving it
blank).

1. **Header** — name · route(s) · status `(Implemented Mxx | Planned)` · source
   component path.
2. **JTBD** — the job(s) the screen is hired for, phrased
   "When ⟨situation⟩ … I want … so I can …".
3. **Roles & capabilities** — a table of role (global `viewer/member/admin`;
   project `viewer/member/admin/owner`) × what they can see and do here, tied to
   `requireProjectAction` / `requireGlobalRole`.
4. **Navigation** — entry points (how you arrive) and exits (where each action
   leads) as links to other `screens/*` docs; a small Mermaid `flowchart` for
   non-trivial flows.
5. **Layout & regions** — prose walkthrough of the regions/blocks/components,
   linking to their block docs.
6. **States** — a Mermaid `stateDiagram-v2` for meaningful states (empty /
   loading / error / role-gated / live) when the screen has them.
7. **Data & APIs** — the feeding routes, `server-only` read models under
   `web/lib/queries/` (or owning `web/lib/<domain>/`), and SSE streams;
   presentation files do not import Drizzle or `getDb()` directly. Link to
   `system-analytics/*` for behavior, do not restate it (R7).
8. **i18n** — the `web/messages` namespace(s) the screen reads.
9. **Linked artifacts** — ADRs (cited as bare `#adr-NNN`),
   `system-analytics/*`, and source paths.

## Shared popup & density conventions

These hold across **every** dialog/popup and screen; an individual doc only
notes where it _deviates_.

- **Close affordance.** A dialog closes via a top-right **✕** crossmark
  (`aria-label` for screen readers, no visible label), plus Esc and a backdrop
  click. There is no text "Close" button — the ✕ is the single consistent
  close. Canonical: `web/components/settings/mcp-server-modal.tsx`; the board
  launch dialog (`web/components/board/launch-popover.tsx`) follows it.
- **Backdrop.** The overlay dims and blurs the **full viewport, including the
  left rail** — so it must sit above the rail (`z-[200]`; rail flyouts are
  `z-[130]`). A dialog rendered inside a card/row must `createPortal` to
  `document.body`: a hover `transform` on an ancestor otherwise becomes the
  containing block for `position: fixed` and collapses the dialog into the card.
- **Busy confirmation exception (Implemented).** A shared destructive confirmation
  disables Esc, backdrop, cancel, and repeat submit while its request is
  pending. It otherwise follows the common close convention above and restores
  focus to the trigger after closure.
- **Minimum necessary information.** Show the least that identifies a choice. A
  flow option is its name (`aif-dev`), not `name · version · default`; a default
  need not be spelled out when it is already the pre-selected value. Across all
  screens, prefer dropping redundant qualifiers over adding them.

## Global navigation & IA map

The persistent chrome (top nav, left rail, status bar, launch dialog) frames
every `(app)` screen. The left rail is the primary navigation spine; admin-only
destinations appear only for global admins. When collapsed, it remains an icon
rail: destination icons stay visible, while active workspaces and runner
readiness open from flyouts. The UI completion batch adds an implemented mobile
drawer: it reuses the rail's server-owned section data, mounts interactive rail
content only while open, and restores focus to its top-nav trigger on close.

```mermaid
flowchart TD
    Login["/login"] --> Shell["App shell — (app) route group, session-gated"]

    Shell --- TopNav["chrome/top-nav — breadcrumb, locale, theme, user menu"]
    Shell --- Rail["chrome/left-rail — nav, active workspaces, runners readiness, launch"]
    Shell --- Status["chrome/status-bar — supervisor status, single source"]
    Rail --> Launch["chrome/launch-dialog — scratch/launch popover, Cmd/Ctrl+K"]
    TopNav --> Librarian["chrome/librarian-panel — personal librarian panel, Implemented ADR-191"]

    Rail --> Desk["desk / — Home, composes decisions, work, activity"]
    Rail --> Portfolio["Portfolio /projects"]
    Rail --> Work["work /work — cross-project work table"]
    Rail --> Activity["activity /activity — cross-project feed"]
    Rail --> Inbox["Inbox /inbox — needs-you HITL plus mentions"]
    Rail --> Knowledge["Memory & Knowledge /knowledge — records, reviews, memory (ADR-235 Implemented)"]
    Settings --> CompanyAccess["Company access /settings/company-grants — explicit authority"]
    Rail --> FlowStudio["Flow Studio /studio"]
    Desk --> Work
    Desk --> Activity
    Desk --> Inbox
    Desk --> Portfolio
    Rail --> Observatory["Observatory /observatory"]
    Rail --> Agents["Agents /agents — admin"]
    Rail --> Mcps["MCPs /mcps — admin"]

    Rail --> Users["Users /admin/users — admin"]
    Rail --> Scheduler["admin-scheduler /admin/scheduler — admin"]
    Rail --> ExecutionHost["admin/execution-host /admin/execution-host — admin"]
    Rail --> Settings["Settings /settings"]
    Settings --> PersonalHosts["Personal execution hosts — owner offers and status"]
    Settings --> SettingsAcp["settings-acp-runners — admin ACP runner catalog"]
    TopNav --> Account["Account /account — profile, password, personal API tokens"]
    Account --> Password["Account password /account/password"]

    Portfolio --> Board["projects/project-board /projects/SLUG"]
    Board --> ProductWork["projects/product-workspace /product/projects/SLUG — Implemented"]
    ProductWork --> Spaces["projects/multi-project-spaces /product/spaces/ID + /spaces/ID — Implemented"]
    Desk --> Spaces
    Board --> Automations["projects/project-automations /projects/SLUG?tab=automations — Implemented (ADR-139)"]
    Portfolio --> AddProject["projects/add-project /projects/new — admin"]
    Board --> Evaluations["projects/project-evaluations /projects/SLUG/evaluations"]
    Board --> ProjectHosts["Project settings — repository approval and runner checks"]
    PersonalHosts -->|Offer to project| ProjectHosts
    Board --> SettingsGit["projects/project-settings-git /projects/SLUG?tab=settings — admin/owner"]
    Board --> SettingsAgents["projects/project-settings-agents /projects/SLUG?tab=settings — Implemented (ADR-106)"]
    Board --> AgentDetails["Project agent details"]
    AgentDetails --> AgentConversation["Private conversations — Designed (ADR-257)"]
    Board --> ProjectBrain["projects/project-brain /projects/SLUG?tab=brain — available after Brain schema applied (ADR-234 Implemented)"]
    Board --> McpHub["projects/project-mcps-hub /projects/SLUG?tab=mcps — Designed (ADR-129)"]
    Board --> SettingsBrain["projects/project-settings-brain /projects/SLUG?tab=settings — Implemented (ADR-127/128)"]
    Settings --> SettingsBrainAdmin["settings-brain — Admin Brain settings"]
    Rail --> RunsList["Runs ledger /runs"]
    RunsList --> FlowRun["Flow run detail /runs/ID"]
    Board --> FlowRun["Flow run detail /runs/ID"]
    Rail --> ScratchRows["Active scratch workspaces"]
    Launch --> ScratchRun["Scratch run detail /scratch-runs/ID"]
    ScratchRows --> ScratchRun
    FlowRun --- RunInspector["runs/run-inspector - overview, changes, flow/session, actions"]
    ScratchRun --- RunInspector
    FlowRun --> Workbench["runs/workbench - timeline/evidence + collapsible files/diff"]
    ScratchRun --> Workbench
```

## Index

| Doc | Screen / chrome | Route | Status |
| --- | --- | --- | --- |
| [`chrome/left-rail.md`](chrome/left-rail.md) | Left rail (nav + workspaces + runners readiness + launch) | shell | Implemented (WI-3); Inbox badge WI-1 |
| [`chrome/active-workspaces.md`](chrome/active-workspaces.md) | Active-workspaces block (per-project live-run rows in the rail) | shell | Implemented (grouping/TTL/actions/compact rows) |
| [`chrome/status-bar.md`](chrome/status-bar.md) | Footer status bar (supervisor, single source) | shell | Implemented (WI-3) |
| [`chrome/top-nav.md`](chrome/top-nav.md) | Top nav (breadcrumb, locale, theme, user) | shell | Implemented (WI-3) |
| [`chrome/launch-dialog.md`](chrome/launch-dialog.md) | Launch dialog (scratch/launch popover, Cmd/Ctrl+K, isolation preview) | shell | Implemented (WI-4/WI-5) |
| [`chrome/librarian-panel.md`](chrome/librarian-panel.md) | Librarian panel (top-nav entry + personal right-side conversation panel) | shell | Implemented (ADR-191) |
| [`desk.md`](desk.md) | Desk (home: Now strip, work in flight with expandable decision panels, Held, activity) | `/` | Implemented (ADR-172, ADR-174) |
| [`work.md`](work.md) | Cross-project work table | `/work` | Implemented (ADR-170, ADR-174) |
| [`activity.md`](activity.md) | Cross-project activity feed + read cursor | `/activity` | Implemented (ADR-169, ADR-171) |
| [`inbox.md`](inbox.md) | Unified inbox | `/inbox` | Implemented (WI-1) |
| [`login.md`](login.md) | Login and registration (local credentials + OIDC/OAuth2 SSO) | `/login` | Implemented (local + OIDC/SSO, ADR-231) |
| [`account.md`](account.md) | Account settings (profile, password, personal API tokens) | `/account` | Implemented profile/password; personal API tokens Implemented |
| [`mcps.md`](mcps.md) | Platform MCP catalog (admin) | `/mcps` | Implemented (WI-2) |
| [`observatory.md`](observatory.md) | Observatory (delivery attribution, cost/budget, flow-ledger process metrics) | `/observatory`, `/projects/{slug}/observatory` | Existing panels and ADR-134 additions Implemented |
| [`settings-personal-execution-hosts.md`](settings-personal-execution-hosts.md) | Personal hosts, offers and connection status | `/settings` | Implemented (ADR-243) |
| [`connect-computer.md`](connect-computer.md) | Confirm a personal computer and continue to a project offer | `/connect-computer` | Implemented. Native release qualification is pending. |
| [`settings-acp-runners.md`](settings-acp-runners.md) | Settings → ACP runner catalog and platform isolation policy (admin) | `/settings` | Implemented |
| [`company-brain.md`](company-brain.md)                                       | Native knowledge, evidence, proposal review, agent memory and company authority                                | `/knowledge`, `/knowledge/reviews`, `/knowledge/memory`, `/settings/company-grants`          | Implemented locally                                                |
| [`my-memory.md`](my-memory.md) | My Memory | `/knowledge/memory/personal` | Implemented locally |
| [`my-memory-note.md`](my-memory-note.md) | Personal memory note | `/knowledge/memory/personal/{itemId}` | Implemented locally |
| [`scratch-lesson-review.md`](scratch-lesson-review.md) | Private Scratch lesson review | `/knowledge/memory/personal/review/{runId}/{cardId}` | Implemented locally |
| [`task-lesson-evidence.md`](task-lesson-evidence.md) | Task decision evidence | `/work/runs/{runId}/decisions/{evidenceId}` | Implemented locally |
| [`scratch-lesson-evidence.md`](scratch-lesson-evidence.md) | Scratch lesson evidence | `/work/scratch-runs/{runId}/lesson-sources/{evidenceId}` | Implemented locally |
| [`settings-brain.md`](settings-brain.md) | Settings → Brain provider config (admin) | `/settings` | Implemented |
| [`specialist-assignments.md`](specialist-assignments.md) | Specialist assignment list, detail, delegated work, delivery and stand operation controls | `/specialist-assignments`, `/specialist-assignments/{assignmentId}` | Implemented |
| [`settings-specialists.md`](settings-specialists.md) | Settings → company specialist and coordinator bindings, stand inspection schedules | `/settings/specialists` | Implemented |
| [`admin-users.md`](admin-users.md) | User management (admin) | `/admin/users` | Implemented |
| [`admin-scheduler.md`](admin-scheduler.md) | Scheduler cockpit (admin) | `/admin/scheduler` | Implemented (ADR-071, ADR-241) |
| [`admin/execution-host.md`](admin/execution-host.md) | Execution-host and event-plane diagnostics (admin) | `/admin/execution-host` | Implemented (P0-7) |
| [`projects/project-agent-history.md`](projects/project-agent-history.md) | Agent detail and retained run/attempt history | `/projects/{slug}/agents/{agentId}` | Implemented (ADR-196) |
| [`projects/project-agent-conversations.md`](projects/project-agent-conversations.md) | Private questions about work and knowledge | `/projects/{slug}/agents/{agentId}/conversations/{conversationId}` | Designed (ADR-257) |
| [`projects/incoming-requests.md`](projects/incoming-requests.md) | Incoming requests before accepted backlog | `/projects/{slug}?tab=incoming` | Implemented (ADR-198) |
| [`projects/project-board.md`](projects/project-board.md) | Project board (columns, Markdown task cards, launch, task editing) | `/projects/{slug}` | Implemented |
| [`projects/product-workspace.md`](projects/product-workspace.md) | Project work, conversations, artifact review and task handoff | `/product`, `/product/projects/{slug}`, `/product/shared/{runId}` | Implemented |
| [`projects/multi-project-spaces.md`](projects/multi-project-spaces.md) | Multi-project Spaces, shared discussions, initiatives, outcome review, and 2×2 release matrix | `/product/spaces/{spaceId}`, `/product/discussions/{discussionId}`, `/product/spaces/{spaceId}/initiatives/{initiativeId}`, `/spaces/{spaceId}`, `/spaces/{spaceId}/initiatives/{initiativeId}` | Implemented (ADR-229, ADR-230) |
| [`projects/task-detail.md`](projects/task-detail.md) | Task page: state, next action, result, Run history | `/projects/{slug}/tasks/{number}` | Implemented (ADR-207/204) |
| [`projects/project-automations.md`](projects/project-automations.md) | Project Automations (one-time task launches, recurring schedules, agent binding links) | `/projects/{slug}?tab=automations` | Implemented (ADR-139) |
| [`projects/project-mcps-hub.md`](projects/project-mcps-hub.md) | Project MCP hub (3-source list, requirements ledger, match/connect/overlay, test-connection) | `/projects/{slug}?tab=mcps` | Implemented (list + ADR-129 hub) |
| [`projects/project-evaluations.md`](projects/project-evaluations.md) | Evaluation Lab (Studies list, Study Lab, controlled-launch dialog, verdict) | `/projects/{slug}/evaluations` and `/projects/{slug}/evaluations/{studyId}` | Implemented (ADR-142..147/150) |
| [`projects/add-project.md`](projects/add-project.md) | Add-project form (modes, prefill, bootstrap, classified clone errors) | `/projects/new` | Implemented |
| [`projects/project-settings-execution-hosts.md`](projects/project-settings-execution-hosts.md) | Repository approval and runner checks | `/projects/{slug}?tab=settings` | Implemented (ADR-243) |
| [`projects/project-settings-git.md`](projects/project-settings-git.md) | Project Settings → Git (remotes and reviewed configuration commits) | `/projects/{slug}?tab=settings` | Implemented (ADR-194) |
| [`projects/project-settings-agents.md`](projects/project-settings-agents.md) | Project Settings → Agents (attach/enable, triggers, runner, autonomy and isolation policies) | `/projects/{slug}?tab=settings` | Implemented (ADR-106) |
| [`projects/project-settings-brain.md`](projects/project-settings-brain.md) | Project Settings → Brain (enablement, home resolution, projection flow) | `/projects/{slug}?tab=settings` | Implemented (ADR-127/128) |
| [`projects/project-brain.md`](projects/project-brain.md) | Project Brain (memory search, sources, proposals) | `/projects/{slug}?tab=brain` when Brain schema is applied (ADR-234 Implemented) | Implemented (ADR-127/128) |
| [`studio/README.md`](studio/README.md) | Flow Studio redesign (area design: overview · sources · packages · package detail · editor · local workspace) | `/studio/*` | Implemented; standalone artifact pickers / move-to-package planned |
| [`studio/sources.md`](studio/sources.md) | Package sources (admin: kind toggle git/local, local-path validation, per-source base branch, re-check) | `/studio/sources` | Implemented (Phase A); kinds/base-branch/re-check ADR-132 |
| [`studio/package-viewer.md`](studio/package-viewer.md) | Package viewer (BoM tabs, wide flow previews, flow/skill/agent detail) | `/studio/packages/{ref}` | Implemented |
| [`studio/local-workspace.md`](studio/local-workspace.md) | Local packages workspace (create/import/edit/delete) | `/studio/local` | Implemented |
| [`studio/editor.md`](studio/editor.md) | Local package editor (canvas + properties + files/YAML/diff) | `/studio/edit/{localPackageId}/[[...path]]` | Implemented |
| [`runs/list.md`](runs/list.md) | Runs ledger | `/runs` | Implemented |
| [`runs/flow-run.md`](runs/flow-run.md) | Flow run detail | `/runs/{runId}` | Implemented (refinement ongoing) |
| [`runs/scratch-run.md`](runs/scratch-run.md) | Scratch run detail | `/scratch-runs/{runId}` | Implemented |
| [`runs/run-inspector.md`](runs/run-inspector.md) | Run inspector and isolation evidence | shared | Implemented |
| [`runs/git-panel.md`](runs/git-panel.md) | Run git panel block (commit, discard, publish under a public name, update, PR, reattach) | shared (`?git=<section>`) | Implemented (ADR-181) |
| [`runs/workbench.md`](runs/workbench.md) | Run workbench block | shared | Implemented (Timeline/Evidence tabs + collapsible Files/Diff) |
| [`components.md`](components.md) | Shared UI primitives (`primitives.ts`, form wrappers, `FilterBar`, `Tabs`, `CursorPager`, `StatusChip`, `ModalSurface`, `PageHeader`, card shells) | shared | Implemented |

Going forward, **each screen work-item updates its screens doc** in the same
phase that ships the screen. New screens add a row here and a file following the
template above.

- [Child Run peek](runs/child-run-peek.md) — Implemented read-only descendant panel.
