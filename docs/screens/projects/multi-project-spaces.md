# Multi-project Spaces

**Status:** Phases 1–2 Implemented (`/product/spaces/{spaceId}`, `/spaces/{spaceId}` project view, `/product/discussions/{discussionId}`, `Conversations` rail Space/Unbound/Archive groups, Create/Manage Space, `?fromSpace=`, Desk/Portfolio/Board Space chips, and Librarian panel context routing); initiatives, review, and 2×2 release matrix remain Designed ([ADR-229](../../decisions.md#adr-229), [ADR-230](../../decisions.md#adr-230)).
**Routes:** `/product/spaces/{spaceId}` (Implemented), `/spaces/{spaceId}` (Phase 1 Implemented; matrix Designed), `/product/discussions/{discussionId}` (Implemented), `/product/initiatives/{initiativeId}` (Designed), plus Space links/chips on `/`, `/projects`, and `/product/projects/{slug}?fromSpace={spaceId}` (Implemented).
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
    SpaceChat -->|Confirm proposal| InitView["/product/initiatives/{initiativeId} — Progress & review"]
    Desk["Engineering Desk / Portfolio / Project chips"] --> EngSpace["/spaces/{spaceId} — 2x2 Matrix & Release steps"]
    InitView <--> EngSpace
```

## Layout & regions

- **Product `Conversations` rail & Create space trigger:** Matches `.ai-factory/references/final-product-workspace/{index.html,app.js}` (`rail-head` for `Conversations` above `#product-rail-tree`): adds zero extra buttons or mode switches to the top header bar (`index.html:33-36`). The **Create space** trigger sits in the Product `Conversations` rail section header (`rail-head`, alongside a contextual **Create space** action inside the empty-Space / standalone project contextual management disclosure when zero visible Spaces exist), rendered only for active global `member`/`admin` users and opening a HeroUI modal (`slug`, `name`, `description`, optional initial enrolled projects where the caller holds `manageMembers`) that routes directly to `/product/spaces/{spaceId}` (supporting `0`-project empty Spaces).
- **Product Space overview (`/product/spaces/{spaceId}`):** Header with Space name, purpose, member project pills, contextual **Manage space** (rename, members, projects, retire/restore behind disclosure), **New space discussion**, and **Engineering space** link when authorized; conditional **Needs your decision** block shown only when actionable decisions exist for the current viewer; work list grouped by **Initiative** by default with an alternative **By project** grouping exposing ordinary active project work without double-counting shared initiatives; disclosed sections for prior accepted outcomes, discussion history, and guarded shared references.
- **Product Discussion view (`/product/discussions/{discussionId}`):** Main transcript ordered by `seq`, citation chips linking to source project + revision, one inline current **Proposal card** (showing `deliverable_only` vs. `release_coupled`, criteria, per-project tasks, prerequisites, revision diff, and explicit **Confirm** CTA on the current head), **Bind** preview/confirm modal for `unbound` discussions (listing newly admitted readers and restricted-message policy), per-viewer **Archive / Restore** toggle, and single composer preserving unsent drafts locally per `(viewerId, discussionId)`.
- **Product Initiative view (`/product/initiatives/{initiativeId}`):** Leads with agreed outcome, revision, originating discussion/message link, and next required step; expandable per-project task contributions with native status, blockers, and board links; **Review & Acceptance** panel showing criterion status, isolated user-facing artifact or text/report sample (`readPinnedProductArtifact` / native result preview), primary green-check **Accept** action, and secondary **Return for rework** action requiring a comment and affected item/criterion IDs.
- **Engineering Space view (`/spaces/{spaceId}`):** Initiative selector (`id` + `revision`), 2×2 compatibility matrix (`current/current`, `candidate/current`, `current/candidate`, `candidate/candidate`) with per-cell pass/fail/guarded badges and failure diffs, rollout order & safe-hold panel highlighting when target passes yet intermediate paths fail (`no_safe_release_order`), candidate replacement + **Recheck**, and ordered release step ledger (`1`..`N`, showing native adoption vs. `held` external observer state and recovery actions).
- **Upper-right Librarian panel:** Synchronizes with active route context (`chat | initiative | space | project`); when opened on an active Space/unbound discussion, reads and writes the **same** `space_discussions` thread rather than creating a detached thread; opening from a Space overview starts a Space discussion on first send.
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

## i18n

Reads EN and RU messages from `web/messages/{en,ru}.json` under the `spaces`, `productWorkspace`, and `librarian` namespaces registered in `CLIENT_NAMESPACES` (`web/i18n/client-namespaces.ts`, ADR-225).

## Linked artifacts

- [ADR-229](../../decisions.md#adr-229)
- [ADR-230](../../decisions.md#adr-230)
- [Multi-project Spaces analytics](../../system-analytics/multi-project-spaces.md)
- [Space discussions analytics](../../system-analytics/space-discussions.md)
- [Coordinated release analytics](../../system-analytics/coordinated-release.md)
- [Product workspace screen](product-workspace.md)
- [Engineering Desk screen](../desk.md)
- [Librarian panel chrome](../chrome/librarian-panel.md)
