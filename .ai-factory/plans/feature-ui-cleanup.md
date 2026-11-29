# Implementation Plan: Common UI Primitives & Baseline Fixes (A-Scope, A1–A15)

Branch: `feature/ui-cleanup`
Created: 2026-11-29
Refined: 2026-11-29 — SDD specification SSOT (`UIA-01`..`UIA-16`), Contract-Surface Decision Record, per-task TDD (`RED → GREEN → Refactor`), SOLID/KISS/DRY decomposition, logical-hole closures, and CI gate parity (`validate:docs:all` + `validate:contracts`).
Source audit: `.ai-factory/ui-audit/ui-cleanup-tasks.md` (backed by `/tmp/maister-ui-audit/{r1-styling,r2-filters,live-ui,live-progress,progress}.md`)

## Settings
- Testing: yes — strict TDD (`RED → GREEN → Refactor`) for all behavioral tasks (`Tasks 1–15`); Node unit + jsdom `.test.ts` suites matching `web/vitest.workspace.ts` + targeted Playwright E2E regression pass. Minimum overlap; zero trivial/tautological tests.
- Logging: standard — client/RSC UI obeys ESLint `no-console: warn` (zero `console.*` in committed UI code); state transitions surface accessibly via `aria-busy`, `role="status"`, `role="alert"`, and `aria-live="polite"`; zero browser console errors/warnings in live verification.
- Docs: yes — mandatory Phase 0 docs-first SDD freeze (`Designed`), followed by Phase 5 as-built flip (`Implemented`) verified by grep sweep and `CI=true pnpm validate:docs:all`.
- Delivery: UI-only branch; zero DB schema/migration, ADR, OpenAPI, AsyncAPI, or `MaisterError` code changes; moves `tailwind-variants: "3.3.1"` from `devDependencies` to `dependencies` in `web/package.json`.

## Roadmap Linkage
Milestone: "none"
Rationale: Cross-cutting Web UI component standardization (A-scope) is independent of the active Stage C/D execution-host milestones in `.ai-factory/ROADMAP.md`.

---

## Contract-Surface Decision Record

Every platform contract surface is audited explicitly before implementation so zero silent drift can occur:

| Surface | Decision | Artifact / CI Guard |
| --- | --- | --- |
| HTTP routes, request/response bodies, status codes | **Unchanged** | No `docs/api/web.openapi.yaml` or `supervisor.openapi.yaml` edits; existing GET query params, Server Actions, and API routes stay verbatim. Guard: `CI=true pnpm validate:contracts`. |
| Browser & Supervisor SSE wire formats | **Unchanged** | No `docs/api/async/*.asyncapi.yaml` edits; no SSE/EventSource consumer semantics touched. |
| DB schema, Drizzle migrations & ERDs | **Unchanged** | Zero schema/table/column/index/migration changes; `docs/database-schema.md`, `docs/db/*.md`, and `docs/db/erd.dbml` stay clean. Guard: `pnpm --filter maister-web db:erd --check` (inside `validate:docs:all`). |
| Error taxonomy (`MaisterError`) | **Unchanged** | No new error codes or `docs/error-taxonomy.md` changes; UI error display continues branching on existing codes and localized copy. |
| Runtime & deployment (`web/package.json`, `Dockerfile`, `compose*.yml`, `.env.example`) | **Narrow package hygiene only** | Promote `"tailwind-variants": "3.3.1"` from `devDependencies` to `dependencies` in `web/package.json` (+ lockfile sync if needed). Zero new env vars, ports, mounts, or sidecars; `Dockerfile` needs no edits. |
| i18n & ADR-225 (`CLIENT_NAMESPACES`) | **Additive under existing `"common"`** | Add 6 EN/RU keys under existing `"common"` namespace (`web/messages/{en,ru}.json`). `"common"` is already in `web/i18n/client-namespaces.ts:21`; zero new namespaces added. Guards: `i18n-parity.test.ts`, `i18n-client-namespaces.test.ts`. |
| System analytics (`docs/system-analytics/*.md`) | **No new standalone UI analytics doc** | Per `docs/CLAUDE.md` R7 and `docs/screens/README.md`, reusable UI primitives live in `docs/screens/components.md` (not a duplicate `system-analytics/` doc). Verified via `rg`: zero existing `docs/system-analytics/*.md` docs contradict A-scope (`client-messages.md`, `home-navigation.md`, `identity-access.md`, `company-brain.md` stay accurate). |
| Architectural decisions (`docs/decisions.md`, `docs/decisions/adr-*.md`) | **Unchanged** | Follows ADR-001 (HeroUI v3), ADR-178 D7 (auto-apply URL filter bar generalization), and ADR-225 (client message pruning). No new ADR or supersession required; historical `adr-001.md` decision text remains immutable per `docs/CLAUDE.md` R4. |
| Screens & Chrome contracts (`docs/screens/*`, `web/CLAUDE.md`, `.ai-factory/rules/*`) | **Changed (docs-first → as-built)** | Phase 0 updates `docs/screens/{README,components,inbox,company-brain,specialist-assignments}.md` and `docs/screens/chrome/{launch-dialog,top-nav}.md` (`Designed`); Phase 5 flips every status to `Implemented` + updates `web/CLAUDE.md`, `.ai-factory/rules/{frontend,base}.md`, `.ai-factory/DESCRIPTION.md`. Guard: `CI=true pnpm validate:docs:all`. |

---

## SDD Traceability Contract

Before any production UI source edits, **Task 0b** creates `.ai-factory/specs/feature-ui-cleanup.md` as the implementation SSOT for this branch. Requirement IDs use the `UIA-01`..`UIA-16` prefix — deliberately disjoint from every coverage group in `scripts/validate-requirement-coverage.mjs` (`CAT/CAP/HST/ASK/CBK..CBX/PKN/PKD/UX/CPC/STG/ATN/NAV/NTF`) so CI coverage gates remain strictly green.

### Requirement Traceability Matrix (`UIA-01`..`UIA-16`)

| ID | Audit | Normative Requirement (MUST hold) | Owning Task(s) | Primary RED → GREEN Evidence | Spec / Screen Doc |
| --- | --- | --- | --- | --- | --- |
| `UIA-01` | A12 | Zero undefined `--status-red` refs and zero unapproved hardcoded hex/`rgb(239_68_68)` colors exist in `web/components/`, `web/app/`, or `.spine-graph-svg` in `globals.css`. | Task 1 | `web/styles/__tests__/color-tokens.test.ts` (mutation-proven scanner + repo sweep) | `docs/screens/components.md` |
| `UIA-02` | A15 | Unset `theme` cookie defaults to `"light"` across `app/layout.tsx`, `lib/theme.tsx` SSR/fallback paths, and all agent/rule docs without breaking theme toggle E2E. | Task 2 | `web/lib/__tests__/theme-default.test.ts` + `e2e/inbox.spec.ts`, `e2e/i18n-theme.spec.ts` | `web/CLAUDE.md`, `frontend.md` |
| `UIA-03` | A1 | `web/components/ui/primitives.ts` exports RSC-safe `tv()` recipes (`buttonRecipe`, `fieldRecipe`, `chipRecipe`, `pageHeaderRecipe`, `modalRecipe`) enforcing exact heights/radii/forest tokens with `tailwind-variants` in runtime `dependencies`. | Task 3 | `web/components/ui/__tests__/primitives.test.ts` (all variant × size invariants, zero `rounded-3xl`/hex) | `docs/screens/components.md` |
| `UIA-04` | A2 | `web/components/ui/button.tsx` wraps HeroUI `Button` with `buttonRecipe`, `type="button"` default, unified radii (`6px`/`10px`), and replaces raw buttons in `add-button.tsx` & `key-value-rows.tsx`. | Task 4 | `web/components/ui/__tests__/button.dom.test.ts` + `key-value-rows.dom.test.ts` | `docs/screens/components.md` |
| `UIA-05` | A3 | `web/components/ui/select-field.tsx` wraps HeroUI `Select`+`ListBox` with typed `options[]`, supports controlled and uncontrolled GET-form modes (`name` + hidden `<input>` + prop-change reconciliation + `""` empty-key sentinel), and replaces both `FilterSelect` duplicates. | Task 5 | `web/components/ui/__tests__/select-field.dom.test.ts` | `docs/screens/components.md` |
| `UIA-06` | A4 | `web/components/ui/text-field.tsx` exports `TextField`, `SearchField` (with `ClearButton`), and `TextareaField`; `key-value-rows.tsx` inputs use `TextField`; all shared & ~23 local `inputClass`/`fieldClass`/`INPUT_CLASS`/`FIELD_CLS` strings delegate to `fieldRecipe`. | Task 6 | `web/components/ui/__tests__/text-field.dom.test.ts` + `key-value-rows.dom.test.ts` | `docs/screens/components.md` |
| `UIA-07` | A5 | `web/components/ui/checkbox-field.tsx` exports `CheckboxField` and `SwitchField` using mandatory HeroUI v3.2.6 `*.Content` subcomponents (`display !== "none"` input in a11y tree); closes `/login` `peer hidden` a11y defect and fixes missing `Switch.Content` in `auto-promotion-settings-control.tsx`. | Task 7 | `web/components/ui/__tests__/checkbox-field.dom.test.ts` + live `/login` Tab/Space check | `docs/screens/components.md` |
| `UIA-08` | A7 | `ClearFiltersButton` renders `null` when `active={false}`, renders `XMarkIcon` + localized label (`common.clearFilters`) when `active={true}`, preserves ADR-225 exact `CLIENT_NAMESPACES` + EN/RU parity, and replaces inline button in `evidence-graph.tsx`. | Task 8 | `web/components/filters/__tests__/clear-filters-button.dom.test.ts` + `i18n-parity.test.ts` + `i18n-client-namespaces.test.ts` | `docs/screens/components.md` |
| `UIA-09` | A6 | Pure `url-filter-state.ts` + `useUrlFilters` + `FilterBar` commit discrete changes immediately via `router.replace(..., { scroll: false })`, debounce text 300ms, compose same-tick (`pendingRef`) and mid-debounce edits atomically without clobbering, strip `page`/`cursor`, preserve `preserveParams`, cancel timers on clear/unmount, reconcile back/forward, and surface `aria-busy` + `role="status"`. | Task 9 | `web/components/filters/__tests__/url-filter-state.test.ts` (Node) + `use-url-filters.dom.test.ts` + `filter-bar.dom.test.ts` | `docs/screens/components.md` |
| `UIA-10` | A8 | RSC-safe `CursorPager` renders First/Prev/Next + `pageExpired` `role="status"` recovery, suppresses empty `<nav>`, matches `NumberedPagination` chrome, and replaces ad-hoc pager in `specialist-assignments/page.tsx`. | Task 10 | `web/components/navigation/__tests__/cursor-pager.test.ts` | `docs/screens/components.md`, `specialist-assignments.md` |
| `UIA-11` | A9 | RSC-safe `Tabs` supports closed 4-mode ARIA adapter (`tabs \| nav \| radio \| group`), `size`, `tone`, `prefetch`, `testId`; migrates all 6 hand-rolled segments preserving existing unit/E2E ARIA contracts (`role="tab"`, `role="radiogroup"`, `aria-current="page"`); fixes `ProposalReviews` active highlight, stray `?`, and C5 `kind` clear visibility. | Task 11 | `web/components/navigation/__tests__/tabs.test.ts` + `proposal-reviews.dom.test.ts` + `project-tabs.test.ts` + `new-project-form.test.ts` | `docs/screens/components.md`, `inbox.md`, `company-brain.md`, `chrome/top-nav.md` |
| `UIA-12` | A10 | RSC-safe `StatusChip` + `statusChipClass` provide dark-mode-safe forest tones (`neutral \| muted \| good \| attention \| danger \| info`) and `span`/`Link` rendering; eliminates colliding `Chip` in `hitl-panel.tsx` and migrates `hitl-card.tsx`, `project-brain-panel.tsx`, and `run-header.tsx`. | Task 12 | `web/components/ui/__tests__/status-chip.test.ts` + `run-header.test.ts` + `run-shell.test.ts` | `docs/screens/components.md` |
| `UIA-13` | A11 | DRY `ModalSurface` (`web/components/ui/modal.tsx`) guarantees HeroUI `Modal` forest tokens, `aria-modal="true"`, busy-lock (`isDismissable`, `isKeyboardDismissDisabled`), and optional `disableTransform` (no `position: fixed` containing block); powers `ConfirmDialog`/`ConfirmDialogFrame` (preserving all 28 conditional-mount callers & Escape/focus contracts), `ScratchLaunchPopover` (preserving `Cmd/Ctrl+K` & caret-anchored slash popover), and `MobileRailDrawer`; deletes `board/panels/use-modal-focus-trap.ts`. | Tasks 13a, 13b | `web/components/ui/__tests__/modal.dom.test.ts` + `confirm-dialog-frame.test.ts` + 11 `ConfirmDialog` consumer `.dom.test.ts` + `scratch-launch-popover.dom.test.ts` + `mobile-rail-drawer.dom.test.ts` | `docs/screens/components.md`, `chrome/launch-dialog.md`, `chrome/top-nav.md` |
| `UIA-14` | A13 | RSC-safe `PageHeader` standardizes amber-dash eyebrow + `26px`→`30px` (`md`) / `24px` (`compact`) `<h1>` across top-level `(app)` screens; all 65 production `app/**/page.tsx` routes export `generateMetadata` (`%s · MAIster`, enforced by filesystem guard); dynamic entity metadata authorizes first (`getSessionUser` + active account + role check) and deduplicates lookups via `React.cache` (`getProjectBySlugCached` + `getProjectRoleCached`). | Task 14 | `web/components/ui/__tests__/page-header.test.ts` + `web/app/__tests__/metadata-auth.test.ts` | `docs/screens/components.md`, `company-brain.md`, `specialist-assignments.md` |
| `UIA-15` | A14 | Reusable `<LogoMark />` exported from `logo.tsx`; inline non-brand `<svg>` and Unicode glyphs (`✕ ▾ → + ✔ ⚡ ★`) in all A14 targets replaced with `@heroicons/react/24/outline` + `aria-hidden="true"` (preserving `"auto"` text in `project-card.tsx`). | Task 15 | `web/components/portfolio/__tests__/project-card-auto-promoted.test.ts` + source sentinel check + live `/login` & `/projects` audit | `docs/screens/components.md`, `chrome/top-nav.md` |
| `UIA-16` | Docs/CI | All Phase 0 `Designed` docs flip cleanly to `Implemented` (verified by grep sweep), zero source sentinels fail, and full CI-parity gates (`validate:docs:all`, `validate:contracts`, `lint`, `typecheck`, `test:unit`, `build`, E2E, live Chrome check) pass. | Task 16 | Full gate matrix below | All updated docs |

