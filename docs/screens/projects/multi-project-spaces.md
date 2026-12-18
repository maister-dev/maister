# Multi-project Spaces

**Status:** Product initiative navigation and independent outcome review are implemented and browser-verified. Engineering compatibility and delivery share the initiative agreement. Qualification status for target-specific observations is tracked in the [traceability matrix](../../system-analytics/multi-project-spaces-traceability.md).
**Routes:** `/product/spaces/{spaceId}`, `/product/discussions/{discussionId}`, `/product/spaces/{spaceId}/initiatives/{initiativeId}`, `/spaces/{spaceId}`, and `/spaces/{spaceId}/initiatives/{initiativeId}`. Contextual Space links are also available on `/`, `/projects`, and `/product/projects/{slug}?fromSpace={spaceId}`.
**Source components:** `web/components/spaces/*` (Phases 1–2 Implemented), `web/components/product-workspace/*` (Implemented), `web/components/librarian/*` Space extensions (Implemented).

## JTBD

- **Product owner:** When I open a project or switch to Product view, I want to navigate up to a shared Space, ask the Librarian one question across enrolled repositories, refine a proposal in the same thread, confirm it once into linked project tasks, and accept or return the pinned outcome so I can govern cross-repository work without tracking separate boards manually.
- **Engineer:** When a cross-repository initiative requires coordinated versions, I want to reach the Space matrix from the Engineering Desk, Portfolio, or Project header, inspect 2×2 compatibility and safe rollout order, execute or observe target-scoped release steps, and recover partial rollouts so production stays in a supported combination.

## Roles & capabilities

Space roles (`owner | contributor | reader`), native Project roles (`viewer | member | admin | owner`), and global roles (`viewer | member | admin`) are orthogonal; neither grants the other, and global `admin` does not implicitly grant Space membership or repository access.

| Role / Capability | Visible surfaces & allowed actions | Guard / Gate |
| --- | --- | --- |
| Global `member` / `admin` | Create a Space (becomes initial `owner`); open/manage own private `unbound` discussions. Global `viewer` is refused. | `requireActiveSession`, `requireGlobalRole("member")` |
| Space `reader` | Read Space overview, visible Space discussions, visible initiatives, and review status filtered by current source grants (`readBoard`, `readRepoFiles`, Brain/artifact guards). | Space membership + per-source read check (`404` if hidden) |
| Space `contributor` | All `reader` views plus start Space discussions, post messages, invoke `space_librarian` turns, and create/revise proposal drafts. | Space `contributor` + active selected-project source read check |
| Space `owner` | All `contributor` actions plus rename/retire/restore Space, manage Space members (last-owner protected), attach/detach projects (with project `manageMembers`), link guarded references. | Space `owner` + `lockProjectWriteGrant(..., ["manageMembers"])` for project enroll |
| Proposal confirmer | Confirm currently displayed proposal revision or amendment (`createTask` + `manageTaskRelations` required on every participating project). | Active Space scope + per-project `createTask` & `manageTaskRelations` |
| Initiative reviewer | Accept or return current `reviewBasisId` when required criteria, tasks, and (for `release_coupled`) installed-state observations pass. | Named reviewer + current Space & all required evidence read grants |
| Release operator | Claim, dispatch, hold, or recover release steps on enrolled targets (`managePackages` required for native package adoption). | Designated target operator + native op grant (e.g. `managePackages`) |
| Global `admin` (recovery only) | Execute audited `orphan_owner_recovery` ONLY when a Space has zero active owners (`owner_frozen_at` set); grants only replacement Space `owner`. | `requireGlobalRole("admin")` + `owner_frozen_at IS NOT NULL` + audit reason |

A discussion question can show a file from an authorized Run in the selected
projects and ask for a file or image reply. The intended responder can submit a
decision and its attachment together. A changed scope invalidates any pending
upload. Reopening a source attachment still requires its current project grant.

## Navigation

Product mode uses one `Conversations` left rail containing expandable Spaces (Space chats, active initiatives, member projects), standalone projects, `Unbound` discussions (`+ New unbound discussion`), and an `Archive` footer. Disclosure chevrons expand/collapse groups without navigating; clicking an entity opens its view. Entering a project from a Space passes `?fromSpace={spaceId}` so **Go to space** returns deterministically; direct project entry renders a direct link for 1 visible Space or an access-filtered chooser for 2+ visible Spaces. Engineering left navigation adds **no** permanent "Spaces" item; engineers reach Space views from the Desk coordination strip, Desk table Space chip, Portfolio card Space chip, Engineering project header chip, or Product initiative link.