### Spec Artifact Contents (`.ai-factory/specs/feature-ui-cleanup.md`)
Task 0b writes `.ai-factory/specs/feature-ui-cleanup.md` containing:
1. Locked scope, precedence (`docs/` → `CLAUDE.md` → `web/CLAUDE.md` → spec), and explicit audit exclusions.
2. Full `UIA-01`..`UIA-16` traceability matrix and the Contract-Surface Decision Record above.
3. Three presentation-only Mermaid `stateDiagram-v2` state machines (explicitly stating none mutates persisted DB or run state):
   - **`useUrlFilters` lifecycle:** `Idle → Debouncing (text draft) → Navigating (aria-busy, pendingRef holds patch) → Landed (searchParams changed, pending cleared)` + `Debouncing → Navigating` (discrete control folds draft atomically) + `Debouncing|Navigating → Clearing` (timer cancelled, defaults committed).
   - **`ConfirmDialog` busy-lock lifecycle:** `Unmounted → Open (focus trapped, aria-modal=true) → BusyLocked (Escape/backdrop/close disabled) → Unmounted (focus restored to trigger, scroll unlocked)`.
   - **`SelectField` dual-mode lifecycle:** `Controlled (external value + onChange)` vs `UncontrolledForm (hidden <input name>, render-time defaultValue reconciliation including A → "" → A round-trip, internal empty-string sentinel)`.
4. Accessibility & interaction contract table (roles, keyboard interactions, focus restoration, dark/light token invariants).
5. Executable source-sentinel table (verified in Task 16).

---

## Locked Design Decisions & Architecture (SOLID / KISS / DRY)

1. **A15 — Default theme stays `light`:** `web/app/layout.tsx:45` stays `"light"`; align `web/lib/theme.tsx:45,121,123` fallbacks and docs (`web/CLAUDE.md`, `.ai-factory/rules/{frontend,base}.md`, `.ai-factory/DESCRIPTION.md`) to `"light"` + local script-free `@/lib/theme`. Zero E2E breakage.
2. **A1/A2 — HeroUI v3 styling via `primitives.ts` + wrappers (no global HeroUI token remapping in `globals.css`):**
   - Root cause of live drift: `@heroui/styles` applies `.button { rounded-3xl }` (`calc(var(--radius) * 3) = 18px` under MAIster's `--radius: 6px`) and leaves `--accent` as HeroUI blue.
   - Keep HeroUI variables in `web/styles/globals.css` untouched to avoid unreviewed visual changes on B-scope screens; fix only `.spine-graph-svg` `#d9534f` / `rgba(217, 83, 79, 0.7)` (A12).
   - Canonical scale in `web/components/ui/primitives.ts`:
     - **Button:** `sm` = `h-7 rounded-md px-2.5 text-[11px]` (28px, r=6px); `md` = `h-9 rounded-lg px-3.5 text-[12.5px]` (36px, r=10px); `lg` = `h-10 rounded-lg px-4 text-[13px]` (40px, r=10px); `isIconOnly` = `w-7` / `w-9` / `w-10` with `px-0`.
     - **Field:** `sm` = `h-8 rounded-md px-2.5 text-[11.5px]` (32px, r=6px); `md` = `h-9 rounded-lg px-3 text-[12px]` (36px, r=10px); `surface` = `"paper"` (default `bg-paper`) | `"ivory"` (`bg-ivory`, for `observatory-filter-bar.tsx`); `font` = `"mono"` | `"sans"`; `tone` = `"default"` | `"invalid"`; `multiline` = `h-auto min-h-[72px] py-2`.
     - **PageHeader `<h1>`:** `md` = `text-[30px] leading-[1.15] font-semibold tracking-[-0.025em] text-ink`; `compact` = `text-[24px] leading-[1.2] font-semibold tracking-[-0.02em] text-ink`; eyebrow uniformly uses `before:h-px before:w-[18px] before:bg-amber`.
3. **SRP / KISS / DRY architectural seams:**
   - **Pure controller separation (SRP):** `web/components/filters/url-filter-state.ts` owns all URL parsing, query serialization, default/reset-param stripping, active-filter detection, and patch merging with zero React/Next imports; `use-url-filters.ts` is a thin React/Next hook adapter using `pendingRef` + `useLayoutEffect` (matching `observatory-filter-state.tsx:72-99`).
   - **Single Modal shell (DRY):** `web/components/ui/modal.tsx` (`ModalSurface`) owns the HeroUI `Modal` forest backdrop, `aria-modal="true"` `Modal.Dialog` `render` prop, busy-lock flags, `XMarkIcon` close trigger, and optional `disableTransform` (`animate-none !will-change-auto`) — consumed by `ConfirmDialogFrame`, `ScratchLaunchPopover`, and `MobileRailDrawer`.
   - **Closed ARIA adapter map (OCP):** `web/components/navigation/tabs.tsx` selects container/item ARIA props from a `satisfies Record<TabsMode, ...>` map (`tabs | nav | radio | group`) while staying RSC-safe (no `"use client"`).
   - **Hybrid A4 boundary (KISS):** Build `TextField`, `SearchField`, `TextareaField`; migrate shared form inputs (`key-value-rows.tsx`) to `TextField`; replace shared exported field constants (`git-panel-kit.tsx`, `knowledge-view.tsx`) and all ~23 local `inputClass`/`fieldClass`/`INPUT_CLASS`/`FIELD_CLS` strings with `fieldRecipe(...)`; leave full modal JSX rewrites to B-scope feature PRs.
4. **HeroUI v3.2.6 compound invariants (verified in `@heroui/react@3.2.6` `.d.ts`):**
   - `Checkbox` and `Switch` REQUIRE `Checkbox.Content` / `Switch.Content` (`<label>` + visually hidden `<input>`). `data-selected` lives on `Switch` and `Switch.Content`, NOT `Switch.Control`/`Switch.Thumb`.
   - `Modal.Dialog` requires explicit `render` prop emitting `aria-modal="true"` (preserves `scratch-launch-popover.tsx:80` hotkey guard).
   - `Modal.Container` enter/exit animations set `zoom-in-105` + `will-change-[opacity,transform]` (`modal.css:102-136`) — `disableTransform` overrides `animate-none !will-change-auto` for `ScratchLaunchPopover`.
5. **Explicit audit exclusions (verified in codebase):**
   - **A3:** `mcp/mcp-select.tsx`, `workbench/branch-select.tsx`, `flows/node-form/multi-select-field.tsx` stay specialized (only internal filter `<input>` uses `fieldRecipe`).
   - **A4 false positive:** `runs/run-transcript-history.tsx:1268` (`controlClass` is on HeroUI `<Button>`, not an input) and `frontmatter-artifact-editor.tsx:154` (wrapper flex container).
   - **A10 false positive:** `board/panels/repo-files-panel.tsx:45` (`STATE_CLASS` is a dashed empty-state box, not a chip).
   - **A11:** `workbench/lifecycle-actions.tsx` stays as the documented custom dialog exception (`web/CLAUDE.md:1059`). `feedback/use-modal-focus-trap.ts` (6 remaining B-scope callers) and `use-modal-a11y.ts` (8 remaining B-scope callers) remain until B-scope migrates those modals.
   - **A12:** `app/layout.tsx:25-26` (`viewport.themeColor`), `app/icon.svg`, `flows/code-editor-inner.tsx` (CodeMirror theme), `flows/node-form/node-side-form.tsx:1673` (`<input type="color">` default `#000000`), `scratch/scratch-launcher.tsx:269` (Claude brand orange `#f27f4c`), and test fixture strings.

---

## TDD Execution Contract

Every behavioral task (**Tasks 1–15**) MUST execute in strict **RED → GREEN → Refactor** order:

1. **RED:** Write the named failing test(s) covering the task's `UIA-*` requirement(s) and non-trivial edge cases BEFORE modifying production code. Run the focused test command and confirm it fails on the missing/broken behavior (not an import or syntax mistake).
2. **GREEN:** Write the smallest, cleanest SOLID/KISS/DRY production implementation that satisfies the requirement and turns the RED test GREEN.
3. **Refactor:** Remove duplication, extract shared helpers/recipes where justified, run `pnpm --filter maister-web exec eslint <touched-files>` (0 warnings) and `pnpm --filter maister-web typecheck` (0 errors), then re-run the owning suite + affected existing tests.
4. **Anti-bloat / anti-overlap test rules:**
   - **Zero trivial/tautological tests:** Never assert a copy-pasted raw Tailwind class string against itself, never test React prop forwarding without behavioral meaning, and never duplicate identical happy-path tests across wrapper and caller.
   - **Layer separation:** Pure logic (`url-filter-state.ts`, `primitives.ts`, `color-tokens` scanner, SSR markup of RSC primitives) runs in fast **Node** tests (`*.test.ts`); interactive DOM/focus/keyboard/timer/router wiring runs in **jsdom** (`// @vitest-environment jsdom`, `*.dom.test.ts`); real CSS computed geometry, transform anchoring, and full route navigation run in **Playwright / Chrome DevTools**.
   - **Mutation proof for static guards:** Every static source guard (`color-tokens.test.ts`) MUST include positive synthetic violation cases proving the guard actually fails when a banned pattern appears.
   - **Glob compliance:** Every new test file MUST be `*.test.ts` (matching `web/vitest.workspace.ts` — NEVER `*.test.tsx`) and appear in `vitest list --project unit`.

---

## Files to Touch

### Create — SDD Specification (1 file)
| File | Task | Role |
| --- | --- | --- |
| `.ai-factory/specs/feature-ui-cleanup.md` | 0b | Branch SSOT: `UIA-01`..`UIA-16` traceability matrix, Contract-Surface Decision Record, Mermaid state diagrams, a11y matrix, source sentinels |

### Create — New Implementation Files (13 files)
| File | Task | Role |
| --- | --- | --- |
| `web/components/ui/primitives.ts` | 3 (A1) | RSC-safe `tv()` recipes: `buttonRecipe`, `fieldRecipe`, `chipRecipe`, `pageHeaderRecipe`, `modalRecipe` |
| `web/components/ui/button.tsx` | 4 (A2) | HeroUI `Button` wrapper (`buttonRecipe`, `type="button"` default, forest tokens) |
| `web/components/ui/select-field.tsx` | 5 (A3) | HeroUI `Select` + `ListBox` wrapper (`options[]`, controlled + uncontrolled GET-form reconciliation, `""` sentinel) |
| `web/components/ui/text-field.tsx` | 6 (A4) | HeroUI `TextField`, `SearchField` (with `ClearButton`), `TextareaField` wrappers |
| `web/components/ui/checkbox-field.tsx` | 7 (A5) | HeroUI v3.2.6 `CheckboxField` and `SwitchField` (with mandatory `*.Content` subcomponents) |
| `web/components/filters/clear-filters-button.tsx` | 8 (A7) | Conditional clear-filters button/link (`XMarkIcon`, hidden when `active={false}`) |
| `web/components/filters/url-filter-state.ts` | 9 (A6) | Pure React-free URL filter parser, canonical URL builder, active check, and patch merger (SRP) |
| `web/components/filters/use-url-filters.ts` | 9 (A6) | Thin URL-synced hook (`router.replace`, 300ms debounce, `pendingRef` composition, mid-debounce merge, timer cleanup) |
| `web/components/filters/filter-bar.tsx` | 9 (A6) | Responsive filter toolbar with `aria-busy`, `role="status"` pending indicator, and `ClearFiltersButton` |
| `web/components/navigation/cursor-pager.tsx` | 10 (A8) | RSC-safe uniform cursor pager (First / Prev / Next + `pageExpired` banner; suppresses empty `<nav>`) |
| `web/components/ui/status-chip.tsx` | 12 (A10) | RSC-safe `StatusChip` (`span` or `Link`) + `statusChipClass` recipe (dark-mode-safe forest tones) |
| `web/components/ui/modal.tsx` | 13a (A11) | DRY HeroUI `ModalSurface` shell (`aria-modal="true"`, busy-lock flags, `disableTransform`, `XMarkIcon` close trigger) |
| `web/components/ui/page-header.tsx` | 14 (A13) | RSC-safe `PageHeader` unifying amber-dash eyebrow, `md`/`compact` `<h1>`, subtitle, actions, and `below` slots |

### Create — New Unit & DOM Test Files (18 files, all `*.test.ts` per `web/vitest.workspace.ts`)
| File | Task | Environment | Non-overlapping Focus |
| --- | --- | --- | --- |
| `web/styles/__tests__/color-tokens.test.ts` | 1 (A12) | `node` | Mutation-proven scanner + full repo `--status-red`/hex guard |
| `web/lib/__tests__/theme-default.test.ts` | 2 (A15) | `node` | `useTheme()` & SSR fallback default `"light"` |
| `web/components/ui/__tests__/primitives.test.ts` | 3 (A1) | `node` | Recipe invariant matrix (heights, radii, square icon-only, zero `rounded-3xl`/hex) |
| `web/components/ui/__tests__/button.dom.test.ts` | 4 (A2) | `jsdom` | `type="button"` default, `onPress`/`onClick`, `isDisabled`/`isPending`, `isIconOnly` a11y |
| `web/components/ui/__tests__/select-field.dom.test.ts` | 5 (A3) | `jsdom` | Controlled selection, uncontrolled hidden `<input>`, `defaultValue` `"a"→""→"a"` round-trip, `""` `"All"` sentinel, keyboard |
| `web/components/ui/__tests__/text-field.dom.test.ts` | 6 (A4) | `jsdom` | `TextField` + `<datalist>`, `SearchField` `ClearButton`/`onClear`, `TextareaField`, invalid `FieldError`/`aria-invalid` |
| `web/components/ui/__tests__/checkbox-field.dom.test.ts` | 7 (A5) | `jsdom` | Real `<input>` in a11y tree (`display !== "none"`), Space toggle, `Switch.Content` role `"switch"`, `isIndeterminate`, `name`/`value` |
| `web/components/filters/__tests__/clear-filters-button.dom.test.ts` | 8 (A7) | `jsdom` | `active={false}` returns `null`, `active={true}` button `onClear` & `href` link modes |
| `web/components/filters/__tests__/url-filter-state.test.ts` | 9 (A6) | `node` | Pure parsing, `page`/`cursor` strip, `preserveParams`, default stripping, zero stray `?`, patch composition |
| `web/components/filters/__tests__/use-url-filters.dom.test.ts` | 9 (A6) | `jsdom` | Same-tick `pendingRef` composition, mid-debounce select atomic merge, clear cancels debounce, back/forward `"a"→""→"a"` |
| `web/components/filters/__tests__/filter-bar.dom.test.ts` | 9 (A6) | `jsdom` | `aria-busy`, `role="status"` pending indicator, conditional `ClearFiltersButton` integration |
| `web/components/navigation/__tests__/cursor-pager.test.ts` | 10 (A8) | `node` | SSR link modes, empty `<nav>` suppression, `pageExpired` `role="status"` banner |
| `web/components/ui/__tests__/status-chip.test.ts` | 12 (A10) | `node` | All 6 dark-mode-safe tones, pill/tag shapes, `href` `<Link>` mode, `data-*` passthrough |
| `web/components/ui/__tests__/modal.dom.test.ts` | 13a (A11) | `jsdom` | `ModalSurface` `aria-modal="true"`, `aria-labelledby`, busy lock (Escape incl. non-bubbling `document`, backdrop, close), `disableTransform`, focus restore |
| `web/components/chrome/__tests__/scratch-launch-popover.dom.test.ts` | 13b (A11) | `jsdom` | `Cmd/Ctrl+K` hotkey & `[aria-modal="true"]`/input guards, focus trap, Escape, non-transform container |
| `web/components/chrome/__tests__/mobile-rail-drawer.dom.test.ts` | 13b (A11) | `jsdom` | Open/Escape/focus restore to `mobile-rail-toggle`, pathname auto-close, unmounted when closed |
| `web/components/ui/__tests__/page-header.test.ts` | 14 (A13) | `node` | Amber-dash eyebrow, `md` (`30px`) vs `compact` (`24px`) `<h1>`, subtitle, actions, `below` slot |
| `web/app/__tests__/metadata-auth.test.ts` | 14 (A13) | `node` | Dynamic `generateMetadata` never leaks private project/record/assignment titles when unauthenticated/unauthorized/missing |

### Delete (1 file)
| File | Task | Reason |
| --- | --- | --- |
| `web/components/board/panels/use-modal-focus-trap.ts` | 13b (A11) | Redundant 1-line re-export of `@/components/feedback/use-modal-focus-trap` |

### Modify (Existing Source, Config, i18n, Test, and Doc Files)

- **Package, Theme, Styles & i18n (Tasks 1, 2, 3, 8):**
  - `web/package.json` (move `tailwind-variants: "3.3.1"` to `dependencies`) + `pnpm-lock.yaml` (if updated by `pnpm install`)
  - `web/lib/theme.tsx` (align SSR & fallback defaults to `"light"`)
  - `web/styles/globals.css` (replace 9× `#d9534f` / `rgba(217, 83, 79, 0.7)` in `.spine-graph-svg` with `var(--danger)`)
  - `web/messages/en.json`, `web/messages/ru.json` (add 6 keys under `common`: `clearFilters`, `firstPage`, `previousPage`, `nextPage`, `pageExpired`, `filtering`)

- **A12 (`--status-red` — 5 files):**
  - `web/components/inbox/hitl-card.tsx` (also Task 12)
  - `web/components/inbox/hitl-panel.tsx` (also Task 12)
  - `web/components/inbox/decision-card.tsx`
  - `web/components/portfolio/decisions-summary.tsx`
  - `web/components/board/run-hitl-response.tsx`

- **A12 (hardcoded hex / raw red cleanup — 37 files; deduplicated across tasks):**
  - `web/components/account/password-form.tsx`
  - `web/components/account/personal-tokens-panel.tsx`
  - `web/components/account/profile-form.tsx`
  - `web/components/admin/user-create-modal.tsx` (also Task 6)
  - `web/components/admin/user-edit-modal.tsx` (also Task 6)
  - `web/components/auth/auth-card.tsx` (also Tasks 7, 11, 15)
  - `web/components/auth/change-password-form.tsx`
  - `web/components/auth/spine-graph.tsx`
  - `web/components/board/flight-card.tsx`
  - `web/components/board/hitl-decision-controls.tsx`
  - `web/components/board/panels/mcp-modal.tsx` (also Tasks 6, 13b)
  - `web/components/board/run-takeover-actions.tsx`
  - `web/components/project/project-members-panel.tsx` (also Task 6)
  - `web/components/projects/new-project-form.tsx` (also Task 11)
  - `web/components/run-transcript/transcript-view.tsx`
  - `web/components/runs/auto-promotion-panel.tsx`
  - `web/components/runs/checkout-context.tsx`
  - `web/components/runs/node-interrupt-controls.tsx`
  - `web/components/runs/node-interrupt-trigger.tsx`
  - `web/components/runs/review-panel.tsx`
  - `web/components/runs/run-continuation-actions.tsx`
  - `web/components/runs/run-inspector.tsx`
  - `web/components/scratch/scratch-composer.tsx`
  - `web/components/scratch/scratch-conversation.tsx`
  - `web/components/scratch/scratch-inspector-actions.tsx`
  - `web/components/scratch/scratch-launcher.tsx` (L1138 danger only; preserve L269 Claude brand orange)
  - `web/components/scratch/scratch-permission-panel.tsx`
  - `web/components/settings/acp-runner-modal.tsx` (also Task 6)
  - `web/components/settings/acp-runners-panel.tsx`
  - `web/components/settings/evaluations/evaluations-settings.tsx`
  - `web/components/settings/evaluations/judge-panel-modal.tsx`
  - `web/components/settings/key-value-rows.tsx` (also Tasks 4, 6)
  - `web/components/settings/mcp-server-modal.tsx` (also Task 6)
  - `web/components/settings/model-autocomplete.tsx` (also Task 6)
  - `web/components/studio/local-package-editor.tsx`
  - `web/components/workbench/diff-view.tsx`
  - `web/components/workbench/lifecycle-actions.tsx` (also Task 6 `inputClass` only — preserve custom modal exception)

- **Shared & Direct Consumer Migrations (Tasks 4–15, additional files not listed above — 50 files):**
  - `web/components/settings/add-button.tsx` (Task 4)
  - `web/components/work/work-table.tsx` (Task 5 — replace `FilterSelect`)
  - `web/components/activity/activity-feed.tsx` (Task 5 — replace `FilterSelect`)
  - `web/components/admin/scheduler-job-edit-modal.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/admin/scheduler-jobs-table.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/admin/users-table.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/schedules/schedule-edit-modal.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/settings/package-source-modal.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/board/panels/auto-promotion-lane-modal.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/board/panels/mcp-bind-dialogs.tsx` (Task 6 `fieldRecipe`, Task 13b import repoint)
  - `web/components/board/panels/agents-attach-edit-modal.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/board/panels/dependency-declarations.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/webhooks/subscription-modal.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/flows/artifact-editors/frontmatter-artifact-editor.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/flows/artifact-editors/form-schema-builder.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/flows/edge-connect-modal.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/flows/node-form/reference-combobox.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/flows/node-form/string-list-field.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/flows/node-form/multi-select-field.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/flows/node-form/gate-form.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/flows/node-form/schema-ref-field.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/flows/node-form/flow-metadata-form.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/flows/node-form/node-side-form.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/mcp/mcp-select.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/workbench/git-panel-kit.tsx` (Task 6 — `inputClass` backed by `fieldRecipe`)
  - `web/components/workbench/handoff-branch-form.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/board/evidence-graph.tsx` (Task 6 `fieldRecipe`, Task 8 `ClearFiltersButton`)
  - `web/components/observatory/observatory-filter-bar.tsx` (Task 6 — `fieldRecipe({ size: "md", surface: "ivory" })`)
  - `web/components/brain/knowledge-view.tsx` (Task 6 `knowledgeFieldClass`, Task 14 `PageHeader`)
  - `web/components/brain/knowledge-decision-controls.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/brain/company-grant-form.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/brain/knowledge-proposal-form.tsx` (Task 6 — `fieldRecipe`)
  - `web/components/board/panels/auto-promotion-settings-control.tsx` (Task 7 — fix missing `Switch.Content` via `SwitchField`)
  - `web/components/navigation/tabs.tsx` (Task 11 — closed `ARIA_MODE_ADAPTERS`, `size`, `tone`, `prefetch`, `testId`)
  - `web/components/board/board-tools.tsx` (Task 11 — layout switcher to `Tabs mode="group"`)
  - `web/components/automations/automations-panel.tsx` (Task 11 — type segments to `Tabs mode="group"`)
  - `web/components/inbox/proposal-reviews.tsx` (Task 11 — `Tabs mode="nav"`, fix stray `?` + C5 `kind` clear bug)
  - `web/components/chrome/home-switch.tsx` (Task 11 — `Tabs mode="nav"`)
  - `web/components/brain/project-brain-panel.tsx` (Task 12 — `StatusChip`)
  - `web/components/runs/run-header.tsx` (Task 12 — `StatusChip` + dark-mode status tones)
  - `web/components/feedback/confirm-dialog.tsx` (Task 13b — `ModalSurface`)
  - `web/components/feedback/confirm-dialog-frame.tsx` (Task 13b — `ModalSurface` + `XMarkIcon`)
  - `web/components/chrome/scratch-launch-popover.tsx` (Task 13b — `ModalSurface disableTransform` + `PlusIcon`/`XMarkIcon`)
  - `web/components/chrome/mobile-rail-drawer.tsx` (Task 13b — `ModalSurface placement="left-drawer"` + `Button`)
  - `web/components/logo.tsx` (Task 15 — export `LogoMark`)
  - `web/components/portfolio/empty-state.tsx` (Task 15 — `LogoMark`, `PlusIcon`, `ArrowRightIcon`)
  - `web/components/portfolio/density-toggle.tsx` (Task 15 — Heroicons)
  - `web/components/portfolio/project-card.tsx` (Task 15 — `CheckIcon`, `BoltIcon`, `ArrowRightIcon`, `StarIcon`)
  - `web/components/chrome/user-menu.tsx` (Task 15 — `ChevronDownIcon`)
  - `web/lib/queries/project.ts` (Task 14 — optional `React.cache` wrapper for `getProjectBySlug` / lightweight slug→`{id, name}` helper so `generateMetadata` + `page.tsx` execute 1 DB query)

- **A13 (`PageHeader` + missing `<title>` metadata — 21 page files):**
  - `web/app/(app)/page.tsx` (`PageHeader`)
  - `web/app/(app)/work/page.tsx` (`PageHeader`)
  - `web/app/(app)/activity/page.tsx` (`PageHeader`)
  - `web/app/(app)/inbox/page.tsx` (`PageHeader`)
  - `web/app/(app)/projects/page.tsx` (`PageHeader` + static `generateMetadata`)
  - `web/app/(app)/projects/[slug]/page.tsx` (compact `PageHeader` + auth-first cached `generateMetadata`)
  - `web/app/(app)/runs/page.tsx` (`PageHeader`)
  - `web/app/(app)/admin/users/page.tsx` (`PageHeader`)
  - `web/app/(app)/specialist-assignments/page.tsx` (`PageHeader` + static `generateMetadata` + Task 10 `CursorPager`)
  - `web/app/(app)/specialist-assignments/[assignmentId]/page.tsx` (`PageHeader` + auth-safe `generateMetadata`)
  - `web/app/change-password/page.tsx` (static `generateMetadata`)
  - `web/app/(app)/knowledge/page.tsx` (static `generateMetadata`)
  - `web/app/(app)/knowledge/memory/page.tsx` (static `generateMetadata`)
  - `web/app/(app)/knowledge/reviews/page.tsx` (static `generateMetadata`)
  - `web/app/(app)/knowledge/proposals/page.tsx` (static `generateMetadata`)
  - `web/app/(app)/knowledge/proposals/new/page.tsx` (static `generateMetadata`)
  - `web/app/(app)/knowledge/proposals/[proposalId]/page.tsx` (auth-safe `generateMetadata`)
  - `web/app/(app)/knowledge/[recordId]/page.tsx` (auth-safe `generateMetadata`)
  - `web/app/(app)/knowledge/[recordId]/correct/page.tsx` (auth-safe `generateMetadata`)
  - `web/app/(app)/knowledge/witnesses/[witnessId]/page.tsx` (auth-safe `generateMetadata`)
  - `web/app/(app)/knowledge/results/[runId]/[revision]/page.tsx` (`PageHeader` + auth-safe `generateMetadata`)

- **Existing Tests Updated or Regression-Verified (5 enumerated files):**
  - `web/components/navigation/__tests__/tabs.test.ts` (extend for 4 ARIA modes + `size`/`tone`/`prefetch`/`testId`)
  - `web/components/inbox/__tests__/proposal-reviews.dom.test.ts` (add C5 `kind` clear + active state + no stray `?` assertions)
  - `web/components/feedback/__tests__/confirm-dialog-frame.test.ts` (update backdrop busy assertion if HeroUI `Modal.Backdrop` uses `isDismissable={false}` instead of `<button disabled="">`, preserving `role="dialog"`, `aria-modal="true"`, `aria-labelledby`, disabled close trigger & confirm child)
  - `web/components/agents/__tests__/human-assessment-form.dom.test.ts` (verify L97 non-bubbling `document` Escape + L210 `aria-labelledby` stay green without weakening assertions)
  - `web/components/board/__tests__/project-tabs.test.ts` (verify `projectTabs.props.children.props.items` remains untouched)

- **Documentation (Phase 0 `Designed` → Phase 5 `Implemented` — 11 files):**
  - `docs/screens/components.md`
  - `docs/screens/README.md`
  - `docs/screens/chrome/launch-dialog.md`
  - `docs/screens/chrome/top-nav.md`
  - `docs/screens/inbox.md`
  - `docs/screens/company-brain.md`
  - `docs/screens/specialist-assignments.md`
  - `web/CLAUDE.md`
  - `.ai-factory/rules/frontend.md`
  - `.ai-factory/rules/base.md`
  - `.ai-factory/DESCRIPTION.md`

---

## Commit Plan

- **Commit 1** (after Tasks `0a`–`0b`): `docs(web): specify A-scope UI primitives SDD contract and freeze screen docs`
- **Commit 2** (after Tasks `1`–`2`): `fix(web): replace undefined status-red and hardcoded hex tokens, align light theme default`
- **Commit 3** (after Tasks `3`–`7`): `feat(web): add HeroUI tv() primitives layer and core form field wrappers (A1–A5)`
- **Commit 4** (after Tasks `8`–`12`): `feat(web): add FilterBar, ClearFiltersButton, CursorPager, StatusChip and 4-mode Tabs (A6–A10)`
- **Commit 5** (after Tasks `13a`–`15`): `refactor(web): add ModalSurface, migrate shared modals, unify PageHeader/metadata and Heroicons (A11, A13–A14)`
- **Commit 6** (after Task `16`): `docs(web): flip A-scope UI primitives to Implemented and record verification evidence`

---

## Tasks

### Phase 0: Pre-flight Baseline & SDD Contract Freeze

- [x] **Task 0a: Pre-flight worktree setup & executable baseline capture**
  - **Requirements:** `UIA-16`
  - **Depends on:** none
  - **Files:** none (read-only baseline + worktree `node_modules` install)
  - **Deliverable:** Run `pnpm install --frozen-lockfile` in `/Users/kaa/Work/dev/github/mAIster-worktrees/ui-cleanup` so `web/node_modules` exists. Capture exact baseline counts for `pnpm --filter maister-web exec eslint .`, `NODE_OPTIONS=--max-old-space-size=6144 pnpm --filter maister-web typecheck`, `pnpm --filter maister-web test:unit`, `CI=true pnpm validate:docs:all`, and `CI=true pnpm validate:contracts`. Confirm with `vitest list --project unit` that all planned test path patterns (`styles/__tests__/*.test.ts`, `lib/__tests__/*.test.ts`, `components/**/__tests__/*.test.ts`, `app/__tests__/*.test.ts`) are matched by `web/vitest.workspace.ts` — note: check `app/__tests__/*.test.ts` specifically against `app/**/__tests__/**/*.test.ts`!
  - **Acceptance:** `web/node_modules` installed cleanly; baseline ESLint warning count and test totals recorded; every planned test path pattern confirmed runnable in `unit` project before writing a single test.
  - **Logging & Observability:** Record baseline counts in task notes; zero code changes or `console.*` instrumentation.
  - **Baseline recorded (2026-11-29):** `pnpm install --frozen-lockfile` (+1219 pkgs, exit 0); `typecheck` (0 errors); `eslint .` (0 errors, 4532 baseline warnings); `validate:contracts` (28/28 pass); `validate:docs:all` (615/615 mermaid, 1151 ADR anchors, 5404 links, 199 indexed files, erd.dbml current).

- [x] **Task 0b: Author SDD specification SSOT and freeze screen/chrome docs (`Designed`)**
  - **Requirements:** `UIA-01`..`UIA-16`
  - **Depends on:** Task 0a
  - **Files:** new `.ai-factory/specs/feature-ui-cleanup.md`; `docs/screens/components.md`, `docs/screens/README.md`, `docs/screens/chrome/launch-dialog.md`, `docs/screens/chrome/top-nav.md`, `docs/screens/inbox.md`, `docs/screens/company-brain.md`, `docs/screens/specialist-assignments.md`.
  - **Deliverable:** Create `.ai-factory/specs/feature-ui-cleanup.md` containing the complete `UIA-01`..`UIA-16` traceability matrix, the 8-row Contract-Surface Decision Record, the 3 presentation-only Mermaid `stateDiagram-v2` diagrams (`useUrlFilters`, `ConfirmDialog`, `SelectField`), the accessibility/interaction matrix, and the source-sentinel checklist. Update `docs/screens/components.md` and the 6 affected screen/chrome docs up front with the frozen `Designed` contract (explicitly documenting exclusions: `lifecycle-actions.tsx`, `mcp-select.tsx`, `branch-select.tsx`, `multi-select-field.tsx`, `editor-top-bar.tsx`, `code-editor-inner.tsx`).
  - **Acceptance:** Every `UIA-*` requirement has 1:1 source anchor, RED test, GREEN test, and observable acceptance criterion; every Mermaid diagram parses cleanly; `CI=true pnpm validate:docs:all` and `CI=true pnpm validate:contracts` pass with 0 errors.
  - **Logging & Observability:** Document that client UI emits zero `console.*` and relies on accessible live regions (`aria-busy`, `role="status"`, `role="alert"`).
  - **Phase 0 exit gate:** `CI=true pnpm validate:docs:all` green; `CI=true pnpm validate:contracts` green; `vitest list --project unit` confirms planned globs.
<!-- Commit checkpoint: Tasks 0a–0b -->

### Phase 1: Confirmed Color Token & Theme Default Fixes (A12, A15)

- [x] **Task 1: Fix `--status-red` and replace hardcoded hex colors with forest tokens (A12)**
  - **Requirements:** `UIA-01`
  - **Depends on:** Task 0b
  - **Files:** `web/styles/__tests__/color-tokens.test.ts`, `web/styles/globals.css`, the 5 `--status-red` files (`hitl-card.tsx`, `hitl-panel.tsx`, `decision-card.tsx`, `decisions-summary.tsx`, `run-hitl-response.tsx`), and the 37 listed hex/raw-red `.tsx` files.
  - **RED → GREEN → Refactor:**
    - **RED:** Create `web/styles/__tests__/color-tokens.test.ts` exporting/testing a pure `scanColorTokenViolations(source, filePath)` scanner. Include (1) synthetic mutation tests asserting the scanner flags `--status-red`, `#d9534f`, `#b5332b`, `rgb(239_68_68)` and allows exact documented exemptions (`viewport.themeColor`, `app/icon.svg`, `code-editor-inner.tsx`, `<input type="color">` default `#000000`, `scratch-launcher.tsx` Claude brand orange `#f27f4c`), and (2) live scan over `web/components/`, `web/app/`, and `.spine-graph-svg` in `web/styles/globals.css`. Run it and confirm it fails RED on the current 7 `--status-red` + hex violations.
    - **GREEN:** Replace all 7 `--status-red` refs with `--danger` / `text-danger` / `border-l-danger` / `bg-danger` / `bg-danger-soft`; replace the 9 `.spine-graph-svg` rules in `globals.css:440-531` with `var(--danger)` / `color-mix(in oklab, var(--danger) 70%, transparent)`; replace hardcoded hex/`rgb(239_68_68)` across all 37 `.tsx` files with semantic forest tokens (`text-danger`, `border-danger/40`, `bg-danger-soft`, `bg-danger`, `text-good`).
    - **Refactor:** Verify zero whole-file exemptions were added for replaceable files; keep line/pattern exemptions minimal and documented.
  - **Acceptance:** `color-tokens.test.ts` passes (both synthetic mutation proofs and full repo scan = 0 violations); `hitl-panel.test.ts` & `hitl-card.test.ts` stay green.
  - **Logging & Observability:** Zero `console.*`; guard reports exact `file:line` and matched token on any future regression.

- [x] **Task 2: Align canonical `light` default theme across runtime fallbacks and docs (A15)**
  - **Requirements:** `UIA-02`
  - **Depends on:** Task 0b
  - **Files:** `web/lib/__tests__/theme-default.test.ts`, `web/lib/theme.tsx`, `web/CLAUDE.md`, `.ai-factory/rules/frontend.md`, `.ai-factory/rules/base.md`, `.ai-factory/DESCRIPTION.md`.
  - **RED → GREEN → Refactor:**
    - **RED:** Create `web/lib/__tests__/theme-default.test.ts` asserting `useTheme()` outside-provider fallback returns `{ resolvedTheme: "light", theme: "light" }` and SSR `systemTheme()` fallback returns `"light"` (fails RED against current `"dark"` defaults in `web/lib/theme.tsx:45,121,123`).
    - **GREEN:** Update `web/lib/theme.tsx:45,121,123` to `"light"` while keeping `web/app/layout.tsx:45` unchanged (`"light"` default when cookie unset); update stale `dark` / `next-themes` references in `web/CLAUDE.md`, `.ai-factory/rules/frontend.md`, `.ai-factory/rules/base.md`, and `.ai-factory/DESCRIPTION.md`.
    - **Refactor:** Extract `const DEFAULT_THEME: Theme = "light"` in `web/lib/theme.tsx` (DRY single source of default inside the module).
  - **Acceptance:** `theme-default.test.ts` and `theme-switch.test.ts` pass; `rg "defaultTheme.*dark|default \`dark\`" web/CLAUDE.md .ai-factory/rules/ .ai-factory/DESCRIPTION.md` returns 0 matches.
  - **Logging & Observability:** Zero `console.*`; cookie persistence errors remain safely contained.
  - **Phase 1 exit gate:** `pnpm --filter maister-web test:unit styles/__tests__/color-tokens.test.ts lib/__tests__/theme-default.test.ts components/inbox/__tests__/ components/chrome/__tests__/theme-switch.test.ts`; `NODE_OPTIONS=--max-old-space-size=6144 pnpm --filter maister-web typecheck`; `pnpm --filter maister-web exec eslint <phase-1-files>` (0 warnings).
<!-- Commit checkpoint: Tasks 1–2 -->

### Phase 2: Primitives Foundation & Core Form Controls (A1–A5)

- [x] **Task 3: Create `web/components/ui/primitives.ts` and promote `tailwind-variants` to runtime `dependencies` (A1)**
  - **Requirements:** `UIA-03`
  - **Depends on:** Task 1
  - **Files:** `web/package.json`, `pnpm-lock.yaml` (if changed), `web/components/ui/primitives.ts`, `web/components/ui/__tests__/primitives.test.ts`.
  - **RED → GREEN → Refactor:**
    - **RED:** Create `web/components/ui/__tests__/primitives.test.ts` asserting invariants across ALL variant × size combinations of `buttonRecipe`, `fieldRecipe`, `chipRecipe`, `pageHeaderRecipe`, `modalRecipe`: explicit height (`h-7`/`h-9`/`h-10` for buttons; `h-8`/`h-9` or `min-h-[72px]` for fields), canonical radius (`rounded-md`/`rounded-lg`/`rounded-full`, NEVER `rounded-3xl`), square `isIconOnly` (`w-7`/`w-9`/`w-10`), `fieldRecipe` `surface: "paper" | "ivory"`, zero literal `#hex`, and `web/package.json` `dependencies["tailwind-variants"]` present. Fails RED before module exists.
    - **GREEN:** Move `"tailwind-variants": "3.3.1"` from `devDependencies` to `dependencies` in `web/package.json` and create RSC-safe `web/components/ui/primitives.ts` (no `"use client"`).
    - **Refactor:** Ensure zero duplicated base token strings across recipes; verify strict TypeScript `VariantProps` exports.
  - **Acceptance:** `primitives.test.ts` green; `tailwind-variants` is in `dependencies` (not `devDependencies`); module imports cleanly in Node without DOM/client context.
  - **Logging & Observability:** Pure deterministic class recipes; zero runtime logs.

- [x] **Task 4: Create `Button` wrapper and migrate shared settings buttons (A2)**
  - **Requirements:** `UIA-04`
  - **Depends on:** Task 3
  - **Files:** `web/components/ui/button.tsx`, `web/components/ui/__tests__/button.dom.test.ts`, `web/components/settings/add-button.tsx`, `web/components/settings/key-value-rows.tsx`.
  - **RED → GREEN → Refactor:**
    - **RED:** Create `web/components/ui/__tests__/button.dom.test.ts` (`// @vitest-environment jsdom`) asserting: default `type="button"` (prevents accidental form submits), `onPress` and `onClick` invocation, `isDisabled`/`disabled` and `isPending` block callbacks, `size="sm"|"md"|"lg"` emits `h-7`/`h-9`/`h-10` + `rounded-md`/`rounded-lg` (never `rounded-3xl`), `isIconOnly` forwards `aria-label` cleanly, and zero React console errors/warnings during render.
    - **GREEN:** Implement `web/components/ui/button.tsx` (`"use client"`) over HeroUI `Button` + `buttonRecipe`; migrate `add-button.tsx` (`variant="primary" size="lg"` + `PlusIcon`) and Add/Remove buttons in `key-value-rows.tsx`.
    - **Refactor:** Keep prop interface minimal (KISS — single `variant`/`size`/`isIconOnly`/`fullWidth` API, no redundant wrapper layers).
  - **Acceptance:** `button.dom.test.ts` and existing `key-value-rows.dom.test.ts` pass; zero raw `<button>` tags remain in `add-button.tsx` and `key-value-rows.tsx`.
  - **Logging & Observability:** Zero `console.*`; test spies on `console.error` to assert zero React/RAC warnings.

- [x] **Task 5: Create `SelectField` and replace `FilterSelect` duplicates (A3)**
  - **Requirements:** `UIA-05`
  - **Depends on:** Task 3
  - **Files:** `web/components/ui/select-field.tsx`, `web/components/ui/__tests__/select-field.dom.test.ts`, `web/components/work/work-table.tsx`, `web/components/activity/activity-feed.tsx`.
  - **RED → GREEN → Refactor:**
    - **RED:** Create `web/components/ui/__tests__/select-field.dom.test.ts` (`// @vitest-environment jsdom`) testing: (1) controlled `value` + `onChange(next)` selection, (2) empty-string `""` `"All"` option selection and round-trip (`"" → "alpha" → ""`), (3) uncontrolled GET-form mode (`name` + `defaultValue`) rendering `<input type="hidden" name={name} value={current} />` whose value updates on selection, (4) render-time reconciliation when external `defaultValue` prop changes (`"alpha" → "" → "alpha"` — closes the Saved View / Back-Forward staleness bug!), (5) `isDisabled` and visible `<Label>`/`aria-label` with zero RAC a11y warnings.
    - **GREEN:** Implement `web/components/ui/select-field.tsx` (`"use client"`) over HeroUI `Select` + `ListBox` + `Label` + `fieldRecipe` with typed `options: readonly SelectOption[]`, internal `EMPTY_OPTION_KEY` sentinel mapping `""` ↔ sentinel transparently, and render-time `prevDefault !== defaultValue` state reconciliation (no `useEffect`). Replace duplicated `FilterSelect` in `work-table.tsx:259-284` and `activity-feed.tsx:69-94`.
    - **Refactor:** Delete both local `FilterSelect` functions; verify `work-table` and `activity-feed` GET forms serialize identical query param names (`project`, `stage`, `group`, `actor`, `kind`).
  - **Acceptance:** `select-field.dom.test.ts` green; `rg "function FilterSelect" web/components` returns 0 matches; `work-table` and `activity-feed` preserve exact GET form param serialization.
  - **Logging & Observability:** Zero `console.*`; test asserts zero RAC missing-label warnings.

- [x] **Task 6: Create `TextField` / `SearchField` / `TextareaField` and consolidate local `inputClass` copies via `fieldRecipe` (A4 — Hybrid)**
  - **Requirements:** `UIA-06`
  - **Depends on:** Tasks 3, 4
  - **Files:** `web/components/ui/text-field.tsx`, `web/components/ui/__tests__/text-field.dom.test.ts`, `web/components/settings/key-value-rows.tsx`, `web/components/workbench/git-panel-kit.tsx`, `web/components/brain/knowledge-view.tsx`, plus the 23 local-constant files enumerated in "Files to Touch".
  - **RED → GREEN → Refactor:**
    - **RED:** Create `web/components/ui/__tests__/text-field.dom.test.ts` (`// @vitest-environment jsdom`) covering: `TextField` controlled & uncontrolled (`name`/`defaultValue`), `<datalist>` `list` forwarding, `invalid` + `errorMessage` emitting `aria-invalid` and accessible `FieldError`; `SearchField` typing + `ClearButton` click firing `onChange("")` and `onClear()`; `TextareaField` multiline rendering and invalid error state.
    - **GREEN:** Implement `web/components/ui/text-field.tsx` (`"use client"`) styled with `fieldRecipe`. Migrate `key-value-rows.tsx` inputs to `TextField` (preserving `list` `<datalist>`). Re-express `git-panel-kit.tsx:126` (`fieldRecipe({ size: "sm" })`), `knowledge-view.tsx:13` (`fieldRecipe({ size: "md", font: "sans" })`), `observatory-filter-bar.tsx:306` (`fieldRecipe({ size: "md", surface: "ivory" })`), and all 23 local `inputClass`/`fieldClass`/`selectClass`/`FIELD_CLS`/`INPUT_CLS` constants via `fieldRecipe(...)` (excluding `runs/run-transcript-history.tsx:1268` and `frontmatter-artifact-editor.tsx:154`).
    - **Refactor:** Verify zero duplicated hand-written field Tailwind class strings remain across the migrated files.
  - **Acceptance:** `text-field.dom.test.ts` and `key-value-rows.dom.test.ts` green; `fieldRecipe` is the single source of truth for field geometry across all ~26 touched files.
  - **Logging & Observability:** Zero `console.*`; invalid inputs surface accessible `FieldError` + `aria-invalid`.

- [x] **Task 7: Create `CheckboxField` & `SwitchField`, fix `/login` `peer hidden` a11y bug, and fix stale HeroUI `Switch` (A5)**
  - **Requirements:** `UIA-07`
  - **Depends on:** Task 3
  - **Files:** `web/components/ui/checkbox-field.tsx`, `web/components/ui/__tests__/checkbox-field.dom.test.ts`, `web/components/auth/auth-card.tsx`, `web/components/board/panels/auto-promotion-settings-control.tsx`.
  - **RED → GREEN → Refactor:**
    - **RED:** Create `web/components/ui/__tests__/checkbox-field.dom.test.ts` (`// @vitest-environment jsdom`) asserting: `CheckboxField` renders a real `<input type="checkbox">` with `getComputedStyle(input).display !== "none"`, toggles on click and `Space`, honors `isIndeterminate`, `isDisabled`, and `name`/`value`; `SwitchField` renders `<input role="switch">` (via mandatory `Switch.Content`), toggles `aria-checked`/selected state on click & `Space`, and propagates `data-selected` on `Switch.Content`. Also add a regression assertion proving `auth-card.tsx` has zero `peer hidden` checkboxes.
    - **GREEN:** Implement `web/components/ui/checkbox-field.tsx` (`"use client"`) using HeroUI v3.2.6 `Checkbox.Content` and `Switch.Content` with forest styling anchored on `group-data-[selected=true]`. Replace `<input type="checkbox" className="peer hidden">` in `auth-card.tsx:306-315,459-463` with `<CheckboxField>`. Replace the broken `Switch` (missing `Switch.Content`) in `auto-promotion-settings-control.tsx:177-189` with `<SwitchField>`.
    - **Refactor:** Remove obsolete custom checkbox pseudo-element CSS classes from `auth-card.tsx`.
  - **Acceptance:** `checkbox-field.dom.test.ts` green; `rg "peer hidden" web/components/auth/auth-card.tsx` returns 0 matches; `auto-promotion-settings-control.tsx` renders an accessible `<input role="switch">`.
  - **Logging & Observability:** Zero `console.*`.
  - **Phase 2 exit gate:** `pnpm --filter maister-web test:unit components/ui/__tests__/ components/settings/__tests__/key-value-rows.dom.test.ts`; `NODE_OPTIONS=--max-old-space-size=6144 pnpm --filter maister-web typecheck`; `pnpm --filter maister-web exec eslint <phase-2-files>` (0 warnings).
<!-- Commit checkpoint: Tasks 3–7 -->

### Phase 3: Shared Filtering, Pagination, Navigation & Status Primitives (A6–A10)

- [x] **Task 8: Add shared `common` i18n keys and create `ClearFiltersButton` (A7)**
  - **Requirements:** `UIA-08`
  - **Depends on:** Task 4
  - **Files:** `web/messages/en.json`, `web/messages/ru.json`, `web/components/filters/clear-filters-button.tsx`, `web/components/filters/__tests__/clear-filters-button.dom.test.ts`, `web/components/board/evidence-graph.tsx`.
  - **RED → GREEN → Refactor:**
    - **RED:** Create `web/components/filters/__tests__/clear-filters-button.dom.test.ts` (`// @vitest-environment jsdom`) asserting: returns `null` when `active={false}`; when `active={true}`, button mode invokes `onClear` once and renders `XMarkIcon` + localized label; `href` mode renders `<a href={...}>` with unified button radius (`rounded-md`/`rounded-lg`, not `rounded-3xl`).
    - **GREEN:** Add 6 EN/RU keys under `"common"` (`clearFilters`, `firstPage`, `previousPage`, `nextPage`, `pageExpired`, `filtering`) in `web/messages/{en,ru}.json`; implement `web/components/filters/clear-filters-button.tsx` (`"use client"`, defaulting label to `useTranslations("common")("clearFilters")`); migrate `board/evidence-graph.tsx:348-360` to `<ClearFiltersButton>`.
    - **Refactor:** Ensure zero changes to `web/i18n/client-namespaces.ts` (existing `"common"` covers it cleanly).
  - **Acceptance:** `clear-filters-button.dom.test.ts`, `i18n-parity.test.ts`, and `i18n-client-namespaces.test.ts` all green.
  - **Logging & Observability:** Zero `console.*`.

- [x] **Task 9: Extract pure `url-filter-state.ts`, create `useUrlFilters` hook and `FilterBar` component (A6)**
  - **Requirements:** `UIA-09`
  - **Depends on:** Tasks 5, 6, 7, 8
  - **Files:** `web/components/filters/url-filter-state.ts`, `web/components/filters/__tests__/url-filter-state.test.ts`, `web/components/filters/use-url-filters.ts`, `web/components/filters/__tests__/use-url-filters.dom.test.ts`, `web/components/filters/filter-bar.tsx`, `web/components/filters/__tests__/filter-bar.dom.test.ts`.
  - **RED → GREEN → Refactor:**
    - **RED (pure Node — `url-filter-state.test.ts`):** Test `parseUrlFilters`, `buildFilterUrl`, `hasActiveFilters`, `mergeFilterPatch` on edge cases: strips default & whitespace-only values; always deletes `resetParams` (`page`, `cursor`); retains `preserveParams` (`tab`, `project`, `view`); produces clean `basePath` with **no stray `?`** when empty; deterministic param ordering; `mergeFilterPatch` composes multiple patches without dropping earlier keys.
    - **RED (jsdom — `use-url-filters.dom.test.ts` & `filter-bar.dom.test.ts`):** Test React/router invariants: (1) discrete `setFilter` calls `router.replace(..., { scroll: false })` immediately; (2) **same-tick two-commit race** (`setFilter("a", "1")` + `setFilter("b", "2")` before re-render) composes BOTH via `pendingRef`; (3) **mid-debounce discrete merge** (`setTextFilter("q", "foo")` at t=0, `setFilter("role", "admin")` at t=100ms → cancels timer and commits `{ q: "foo", role: "admin" }` atomically; advancing past t=300ms does NOT fire a second stale replace!); (4) `clearFilters()` cancels armed debounce timer, clears draft text synchronously, and strips all filter + reset params while preserving `preserveParams`; (5) unmount cancels pending timer; (6) back/forward URL change (`"foo" → "" → "foo"`) reconciles draft state & clears pending patch; (7) `FilterBar` renders `aria-busy="true"` + accessible `role="status" aria-live="polite"` text while `isPending` and hides/shows `ClearFiltersButton` accurately.
    - **GREEN:** Implement pure `url-filter-state.ts`, then thin `use-url-filters.ts` (`pendingRef` synced in `useLayoutEffect`, debounce timer ref, `useTransition`), then presentational `filter-bar.tsx`.
    - **Refactor:** Verify `use-url-filters.ts` delegates 100% of query math to `url-filter-state.ts` (zero duplicate URLSearchParams building).
  - **Acceptance:** All 3 test suites green with fake timers (deterministic, zero wall-clock sleeps per patch `2026-11-28-12.07.md`).
  - **Logging & Observability:** Zero `console.*`; transition state announced accessibly via `aria-busy` + `role="status" aria-live="polite"`.

- [x] **Task 10: Create `CursorPager` and adopt in `specialist-assignments` prototype (A8)**
  - **Requirements:** `UIA-10`
  - **Depends on:** Tasks 4, 8
  - **Files:** `web/components/navigation/cursor-pager.tsx`, `web/components/navigation/__tests__/cursor-pager.test.ts`, `web/app/(app)/specialist-assignments/page.tsx`.
  - **RED → GREEN → Refactor:**
    - **RED:** Create `web/components/navigation/__tests__/cursor-pager.test.ts` (`renderToStaticMarkup`, Node) asserting: renders empty string when no `firstHref`/`prevHref`/`nextHref`/callbacks and `!pageExpired` (never emits empty `<nav>`); renders First + Prev + Next links with `ChevronLeftIcon`/`ChevronRightIcon` and `buttonRecipe` chrome when present; renders `<p role="status">` + first-page recovery link when `pageExpired={true}`; supports button callback mode (`onFirst`/`onPrev`/`onNext`) without requiring `"use client"` on `cursor-pager.tsx`.
    - **GREEN:** Implement RSC-safe `web/components/navigation/cursor-pager.tsx` (NO `"use client"`, matching `numbered-pagination.tsx`); adopt it in `web/app/(app)/specialist-assignments/page.tsx:209-215,270-292` preserving `?project=` scoping and existing labels.
    - **Refactor:** Keep `CursorPager` label props purely prop-driven so RSC & client callers share one file.
  - **Acceptance:** `cursor-pager.test.ts` green; `specialist-assignments/page.tsx` renders identical navigation links and `pageExpired` status banner through `CursorPager`.
  - **Logging & Observability:** Zero `console.*`; expired cursor emits `<p role="status">`.

- [x] **Task 11: Extend `Tabs` with 4-mode ARIA adapters, migrate 6 hand-rolled segments, and fix `ProposalReviews` C5/stray-`?` bugs (A9)**
  - **Requirements:** `UIA-11`
  - **Depends on:** Task 3
  - **Files:** `web/components/navigation/tabs.tsx`, `web/components/navigation/__tests__/tabs.test.ts`, `web/components/board/board-tools.tsx`, `web/components/automations/automations-panel.tsx`, `web/components/auth/auth-card.tsx`, `web/components/projects/new-project-form.tsx`, `web/components/inbox/proposal-reviews.tsx`, `web/components/inbox/__tests__/proposal-reviews.dom.test.ts`, `web/components/chrome/home-switch.tsx`.
  - **RED → GREEN → Refactor:**
    - **RED:** Extend `web/components/navigation/__tests__/tabs.test.ts` with failing cases for `mode="nav"` (`<nav>` + `aria-current="page"` + `prefetch`), `mode="radio"` (`role="radiogroup"` + `role="radio"` + `aria-checked`), `mode="group"` (`role="group"` + `aria-pressed`), `size="sm"`, `tone="sans"`, and `testId`. Add failing cases to `web/components/inbox/__tests__/proposal-reviews.dom.test.ts` asserting: (1) active `view` and `kind` links carry `aria-current="page"` AND active styled classes (not empty `className=""`), (2) filtering by `kind="knowledge"` alone displays the Clear link (reproduces live C5 bug!), (3) Clear link href is `/inbox#knowledge-memory` / `/knowledge/reviews#knowledge-memory` with **no stray `?`**.
    - **GREEN:** Refactor `web/components/navigation/tabs.tsx` (keeping zero `"use client"` and 100% default `mode="tabs"` backward compatibility) around a closed `ARIA_MODE_ADAPTERS` map (`satisfies Record<TabsMode, ...>`). Migrate all 6 A9 targets:
      1. `board/board-tools.tsx:107-124` (`mode="group" size="sm"`)
      2. `automations/automations-panel.tsx:309-332` (`mode="group"`)
      3. `auth/auth-card.tsx:192-214` (`mode="tabs" layout="fill" tone="sans"`)
      4. `projects/new-project-form.tsx:228-251` (`mode="radio" layout="fill" tone="sans"`)
      5. `inbox/proposal-reviews.tsx:574-589,694-735` (`mode="nav" size="sm"` + fix `href` empty-query `?` + fix Clear predicate `Object.keys(scoped).length > 0 || Boolean(filters.kind)`)
      6. `chrome/home-switch.tsx:48-70` (`mode="nav" size="sm" tone="sans"`, `prefetch: false`, preserving `data-testid="home-switch"`, `home-switch-desk`, `home-switch-projects`)
    - **Refactor:** Delete local `tabBtn` (`auth-card.tsx:55-61`) and `modeBtn` (`new-project-form.tsx:52-58`).
  - **Acceptance:** `tabs.test.ts`, `project-tabs.test.ts`, `new-project-form.test.ts`, `automations-panel.dom.test.ts`, and `proposal-reviews.dom.test.ts` all pass.
  - **Logging & Observability:** Zero `console.*`; active state always expressed both visually and semantically.

- [x] **Task 12: Create `StatusChip` and migrate local chip/badge duplicates (A10)**
  - **Requirements:** `UIA-12`
  - **Depends on:** Tasks 1, 3
  - **Files:** `web/components/ui/status-chip.tsx`, `web/components/ui/__tests__/status-chip.test.ts`, `web/components/inbox/hitl-panel.tsx`, `web/components/inbox/hitl-card.tsx`, `web/components/brain/project-brain-panel.tsx`, `web/components/runs/run-header.tsx`.
  - **RED → GREEN → Refactor:**
    - **RED:** Create `web/components/ui/__tests__/status-chip.test.ts` (`renderToStaticMarkup`, Node) asserting all 6 tones (`neutral | muted | good | attention | danger | info`) emit dark-mode-safe forest tokens (never light-only `border-emerald-200`/`border-red-200`/`border-amber-200`), `shape="pill"|"tag"` emits `rounded-full` vs `rounded-md`, `href` renders `<a href=...>` while omitting `href` renders `<span>`, and `data-testid`/`title`/`aria-*` forward intact.
    - **GREEN:** Implement RSC-safe `web/components/ui/status-chip.tsx` (NO `"use client"`) backed by `chipRecipe`. Remove local `export function Chip` from `hitl-panel.tsx:72-89`, migrate `hitl-panel.tsx` (L358, L365, L370) and its sole external importer `hitl-card.tsx:22,160,164,168`, migrate `project-brain-panel.tsx:105-106` (8 `<span>` + 1 `<Link>` at L332), and migrate `run-header.tsx:20-21,112-122,249-309` (preserving `data-testid="run-header-keyref"`, `"run-header-status"`, `"run-header-queue-reason"`, `"run-header-budget-warn"`). Exclude `repo-files-panel.tsx:45` (`STATE_CLASS` empty box).
    - **Refactor:** Remove dead `badgeClass`, `keyRefChipClass`, and light-only `statusTone` strings.
  - **Acceptance:** `status-chip.test.ts`, `hitl-panel.test.ts`, `hitl-card.test.ts`, `run-header.test.ts`, `run-shell.test.ts` all pass; `rg "export function Chip" web/components/inbox/hitl-panel.tsx` returns 0 matches.
  - **Logging & Observability:** Zero `console.*`.
  - **Phase 3 exit gate:** `pnpm --filter maister-web test:unit components/filters/ components/navigation/ components/ui/ components/inbox/__tests__/ components/board/__tests__/project-tabs.test.ts components/projects/__tests__/new-project-form.test.ts components/runs/__tests__/run-header.test.ts components/runs/__tests__/run-shell.test.ts components/automations/__tests__/automations-panel.dom.test.ts lib/__tests__/i18n-parity.test.ts lib/__tests__/i18n-client-namespaces.test.ts`; `NODE_OPTIONS=--max-old-space-size=6144 pnpm --filter maister-web typecheck`; `pnpm --filter maister-web exec eslint <phase-3-files>` (0 warnings).
<!-- Commit checkpoint: Tasks 8–12 -->

### Phase 4: Shared Modals, Page Headers & Icons (A11, A13, A14)

- [x] **Task 13a: Create DRY `ModalSurface` HeroUI `Modal` shell (A11 foundation)**
  - **Requirements:** `UIA-13`
  - **Depends on:** Tasks 3, 4
  - **Files:** `web/components/ui/modal.tsx`, `web/components/ui/__tests__/modal.dom.test.ts`.
  - **RED → GREEN → Refactor:**
    - **RED:** Create `web/components/ui/__tests__/modal.dom.test.ts` (`// @vitest-environment jsdom`) covering every non-trivial Modal invariant: (1) renders `role="dialog"`, `aria-modal="true"`, `aria-labelledby={titleId}`, `data-testid`, and `XMarkIcon` close trigger with `aria-label`; (2) when `busy={false}`, backdrop/close/Escape (including non-bubbling `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`!) invokes `onClose`; (3) when `busy={true}`, Escape (both `window` and non-bubbling `document`), backdrop, and close trigger do NOT invoke `onClose`; (4) `disableTransform={true}` applies `animate-none !will-change-auto` on `Modal.Container` (no CSS transform containing block); (5) focus restores to the prior active element and `body` scroll lock clears cleanly on conditional unmount (`{open ? <ModalSurface ... /> : null}`).
    - **GREEN:** Implement `web/components/ui/modal.tsx` (`"use client"`) wrapping HeroUI `Modal` + `modalRecipe` (`placement: "center" | "top" | "left-drawer"`, `busy?: boolean`, `disableTransform?: boolean`, `render` prop guaranteeing `aria-modal="true"`, and a guarded `document` Escape bridge if React Aria misses non-bubbling `document` keydown in jsdom).
    - **Refactor:** Keep `ModalSurface` thin and composable (KISS — single shell shared across all Task 13b consumers).
  - **Acceptance:** `modal.dom.test.ts` green with zero React/RAC console errors.
  - **Logging & Observability:** Zero `console.*`.

- [x] **Task 13b: Migrate `ConfirmDialog`, `ScratchLaunchPopover`, and `MobileRailDrawer` onto `ModalSurface` + delete redundant focus-trap re-export (A11)**
  - **Requirements:** `UIA-13`
  - **Depends on:** Task 13a
  - **Files:** `web/components/feedback/confirm-dialog.tsx`, `web/components/feedback/confirm-dialog-frame.tsx`, `web/components/feedback/__tests__/confirm-dialog-frame.test.ts`, `web/components/chrome/scratch-launch-popover.tsx`, `web/components/chrome/__tests__/scratch-launch-popover.dom.test.ts`, `web/components/chrome/mobile-rail-drawer.tsx`, `web/components/chrome/__tests__/mobile-rail-drawer.dom.test.ts`, `web/components/board/panels/mcp-bind-dialogs.tsx`, `web/components/board/panels/mcp-modal.tsx`, delete `web/components/board/panels/use-modal-focus-trap.ts`.
  - **RED → GREEN → Refactor:**
    - **RED:** Create `web/components/chrome/__tests__/scratch-launch-popover.dom.test.ts` (asserting `Cmd/Ctrl+K` opens dialog, `Cmd/Ctrl+K` is suppressed when `[aria-modal="true"]` exists or focus is inside `<input>`/`<textarea>`/`contenteditable`, Escape closes & restores focus, container has `animate-none`, and `+`/`✕` replaced by Heroicons) and `web/components/chrome/__tests__/mobile-rail-drawer.dom.test.ts` (asserting `mobile-rail-toggle` opens `mobile-rail-drawer`, Escape closes & restores focus to `mobile-rail-toggle`, pathname change closes drawer, rail content unmounted when closed). Confirm `scratch-launch-popover.dom.test.ts` fails RED on current missing focus trap/restore & raw glyphs.
    - **GREEN:**
      1. Migrate `confirm-dialog.tsx` & `confirm-dialog-frame.tsx` onto `ModalSurface`, keeping `ConfirmDialogProps` 100% compatible with all 28 conditional-mount consumers; align `confirm-dialog-frame.test.ts` backdrop assertion cleanly while preserving busy-lock + a11y checks.
      2. Migrate `scratch-launch-popover.tsx` onto `ModalSurface` (`placement="top" disableTransform`) + `PlusIcon`/`XMarkIcon`.
      3. Migrate `mobile-rail-drawer.tsx` onto `ModalSurface` (`placement="left-drawer"`) + `<Button isIconOnly>`.
      4. Repoint `mcp-bind-dialogs.tsx:10` and `mcp-modal.tsx:14` to `@/components/feedback/use-modal-focus-trap` and delete `web/components/board/panels/use-modal-focus-trap.ts`.
      5. Leave `web/components/workbench/lifecycle-actions.tsx` untouched (`web/CLAUDE.md:1059`).
    - **Refactor:** Remove obsolete hand-rolled Escape listener from `scratch-launch-popover.tsx` and unused `useModalFocusTrap` call from `confirm-dialog.tsx` & `mobile-rail-drawer.tsx`.
  - **Acceptance:** `scratch-launch-popover.dom.test.ts`, `mobile-rail-drawer.dom.test.ts`, `confirm-dialog-frame.test.ts`, **all 11 `ConfirmDialog` consumer `.dom.test.ts` suites**, `mcp-bind-dialogs.dom.test.ts`, and `mcp-modal.dom.test.ts` pass; `rg "board/panels/use-modal-focus-trap" web` returns 0 matches.
  - **Logging & Observability:** Zero `console.*`.

- [x] **Task 14: Create `PageHeader`, unify `<h1>`/eyebrow across main screens, and add auth-safe `<title>` metadata (A13)**
  - **Requirements:** `UIA-14`
  - **Depends on:** Tasks 3, 6, 10
  - **Files:** `web/components/ui/page-header.tsx`, `web/components/ui/__tests__/page-header.test.ts`, `web/app/__tests__/metadata-auth.test.ts`, `web/lib/queries/project.ts` (cached slug-title helper), `web/components/brain/knowledge-view.tsx`, and the 21 page files listed in "Files to Touch".
  - **RED → GREEN → Refactor:**
    - **RED:** Create `web/components/ui/__tests__/page-header.test.ts` (`renderToStaticMarkup`) asserting amber-dash eyebrow, `md` (`text-[30px]`) vs `compact` (`text-[24px]`) `<h1>`, subtitle, actions, and `below` slot. Create `web/app/__tests__/metadata-auth.test.ts` (Node) mocking `getSessionUser` / `getProjectRole` to prove dynamic `generateMetadata` on `/projects/[slug]` (and dynamic `/knowledge/*`, `/specialist-assignments/[assignmentId]`) returns the localized generic section title — NEVER a private project/entity name — when unauthenticated, unauthorized, or missing, and returns the entity title when authorized.
    - **GREEN:** Implement RSC-safe `web/components/ui/page-header.tsx`; adopt `PageHeader` across all listed pages + `KnowledgeHeader` (preserving `data-testid="project-board-header"` on `/projects/[slug]`); add `generateMetadata` to all 15 routes currently missing `<title>` (static `getTranslations` for non-entity routes; auth-first `React.cache`-deduplicated lookup for `/projects/[slug]` so `generateMetadata` + `page.tsx` execute 1 query; safe localized section titles for knowledge/assignment detail routes unless authorized cached title is returned).
    - **Refactor:** Verify zero page renders two `<h1>` tags and every `<title>` uses `app/layout.tsx`'s `%s · MAIster` template.
  - **Acceptance:** `page-header.test.ts` and `metadata-auth.test.ts` pass; every audited route exports `generateMetadata` returning a non-empty screen title.
  - **Logging & Observability:** Zero `console.*`; dynamic metadata never logs or leaks unauthorized entity titles.

- [x] **Task 15: Replace inline `<svg>` and Unicode glyphs with `@heroicons/react/24/outline` and `<LogoMark />` (A14)**
  - **Requirements:** `UIA-15`
  - **Depends on:** Tasks 11, 13b
  - **Files:** `web/components/logo.tsx`, `web/components/auth/auth-card.tsx`, `web/components/portfolio/empty-state.tsx`, `web/components/portfolio/density-toggle.tsx`, `web/components/portfolio/project-card.tsx`, `web/components/chrome/user-menu.tsx`.
  - **RED → GREEN → Refactor:**
    - **RED:** Add a focused icon-hygiene test case (in `web/components/ui/__tests__/primitives.test.ts` or dedicated check) asserting that the 5 A14 target files + `confirm-dialog-frame.tsx` + `scratch-launch-popover.tsx` contain zero raw `<svg` tags and zero raw `✕|▾|✔|⚡` UI glyphs (and verify `project-card-auto-promoted.test.ts` keeps `"auto"` text intact). Confirm RED on current files.
    - **GREEN:** Export `<LogoMark />` from `web/components/logo.tsx`; replace inline `<svg>` and Unicode glyphs across `auth-card.tsx` (`EyeIcon`, `EyeSlashIcon`, `<LogoMark />`, `EnvelopeIcon`, `LockClosedIcon`, `UserIcon`, `ArrowRightIcon`), `empty-state.tsx` (`<LogoMark />`, `PlusIcon`, `ArrowRightIcon`), `density-toggle.tsx` (`Squares2X2Icon`, `TableCellsIcon`, `Bars3Icon`), `project-card.tsx` (`CheckIcon`, `BoltIcon`, `ArrowRightIcon`, `StarIcon`), and `user-menu.tsx` (`ChevronDownIcon`). Every decorative icon gets `aria-hidden="true"`.
    - **Refactor:** Remove local `EyeIcon` helper from `auth-card.tsx:63-80` and local `DensityIcon` raw SVGs from `density-toggle.tsx:17-58`.
  - **Acceptance:** Icon-hygiene guard and `project-card-auto-promoted.test.ts` pass; zero raw non-brand `<svg>` remains in A14 targets.
  - **Logging & Observability:** Zero `console.*`.
  - **Phase 4 exit gate:** Run `modal.dom.test.ts`, `confirm-dialog-frame.test.ts`, all 11 `ConfirmDialog` consumer `.dom.test.ts` suites, `scratch-launch-popover.dom.test.ts`, `mobile-rail-drawer.dom.test.ts`, `mcp-bind-dialogs.dom.test.ts`, `mcp-modal.dom.test.ts`, `page-header.test.ts`, `metadata-auth.test.ts`, `project-card-auto-promoted.test.ts`; `NODE_OPTIONS=--max-old-space-size=6144 pnpm --filter maister-web typecheck`; `pnpm --filter maister-web exec eslint <phase-4-files>` (0 warnings).
<!-- Commit checkpoint: Tasks 13a–15 -->

### Phase 5: Docs Flip, Source Sentinels & Full CI-Parity Verification

- [x] **Task 16: Flip SDD spec & screen docs to `Implemented`, run source sentinels, and execute all final verification gates**
  - **Requirements:** `UIA-16`
  - **Depends on:** Tasks `0a`–`15` (all prior tasks)
  - **Files:** `.ai-factory/specs/feature-ui-cleanup.md`, `docs/screens/components.md`, `docs/screens/README.md`, `docs/screens/chrome/launch-dialog.md`, `docs/screens/chrome/top-nav.md`, `docs/screens/inbox.md`, `docs/screens/company-brain.md`, `docs/screens/specialist-assignments.md`, `web/CLAUDE.md`, `.ai-factory/rules/frontend.md`, `.ai-factory/rules/base.md`, `.ai-factory/DESCRIPTION.md`.
  - **Deliverable:**
    1. Flip every A-scope `Designed` status tag introduced in Phase 0 across `.ai-factory/specs/feature-ui-cleanup.md` and `docs/screens/*` to `Implemented`; record as-built verification commands and results in `.ai-factory/specs/feature-ui-cleanup.md`.
    2. Update `web/CLAUDE.md` and `.ai-factory/rules/frontend.md` (replace stale `components/primitives.ts` with `components/ui/primitives.ts`, document `ui/*`, `filters/*`, `navigation/cursor-pager.tsx`, `CursorPager` vs `NumberedPagination`, and `ModalSurface`).
    3. **Post-flip grep sweep (per patch `2026-11-28-12.07.md`):** explicitly `rg` for residual `Designed` tags in touched docs, stale `components/primitives.ts`, stale `defaultTheme.*dark`, `--status-red`, `peer hidden`, `board/panels/use-modal-focus-trap`, `function FilterSelect`, and `export function Chip` in `hitl-panel.tsx`.
    4. Execute every Final Verification Gate below in order and confirm every PASS criterion.
  - **Acceptance:** Every `UIA-01`..`UIA-16` row is `Implemented` with green evidence; every gate below passes with 0 errors and 0 new warnings.
  - **Logging & Observability:** Record exact baseline-vs-final ESLint warning delta, unit test total, build status, and live browser check DOM metrics in the spec's As-Built Verification table.
<!-- Commit checkpoint: Task 16 -->

---

## Final Verification Gates & Pass Criteria

Run each command separately (per `AGENTS.md` decomposed-command rule — never chain unrelated checks):

### 1. Dependency & Test-Runnability Gate
```bash
pnpm install --frozen-lockfile
pnpm --filter maister-web exec vitest list --project unit
```
- **PASS looks like:**
  - `pnpm install --frozen-lockfile` exits `0`.
  - `vitest list --project unit` lists **all 18 new `*.test.ts` files** (zero unglobbed dead tests).

### 2. Docs & Contracts Gate (CI Parity — matches `.github/workflows/ci.yml:57-58`)
```bash
CI=true pnpm validate:docs:all
CI=true pnpm validate:contracts
```
- **PASS looks like:**
  - Both commands exit `0` (all Mermaid diagrams, ADR anchors, relative links, canonical README indexes, requirement-coverage groups, ERD DBML check, and API contracts green).

### 3. Type Check Gate (CI Parity — matches `.github/workflows/ci.yml:64-66`)
```bash
NODE_OPTIONS=--max-old-space-size=6144 pnpm --filter maister-web typecheck
```
- **PASS looks like:**
  - Exit code `0`, **0 TypeScript errors** (`strict: true`, zero new `any` without `// FIXME(any):`).

### 4. Lint Gate
```bash
pnpm --filter maister-web exec eslint .
```
*(Run `pnpm --filter maister-web exec eslint <touched-files>` separately as well.)*
- **PASS looks like:**
  - Exit code `0`, **0 ESLint errors**.
  - Total warning count ≤ Task 0a baseline (≤769) AND **0 warnings** across all created/modified files.

### 5. Unit, DOM, i18n, and Guard Tests Gate
```bash
pnpm --filter maister-web test:unit
```
- **PASS looks like:**
  - Exit code `0`, **0 failed tests, 0 skipped new tests** across the full web unit suite (all 18 new `*.test.ts` files + all 11 `ConfirmDialog` consumer `.dom.test.ts` suites + `i18n-parity.test.ts` + `i18n-client-namespaces.test.ts` + `color-tokens.test.ts` + `theme-default.test.ts` + `metadata-auth.test.ts` + existing ~9,200+ unit tests).
  - Zero unhandled rejections and zero React/React-Aria `console.error` warnings in `.dom.test.ts` runs.

### 6. Source-Sentinel Sweep Gate
```bash
rg -n -- "--status-red" web/
rg -n "board/panels/use-modal-focus-trap|function FilterSelect" web/components web/app
rg -n "peer hidden" web/components/auth/auth-card.tsx
rg -n "export function Chip" web/components/inbox/hitl-panel.tsx
rg -n "components/primitives\.ts" web/CLAUDE.md .ai-factory/rules/
```
- **PASS looks like:**
  - Every command above returns **0 matches** (exit code `1`), except `color-tokens.test.ts` synthetic fixture strings.

### 7. Production Build Gate
```bash
pnpm --filter maister-web build
```
- **PASS looks like:**
  - Exit code `0`, zero `server-only` leaks into Client Components, zero HeroUI client-context errors in RSC pages.

### 8. Targeted Playwright E2E Gate (when Docker / `maister_e2e` DB is available, `--workers=2`)
```bash
pnpm --filter maister-web test:e2e e2e/auth.spec.ts e2e/auth-lifecycle.spec.ts e2e/i18n-theme.spec.ts e2e/i18n-client-messages.spec.ts e2e/desk.spec.ts e2e/inbox.spec.ts e2e/portfolio-board.spec.ts e2e/project-onboarding.spec.ts e2e/project-registration.spec.ts e2e/scratch-launch.spec.ts e2e/m19-reconcile-gc.spec.ts e2e/m12-evidence-graph.spec.ts --workers=2
```
- **PASS looks like:**
  - Exit code `0`, **0 failures** across all 12 specs (default `light` theme, EN/RU `CLIENT_NAMESPACES` CMSG-08, `AuthCard` tabs, `NewProjectForm` radiogroup, `HomeSwitch` `aria-current="page"`, `MobileRailDrawer` Escape + focus restore, `ScratchLaunchPopover` dialog, `ConfirmDialog` busy/discard, `ProposalReviews` inbox).

### 9. Live Browser Check (`chrome-devtools-mcp` at `1440×900` desktop + `390×844` mobile, EN & RU, light & dark)
Run against the production build (`pnpm --filter maister-web start`, avoiding Turbopack dev lazy-import 500s) or `pnpm --filter maister-web dev:clean`:
- **Routes:** `/login`, `/change-password`, `/`, `/work`, `/activity`, `/inbox` (+ `?kind=knowledge`), `/projects`, `/projects/new`, `/projects/[slug]`, `/runs`, `/knowledge`, `/knowledge/reviews`, `/specialist-assignments`, `/admin/users`.
- **PASS looks like (measurable assertions):**
  1. **Zero console errors, zero uncaught page errors, zero 500s, zero `MISSING_MESSAGE`** in EN and RU.
  2. **Theme (A15):** Uncookied `/login` renders `<html class="... light">`; dark/light toggle repaints `StatusChip`, danger errors, and modals legibly with proper contrast.
  3. **A11y on `/login` (A5, A14):** "Keep me signed in" exists in the a11y tree with role `checkbox` (`display !== "none"`), focuses via `Tab`, toggles via `Space`; zero inline non-brand `<svg>` icons remain on `/login`.
  4. **Undefined `--status-red` gone (A12):** Critical HITL borders/badges on `/` and `/inbox` compute non-empty `rgb(...)` danger colors (`--danger`).
  5. **`ProposalReviews` fixed (A9/C5):** Active `view` and `kind` items carry `aria-current="page"` and visible active pill highlight; `?kind=knowledge` shows Clear; clearing navigates to `/inbox#knowledge-memory` (no stray `?`).
  6. **Unified geometry (A1–A4):** `/work` & `/activity` `SelectField` triggers compute `36px` height and `10px` radius; `EvidenceGraph` Clear button computes `6px`/`10px` radius (never `18px`); `AddButton` / `KeyValueRows` controls match canonical heights with zero raw hex.
  7. **Modals (A11):** `ConfirmDialog` opens with `aria-modal="true"`, traps `Tab`, closes on `Escape` restoring focus, and stays locked while busy; `ScratchLaunchPopover` opens via button & `Cmd/Ctrl+K`, traps focus, restores focus on `Escape`, and typing `/` anchors the slash-command popover directly at the caret (zero transform offset); at `390×844`, `MobileRailDrawer` opens via `mobile-rail-toggle`, closes on `Escape` restoring focus, and closes on navigation.
  8. **Page headers & `<title>` (A13):** Top-level `(app)` screens render `<h1>` at `30px` with amber-dash eyebrow where present; `document.title` equals `<Screen Name> · MAIster` on `/projects`, `/projects/[slug]`, `/knowledge`, `/knowledge/reviews`, `/specialist-assignments`, and `/change-password` (never bare `"MAIster"`).

---

## Re-plan Triggers

Halt implementation and run `/aif-plan` or `/aif-improve` before proceeding if ANY of the following occur:

1. **HeroUI v3 `Modal` breaks `ConfirmDialog` across the 28 consumers:** More than 2 of the 11 `ConfirmDialog` consumer `.dom.test.ts` suites fail on focus restoration, `aria-labelledby`, or Escape handling even with `ModalSurface`'s `render` prop and guarded `document` Escape bridge.
2. **HeroUI v3 `Modal` creates an un-overridable transform/filter/contain ancestor on `ScratchLaunchPopover`:** Typing `/` inside `ScratchLauncher` mis-anchors the `position: fixed` slash-command popover in Chrome even with `disableTransform` (`animate-none !will-change-auto`) — re-plan `ScratchLaunchPopover` as a documented custom modal exception (with `useModalFocusTrap` added) like `lifecycle-actions.tsx`.
3. **HeroUI v3 `Select` breaks native GET-form submission on `/work` or `/activity`:** Hidden `<input name>` serialization fails or React Aria `Select` steals form `Enter` submission in a way that cannot be fixed cleanly inside `SelectField`.
4. **HeroUI v3 `Checkbox`/`Switch`/`SearchField` triggers React 19.3 / Next.js 16.4 hydration warnings:** Any SSR hydration mismatch on `/login` or `/work` pauses rollout until root-caused.
5. **Tailwind v4 specificity collision between `@heroui/styles` and `tv()` recipes:** If `.button` (`rounded-3xl`) or `.input` overrides `buttonRecipe` / `fieldRecipe` utilities in the compiled stylesheet, re-plan `tv(..., { twMergeConfig })` tuning vs selective HeroUI CSS var mapping in `globals.css`.
6. **Scope creep into B-scope / C-scope screens:** If migrating an A4 `fieldRecipe` constant or A12 hex color uncovers broken form state or missing pagination on a feature screen, record it in `.ai-factory/ui-audit/ui-cleanup-tasks.md` under B/C-scope rather than expanding A-scope; re-plan if it blocks A-scope tests.
7. **Production build reproduces the Turbopack auth dynamic-import 500:** If `pnpm --filter maister-web build && start` hits `Lazily compiled dynamic import of web/auth.ts was not activated` on `/observatory`, `/admin/scheduler`, or `/studio/packages`, pause and triage separately before trusting browser checks.
8. **More than 3 untouched Playwright E2E specs fail from `PageHeader` / `StatusChip` / `Tabs` markup changes:** Pause and audit selector coupling before continuing.

---

## Risks You Might Not See

1. **`web/node_modules` is absent in the `ui-cleanup` worktree:** Every typecheck, lint, and test command fails until `pnpm install --frozen-lockfile` runs in Task 0a (and promoting `tailwind-variants` to `dependencies` in Task 3 may touch `pnpm-lock.yaml`, which must be committed).
2. **`tailwind-variants` currently sits in `devDependencies`, not `dependencies`:** Today's `Dockerfile` retains devDependencies, masking the bug until a `--prod` prune or standalone bundle breaks at runtime. Task 3 fixes this cleanly.
3. **HeroUI v3.2.6 `Switch` & `Checkbox` silently render NO `<input>` without `*.Content`:** Omitting `Switch.Content`/`Checkbox.Content` compiles with zero TypeScript errors while breaking form submission, click hit targets, and screen readers (already live in `auto-promotion-settings-control.tsx:177-189`). Also `data-selected` is placed only on `Switch` and `Switch.Content`, NOT on `Switch.Control`/`Switch.Thumb`.
4. **HeroUI v3 `Modal.Container` animations break `position: fixed` descendants (`ScratchLaunchPopover`):** `@heroui/styles/dist/components/modal.css:102-136` sets `zoom-in-105` + `will-change-[opacity,transform]`, creating a containing block that displaces `ScratchLauncher`'s caret-anchored slash-command popover unless `disableTransform` (`animate-none !will-change-auto`) is applied and verified live.
5. **HeroUI `Modal.Dialog` does not guarantee `aria-modal="true"` — breaking `Cmd/Ctrl+K`:** `scratch-launch-popover.tsx:80` checks `document.querySelector('[aria-modal="true"]')`; without `ModalSurface`'s explicit `render` prop, pressing `Cmd/Ctrl+K` during a busy `ConfirmDialog` would stack a second modal on top.
6. **React Aria Escape handling vs jsdom non-bubbling `document.dispatchEvent`:** `human-assessment-form.dom.test.ts:97` fires non-bubbling `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`; React Aria listens on `window`/dialog, so `ModalSurface` tests and bridges this explicitly rather than weakening tests.
7. **28 `ConfirmDialog` consumers conditionally mount/unmount it (`{open ? <ConfirmDialog ... /> : null}`):** Direct unmount skips HeroUI exit animations; `modal.dom.test.ts` must explicitly verify focus restoration and `document.body` scroll-lock cleanup on unmount after rapid open/close cycles.
8. **`SelectField` uncontrolled GET-form `defaultValue` staleness (`/work` Saved Views & Back/Forward):** Clicking a Saved View on `/work` changes the server-supplied `value` prop without unmounting `SelectField`. Without render-time `prevDefault !== defaultValue` reconciliation (tested on `"alpha" → "" → "alpha"`), the trigger stays visually stuck on the old filter.
9. **React Aria `Select` empty-string `""` key ambiguity:** `"All"` options use `value=""`. Mapping `""` ↔ an internal sentinel key inside `SelectField` prevents `"All"` from appearing blank or unselectable.
10. **`useUrlFilters` same-tick two-commit race & mid-debounce discrete edit clobber:** Without both a `pendingRef` mirror (matching `observatory-filter-state.tsx:72-99`) AND folding/canceling any pending 300ms text debounce when a discrete select changes, fast user interaction silently reverts earlier edits or resurrects stale drafts after navigation lands.
11. **Strict ARIA contracts pinned by unit & E2E tests on `Tabs` consumers:** `NewProjectForm` requires `role="radiogroup"`/`role="radio"` (`new-project-form.test.ts`, `project-onboarding.spec.ts`, `project-registration.spec.ts`); `HomeSwitch` requires `aria-current="page"` + `prefetch={false}` (`desk.spec.ts`); `AuthCard` requires `role="tab"` (`auth-lifecycle.spec.ts`); `ProjectTabs` requires direct child `TabsProps` (`project-tabs.test.ts:20-24`).
12. **`vitest.workspace.ts` ONLY globs `*.test.ts`, NOT `*.test.tsx` (and check `app/__tests__/*.test.ts`!):** Any `*.test.tsx` file is silently skipped by `pnpm test:unit`, giving a false green. Task 0a verifies every planned path via `vitest list --project unit`.
13. **CI runs `validate:docs:all` + `validate:contracts`, not just `validate:docs`:** Per patch `2026-11-28-12.07.md`, running only `validate:docs` misses requirement-coverage groups and full-tree link/Mermaid checks enforced by `.github/workflows/ci.yml`.
14. **ADR-225 exact-cover `CLIENT_NAMESPACES` (`i18n-client-namespaces.test.ts`):** Introducing an unused namespace or calling a new client `useTranslations` namespace without syncing `CLIENT_NAMESPACES` fails CMSG-02; placing the 6 shared keys under `"common"` keeps the cover exact.
15. **Dynamic `generateMetadata` auth-order leak & double DB query (A13):** `getProjectBySlug` / `getKnowledgeRecord` / `getVisibleSpecialistAssignment` are not `React.cache`-wrapped. Querying them without auth-first checks leaks private entity existence/names in `<title>` and doubles DB queries per render; Task 14 enforces auth-first + `React.cache` + TDD `metadata-auth.test.ts`.
16. **Tailwind v4 `--radius` collision in `globals.css:80-83`:** MAIster redefines `--radius: 6px` and `--radius-lg: 10px` (not Tailwind's default `8px`), so `rounded-md` = `6px`, `rounded-lg` = `10px`, `rounded-xl` = `14px`, and `rounded-3xl` = `18px`. Verify computed pixel radii in Chrome DevTools rather than assuming Tailwind defaults.