```mermaid
flowchart TD
    Rail["Product Conversations Rail"] --> SpaceView["/product/spaces/{spaceId} — Space overview"]
    Rail --> UnboundChat["/product/discussions/{discussionId} — Unbound chat"]
    Rail --> ProjWork["/product/projects/{slug}?fromSpace=ID — Product project overview"]
    ProjWork -->|Go to space / chooser| SpaceView
    SpaceView --> SpaceChat["/product/discussions/{discussionId} — Space chat + inline proposal"]
    UnboundChat -->|Bind preview -> confirm| SpaceChat
    SpaceChat -->|Confirm proposal| InitView["Product initiative — Progress & review"]
    Desk["Engineering Desk / Portfolio / Project chips"] --> EngSpace["/spaces/{spaceId} — Release-coupled initiatives"]
    EngSpace --> EngInitiative["Engineering initiative — Compatibility matrix & delivery steps"]
    InitView <--> EngInitiative
```

## Layout & regions

- **Product `Conversations` rail & Create space trigger:** Matches `.ai-factory/references/final-product-workspace/{index.html,app.js}` (`rail-head` for `Conversations` above `#product-rail-tree`): adds zero extra buttons or mode switches to the top header bar (`index.html:33-36`). The **Create space** trigger sits in the Product `Conversations` rail section header (`rail-head`, alongside a contextual **Create space** action inside the empty-Space / standalone project contextual management disclosure when zero visible Spaces exist), rendered only for active global `member`/`admin` users and opening a HeroUI modal (`slug`, `name`, `description`, optional initial enrolled projects where the caller holds `manageMembers`) that routes directly to `/product/spaces/{spaceId}` (supporting `0`-project empty Spaces).
- **Product Space overview (`/product/spaces/{spaceId}`):** Header with Space name, purpose, member project pills, contextual **Manage space** (rename, allow or disable ambient company knowledge, invite an existing account by exact email, projects, retire/restore behind disclosure), **New space discussion**, and **Engineering space** link when authorized; conditional **Needs your decision** block shown only when actionable decisions exist for the current viewer; work list grouped by **Initiative** by default with an alternative **By project** grouping exposing ordinary active project work without double-counting shared initiatives; disclosed sections for prior accepted outcomes, discussion history, and guarded shared references.
- **Product Discussion view (`/product/discussions/{discussionId}`):** The transcript shows exact authorized repository paths and commits. Continue the conversation to refine the current proposal. Its card shows criteria, destination projects, dependency directions and revision changes. Enter the titles and descriptions approved for each affected project board, then confirm once for the whole proposal. Ordinary messages preserve the card and its focus. Scope and access resets clear stale proposal content. Unbound discussions retain **Bind**, and all discussions retain per-viewer **Archive / Restore** and a single composer. Assistant replies (`role === "assistant"`) render inline collapsed `<InjectedMemoryDisclosure>` blocks backed by `brain_snapshots.space_discussion_turn_id` with live-RBAC masking (Implemented — [ADR-234](../../decisions.md#adr-234-invisible-by-default-ambient-memory-injection-adr-213-relevance-guard-and-live-rbac-inline-disclosure); suppressed when `restricted === true` or `restrictedOnBind && !isBindRestrictedOwner`).
- **Product initiative:** The agreed outcome links to the exact originating discussion message and to each native task with its current work stage. Outcome review shows the criterion status and exact sample through the native artifact preview. **Accept outcome** is primary. **Return for changes** records the comment and affected work in the originating discussion. An outcome that requires coordinated delivery shows the installation requirement and an Engineering link.
- **Engineering initiative:** The Engineering Space lists initiatives that require delivery. Open one to inspect combination outcomes and evidence, including a passing candidate whose intermediate steps are unsafe. Engineering owners can replace candidates, hold the release, and prepare another check. Steps show the expected revision and the latest independently recorded observation. The current owning operator can request recovery to the previously observed installation while the release claim is active.
- **Upper-right Librarian panel:** Synchronizes with active route context (`chat | initiative | space | project`); when opened on an active Space/unbound discussion, reads and writes the **same** `space_discussions` thread rather than creating a detached thread; opening from a Space overview starts a Space discussion on first send. Both the full-page Discussion view and the Space Librarian drawer accept pasted screenshots (`Ctrl+V` / `Cmd+V`), drag-and-drop, and image picker uploads (up to 6 PNG/JPEG images per message, 8 MiB each, 24 MiB combined) and render inline thumbnails with a `z-[200]` lightbox preview guarded by current Space membership and message visibility.
- **Keyboard, responsive, theme & affordances:** Shortcuts `Alt+1` (Product), `Alt+2` (Engineering), `Alt+L` (toggle Librarian), `Alt+B` (toggle rail), `ArrowUp`/`ArrowDown` in `#product-rail-tree`, `Esc` closes overlay Librarian or mobile drawer. Breakpoints: `<= 1180px` renders Librarian panel as overlay `role="dialog"`; `<= 720px` collapses left rail behind a backdrop drawer. Uses HeroUI v3 (`@heroui/react`), `@heroicons/react` icon/icon+label buttons, green check glyphs for verified/accepted states, light/dark theme parity, and bilingual EN/RU copy.

## States

Screen surfaces reflect live Space lifecycle, authorization, and release-qualification states with explicit recovery actions and existence-safe `404` when scope is invisible.

```mermaid
stateDiagram-v2
    [*] --> Loading: route mount / scope switch
    Loading --> Ready: authorized DTO loaded + SSE subscribed
    Loading --> NotFound404: missing or hidden Space / Discussion / Initiative
    Ready --> EmptySpace: zero enrolled projects (allow add project / unbound chat)
    Ready --> OwnerFrozen: owner_frozen_at set (banner + admin recovery path)
    Ready --> Retired: retired_at set (read-only history, mutations closed)
    Ready --> TurnActive: active space_librarian turn (composer conflict guard)
    Ready --> ReleaseHeld: missing_target_observer / no_safe_release_order / unknown effect
    Ready --> AcceptedHistorical: immutable review receipt + historical basis view
```

## Data & APIs

Behavior, locking, and error contracts live in [Multi-project Spaces analytics](../../system-analytics/multi-project-spaces.md), [Space discussions analytics](../../system-analytics/space-discussions.md), and [Coordinated release analytics](../../system-analytics/coordinated-release.md). Wire contracts live in [Web OpenAPI](../../api/web.openapi.yaml) (`spaces` tag), [External operations OpenAPI](../../api/external/operations.openapi.yaml) (external release observer intake), and [Space discussions AsyncAPI](../../api/async/space-discussions.asyncapi.yaml) (`/api/space-discussions/{discussionId}/stream` pointer-only SSE).

[Personal Space operations](../../system-analytics/external-personal-workspaces.md#space-management) share these roles. A frozen Space directs the owner to Web recovery. Personal tokens cannot initiate that recovery.

### External assistant handoff (Designed)

**Review publication audience** / **Проверить получателей публикации**. Show affected projects, task statements, dependencies, scope generation and agreement revision. Require a new preview after any change. Use an authorized discussion entry for proposal edits. Display missing evidence and release holds independently of Run state. Use the native keyboard-accessible control, announce the outcome and return focus to the triggering element when dismissed.

## i18n

Reads EN and RU messages from `web/messages/{en,ru}.json` under the `spaces`, `productWorkspace`, and `librarian` namespaces registered in `CLIENT_NAMESPACES` (`web/i18n/client-namespaces.ts`, ADR-225).

Space creation and binding use the shared modal with a scrollable form and
fixed footer. The shared controls in Space management, initiative review, and
Engineering preserve the selected targets and exact artifact revisions.

## From a discussion to acceptance

A person can clarify a draft by replying in the same conversation. The proposal card keeps the actual revision diff and shows the work and prerequisites before confirmation. Confirmation opens the initiative and links to shared criteria, native tasks and the exact discussion message. The review section opens a specific artifact revision and offers one acceptance action with a secondary return.

The Engineering Space lists release-coupled initiatives and opens each compatibility matrix and target step ledger. Product shows the installation consequence and keeps Engineering controls behind the Engineering link.

## Linked artifacts

- [ADR-229](../../decisions.md#adr-229)
- [ADR-230](../../decisions.md#adr-230)
- [Multi-project Spaces analytics](../../system-analytics/multi-project-spaces.md)
- [Space discussions analytics](../../system-analytics/space-discussions.md)
- [Coordinated release analytics](../../system-analytics/coordinated-release.md)
- [Product workspace screen](product-workspace.md)
- [Engineering Desk screen](../desk.md)
- [Librarian panel chrome](../chrome/librarian-panel.md)
- [Clipboard image paste](../../system-analytics/clipboard-image-paste.md)
