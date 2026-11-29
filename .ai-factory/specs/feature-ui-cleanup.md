# UI Cleanup A-Scope Specification (Common UI Primitives & Baseline Fixes)

Status: Implemented — all A-scope requirements (`UIA-01`..`UIA-16`) implemented on `feature/ui-cleanup` and verified across all 9 CI-parity gates (Tasks `0a`–`16`).

## Scope and Precedence

This specification is the implementation source of truth for the A-scope UI cleanup on branch `feature/ui-cleanup`. Product contracts in `docs/`, then `CLAUDE.md` and `web/CLAUDE.md`, win on conflict.

- **In scope (A1–A15):** `web/components/ui/primitives.ts` (`tv()` recipes), `Button`, `SelectField`, `TextField`/`SearchField`/`TextareaField`, `CheckboxField`/`SwitchField`, `ClearFiltersButton`, pure `url-filter-state.ts` + `useUrlFilters` + `FilterBar`, `CursorPager`, 4-mode `Tabs` (`tabs | nav | radio | group`), `StatusChip`, DRY `ModalSurface` + shared modal migrations (`ConfirmDialog`, `ScratchLaunchPopover`, `MobileRailDrawer`), `PageHeader` + missing route `<title>` `generateMetadata`, Heroicons + `LogoMark`, `--status-red`/hex token remediation, and canonical `light` default theme alignment.
- **Out of scope:** B-scope full-screen visual rewrites, C-scope server pagination/filter rewrites outside the explicit A-scope prototypes (`evidence-graph`, `specialist-assignments` pager, `proposal-reviews` active/C5 fix, `work-table`/`activity-feed` `FilterSelect` swap), new HTTP/SSE endpoints, DB schema/migrations, new `MaisterError` codes, and global HeroUI CSS variable remapping in `web/styles/globals.css`.
- **Verified exclusions:**
  - `web/components/workbench/lifecycle-actions.tsx` — documented custom modal exception (`web/CLAUDE.md`).
  - `web/components/mcp/mcp-select.tsx`, `web/components/workbench/branch-select.tsx`, `web/components/flows/node-form/multi-select-field.tsx` — specialized multi-select / URL-routing combobox / chip-picker controls (only internal filter `<input>` uses `fieldRecipe`).
  - `web/components/runs/run-transcript-history.tsx:1268` (`controlClass` is on HeroUI `<Button>`, not an input) and `web/components/board/panels/repo-files-panel.tsx:45` (`STATE_CLASS` is an empty-state box, not a chip).
  - Non-token literal hex exclusions: `web/app/layout.tsx:25-26` (`viewport.themeColor`), `web/app/icon.svg`, `web/components/flows/code-editor-inner.tsx` (CodeMirror theme), `web/components/flows/node-form/node-side-form.tsx:1673` (`<input type="color">` default `#000000`), and `web/components/scratch/scratch-launcher.tsx:269` (Claude brand orange `#f27f4c`).

## Contract-Surface Decision Record

| Surface | Decision | Guard / Owner |
| --- | --- | --- |
| HTTP routes & OpenAPI (`docs/api/web.openapi.yaml`) | **Unchanged** | `CI=true pnpm validate:contracts` |
| SSE & AsyncAPI (`docs/api/async/*.asyncapi.yaml`) | **Unchanged** | `CI=true pnpm validate:contracts` |
| DB schema, Drizzle migrations & ERDs (`docs/db/*`) | **Unchanged** | `pnpm --filter maister-web db:erd --check` |
| Error taxonomy (`docs/error-taxonomy.md`, `MaisterError`) | **Unchanged** | Existing error codes only |
| Runtime & deployment (`web/package.json`, `Dockerfile`, `compose*.yml`, `.env.example`) | **Narrow change** | Promote `tailwind-variants: "3.3.1"` from `devDependencies` to `dependencies` in `web/package.json`; zero env vars, ports, mounts, or sidecars |
| i18n & ADR-225 (`web/i18n/client-namespaces.ts`, `web/messages/{en,ru}.json`) | **Additive under `"common"`** | 6 keys under existing `"common"` (`clearFilters`, `firstPage`, `previousPage`, `nextPage`, `pageExpired`, `filtering`); `CLIENT_NAMESPACES` unchanged (`i18n-parity.test.ts`, `i18n-client-namespaces.test.ts`) |
| System analytics (`docs/system-analytics/*.md`) | **No new standalone doc** | Per `docs/CLAUDE.md` R7 and `docs/screens/README.md`, reusable UI primitives live in `docs/screens/components.md` |
| Architectural decisions (`docs/decisions.md`) | **Unchanged** | Follows ADR-001, ADR-178 D7, ADR-225; no new ADR needed |
| Screens & Chrome docs (`docs/screens/*`, `web/CLAUDE.md`, `.ai-factory/rules/*`) | **Changed (docs-first → as-built)** | `CI=true pnpm validate:docs:all` |

## Requirements and Traceability Matrix (`UIA-01`..`UIA-16`)

| ID | Audit | Requirement | Task(s) | Source Anchors | Primary RED → GREEN Evidence | Screen / Doc | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `UIA-01` | A12 | Zero undefined `--status-red` refs and zero unapproved hardcoded hex/`rgb(239_68_68)` colors exist in `web/components/`, `web/app/`, or `.spine-graph-svg` in `web/styles/globals.css`. | Task 1 | `web/styles/globals.css`, 5 `--status-red` files, 37 hex `.tsx` files | `web/styles/__tests__/color-tokens.test.ts` (mutation-proven scanner + repo sweep) | `docs/screens/components.md` | Implemented |
| `UIA-02` | A15 | Unset `theme` cookie defaults to `"light"` across `web/app/layout.tsx`, `web/lib/theme.tsx` SSR/fallback paths, and project docs without breaking existing theme E2E specs. | Task 2 | `web/app/layout.tsx`, `web/lib/theme.tsx` | `web/lib/__tests__/theme-default.test.ts`; `e2e/inbox.spec.ts`, `e2e/i18n-theme.spec.ts` | `web/CLAUDE.md`, `.ai-factory/rules/frontend.md` | Implemented |
| `UIA-03` | A1 | `web/components/ui/primitives.ts` exports RSC-safe `tv()` recipes (`buttonRecipe`, `fieldRecipe`, `chipRecipe`, `pageHeaderRecipe`, `modalRecipe`) enforcing exact heights/radii/forest tokens with `tailwind-variants` in runtime `dependencies`. | Task 3 | `web/components/ui/primitives.ts`, `web/package.json` | `web/components/ui/__tests__/primitives.test.ts` | `docs/screens/components.md` | Implemented |
| `UIA-04` | A2 | `web/components/ui/button.tsx` wraps HeroUI `Button` with `buttonRecipe`, `type="button"` default, unified radii (`6px`/`10px`), and replaces raw buttons in `add-button.tsx` and `key-value-rows.tsx`. | Task 4 | `web/components/ui/button.tsx`, `web/components/settings/{add-button,key-value-rows}.tsx` | `web/components/ui/__tests__/button.dom.test.ts`, `key-value-rows.dom.test.ts` | `docs/screens/components.md` | Implemented |
| `UIA-05` | A3 | `web/components/ui/select-field.tsx` wraps HeroUI `Select`+`ListBox` with typed `options[]`, controlled and uncontrolled GET-form modes (hidden `<input>`, render-time `defaultValue` reconciliation, `""` sentinel), replacing `FilterSelect` duplicates (`work-table.tsx`, `activity-feed.tsx`, `runs/page.tsx`). | Task 5 | `web/components/ui/select-field.tsx`, `web/components/work/work-table.tsx`, `web/components/activity/activity-feed.tsx`, `web/app/(app)/runs/page.tsx` | `web/components/ui/__tests__/select-field.dom.test.ts` | `docs/screens/components.md` | Implemented |
| `UIA-06` | A4 | `web/components/ui/text-field.tsx` exports `TextField`, `SearchField` (with `ClearButton`), and `TextareaField`; `key-value-rows.tsx` inputs use `TextField`; shared and ~23 local field class constants delegate to `fieldRecipe`. | Task 6 | `web/components/ui/text-field.tsx`, `key-value-rows.tsx`, `git-panel-kit.tsx`, `knowledge-view.tsx`, 23 local-constant files | `web/components/ui/__tests__/text-field.dom.test.ts`, `key-value-rows.dom.test.ts` | `docs/screens/components.md` | Implemented |
| `UIA-07` | A5 | `web/components/ui/checkbox-field.tsx` exports `CheckboxField` and `SwitchField` using mandatory HeroUI v3.2.6 `*.Content` subcomponents (`display !== "none"` input in a11y tree); closes `/login` `peer hidden` defect and fixes missing `Switch.Content` in `auto-promotion-settings-control.tsx`. | Task 7 | `web/components/ui/checkbox-field.tsx`, `web/components/auth/auth-card.tsx`, `web/components/board/panels/auto-promotion-settings-control.tsx` | `web/components/ui/__tests__/checkbox-field.dom.test.ts` | `docs/screens/components.md` | Implemented |
| `UIA-08` | A7 | `ClearFiltersButton` renders `null` when `active={false}`, renders `XMarkIcon` + localized label (`common.clearFilters`) when `active={true}`, preserves ADR-225 `CLIENT_NAMESPACES` and EN/RU parity, and replaces inline clear in `evidence-graph.tsx`. | Task 8 | `web/components/filters/clear-filters-button.tsx`, `web/messages/{en,ru}.json`, `web/components/board/evidence-graph.tsx` | `web/components/filters/__tests__/clear-filters-button.dom.test.ts`, `i18n-parity.test.ts`, `i18n-client-namespaces.test.ts` | `docs/screens/components.md` | Implemented |
| `UIA-09` | A6 | Pure `url-filter-state.ts` + `useUrlFilters` + `FilterBar` commit discrete changes immediately via `router.replace(..., { scroll: false })`, debounce text 300ms, compose same-tick (`pendingRef`) and mid-debounce edits atomically, strip `page`/`cursor`, retain `preserveParams`, cancel timers on clear/unmount, reconcile back/forward, and surface `aria-busy` + `role="status"`. | Task 9 | `web/components/filters/{url-filter-state,use-url-filters,filter-bar}.ts(x)` | `url-filter-state.test.ts`, `use-url-filters.dom.test.ts`, `filter-bar.dom.test.ts` | `docs/screens/components.md` | Implemented |
| `UIA-10` | A8 | RSC-safe `CursorPager` renders First/Prev/Next + `pageExpired` `role="status"` recovery, suppresses empty `<nav>`, matches `NumberedPagination` chrome, and replaces ad-hoc pager in `specialist-assignments/page.tsx`. | Task 10 | `web/components/navigation/cursor-pager.tsx`, `web/app/(app)/specialist-assignments/page.tsx` | `web/components/navigation/__tests__/cursor-pager.test.ts` | `docs/screens/components.md`, `specialist-assignments.md` | Implemented |
| `UIA-11` | A9 | RSC-safe `Tabs` supports closed 4-mode ARIA adapter (`tabs \| nav \| radio \| group`), `size`, `tone`, `prefetch`, `testId`; migrates all 6 hand-rolled segments preserving ARIA/test contracts; fixes `ProposalReviews` active highlight, stray `?`, and C5 `kind` clear visibility. | Task 11 | `web/components/navigation/tabs.tsx`, `board-tools.tsx`, `automations-panel.tsx`, `auth-card.tsx`, `new-project-form.tsx`, `proposal-reviews.tsx`, `home-switch.tsx` | `tabs.test.ts`, `proposal-reviews.dom.test.ts`, `project-tabs.test.ts`, `new-project-form.test.ts` | `docs/screens/components.md`, `inbox.md`, `company-brain.md`, `chrome/top-nav.md` | Implemented |
| `UIA-12` | A10 | RSC-safe `StatusChip` + `statusChipClass` provide dark-mode-safe forest tones (`neutral \| muted \| good \| attention \| danger \| info`) and `span`/`Link` rendering; removes colliding `Chip` in `hitl-panel.tsx` and migrates `hitl-card.tsx`, `project-brain-panel.tsx`, and `run-header.tsx`. | Task 12 | `web/components/ui/status-chip.tsx`, `hitl-panel.tsx`, `hitl-card.tsx`, `project-brain-panel.tsx`, `run-header.tsx` | `status-chip.test.ts`, `run-header.test.ts`, `run-shell.test.ts` | `docs/screens/components.md` | Implemented |
| `UIA-13` | A11 | DRY `ModalSurface` (`web/components/ui/modal.tsx`) guarantees HeroUI `Modal` forest tokens, `aria-modal="true"`, busy-lock flags, non-bubbling `document` Escape bridge, and optional `disableTransform`; powers `ConfirmDialog`/`ConfirmDialogFrame`, `ScratchLaunchPopover`, and `MobileRailDrawer`; deletes `board/panels/use-modal-focus-trap.ts`. | Tasks 13a, 13b | `web/components/ui/modal.tsx`, `confirm-dialog*.tsx`, `scratch-launch-popover.tsx`, `mobile-rail-drawer.tsx`, `mcp-bind-dialogs.tsx`, `mcp-modal.tsx` | `modal.dom.test.ts`, `confirm-dialog-frame.test.ts`, 11 consumer `.dom.test.ts`, `scratch-launch-popover.dom.test.ts`, `mobile-rail-drawer.dom.test.ts` | `docs/screens/components.md`, `chrome/launch-dialog.md`, `chrome/top-nav.md` | Implemented |
| `UIA-14` | A13 | RSC-safe `PageHeader` standardizes amber-dash eyebrow + `26px`→`30px` from `sm` (`md`) / `24px` (`compact`) `<h1>`; **every production `app/**/page.tsx`** (65 of 66; only the `app/dev/**` harness is excluded) exports metadata rendered through the root `%s · MAIster` template. Titles that carry a private value — `/projects/[slug]` (project name, this change) and the pre-existing Flow Studio / Studio package routes — authorize before reading it; `/projects/[slug]` checks `getSessionUser` + active account + membership and reuses `getProjectBySlugCached` and `getProjectRoleCached` (`React.cache`) so the page body adds no second lookup. Every title added by this change for the remaining dynamic routes is a static localized section title (no session or DB read, no private identifier). Pages that render private data call `requireActiveSession()` before any input-driven `notFound()`. A filesystem guard fails CI when a new production page ships without metadata. | Task 14 | `web/components/ui/page-header.tsx`, `web/lib/authz.ts`, `web/lib/queries/project.ts`, `knowledge-view.tsx`, 59 page files | `page-header.test.ts`, `web/app/__tests__/metadata-auth.test.ts` | `docs/screens/components.md`, `company-brain.md`, `specialist-assignments.md` | Implemented |
| `UIA-15` | A14 | Reusable `<LogoMark />` exported from `logo.tsx`; inline non-brand `<svg>` and Unicode glyphs (`✕ ▾ → + ✔ ⚡ ★`) in A14 targets replaced with `@heroicons/react/24/outline` + `aria-hidden="true"` (preserving `"auto"` text in `project-card.tsx`). | Task 15 | `logo.tsx`, `auth-card.tsx`, `empty-state.tsx`, `density-toggle.tsx`, `project-card.tsx`, `user-menu.tsx` | `primitives.test.ts` icon guard, `project-card-auto-promoted.test.ts` | `docs/screens/components.md`, `chrome/top-nav.md` | Implemented |
| `UIA-16` | Docs/CI | All Phase 0 `Designed` docs flip to `Implemented` (grep-verified), zero source sentinels fail, and all CI-parity gates (`validate:docs:all`, `validate:contracts`, `lint`, `typecheck`, `test:unit`, `build`, targeted E2E, live Chrome check) pass. | Tasks 0a, 0b, 16 | All touched files and docs | Full verification matrix below | All updated docs | Implemented |

## Presentation State Boundaries

None of the three lifecycles below mutates persisted database rows, run statuses, or API wire contracts — all state is client/URL presentation only.

### `useUrlFilters` Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Debouncing: text input change (300ms timer armed)
    Debouncing --> Debouncing: further typing (timer reset)
    Debouncing --> Navigating: timer fires OR discrete filter change (folds draft atomically)
    Idle --> Navigating: discrete filter change (router.replace, pendingRef updated)
    Navigating --> Navigating: second edit before landing (composes onto pendingRef)
    Debouncing --> Navigating: clearFilters (cancels timer, commits defaults)
    Navigating --> Idle: searchParams string changes (pending cleared, reconciled)
    Debouncing --> [*]: unmount (timer cancelled)
```

### `ConfirmDialog` Busy-Lock Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Unmounted
    Unmounted --> Open: caller mounts ConfirmDialog (focus trapped, aria-modal=true)
    Open --> Unmounted: Escape, backdrop, or close trigger while busy=false (focus restored)
    Open --> BusyLocked: busy=true (Escape, backdrop, close disabled)
    BusyLocked --> BusyLocked: Escape, backdrop, or close ignored
    BusyLocked --> Open: request failed (busy=false, recovery message shown)
    BusyLocked --> Unmounted: request succeeded (caller unmounts, focus restored, scroll unlocked)
```

### `SelectField` Dual-Mode Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Controlled: value + onChange provided
    [*] --> UncontrolledForm: name + defaultValue provided (hidden input rendered)
    Controlled --> Controlled: user selects option (sentinel mapped to empty string when All)
    UncontrolledForm --> UncontrolledForm: user selects option (hidden input value updated)
    UncontrolledForm --> UncontrolledForm: external defaultValue prop changes (render-time reconciliation)
```

## Accessibility and Interaction Matrix

| Primitive | Semantic Contract | Keyboard / Focus Contract | Theme Contract |
| --- | --- | --- | --- |
| `Button` | Native button semantics via HeroUI `Button`; default `type="button"`; `isIconOnly` carries `aria-label` | Focus-visible ring; disabled/pending blocks activation | Forest tokens via `buttonRecipe`; never HeroUI `rounded-3xl` |
| `SelectField` | Visible `<Label>` or `aria-label`; `ListBox` listbox/option roles; hidden `<input name>` in GET-form mode | Arrow keys + Enter/Space + Escape; `""` sentinel never traps empty selection | `fieldRecipe` border/surface/focus tokens in light + dark |
| `TextField` / `SearchField` / `TextareaField` | `<Label>`, `aria-invalid`, `FieldError`, `SearchField.ClearButton` | Tab/Enter/Escape clear; native `<datalist>` preserved when `list` set | `fieldRecipe` (`paper` or `ivory` surface) |
| `CheckboxField` / `SwitchField` | Real visually-hidden `<input type="checkbox">` / `<input role="switch">` via `*.Content` (`display !== "none"`) | Reachable via `Tab`, toggled via `Space` | `group-data-[selected=true]` on `*.Content` using `bg-amber` |
| `FilterBar` / `ClearFiltersButton` | `aria-busy={isPending}` + `role="status" aria-live="polite"`; `ClearFiltersButton` absent (`null`) when inactive | Focus preserved across `router.replace(..., { scroll: false })` | Forest tokens; `XMarkIcon` + localized `common.clearFilters` |
| `CursorPager` | `<nav aria-label>`; omitted when empty; `pageExpired` renders `<p role="status">` | Standard link/button focus order | Matches `NumberedPagination` border/surface/mono tokens |
| `Tabs` | Closed `ARIA_MODE_ADAPTERS`: `tabs` (`tablist`/`tab`/`aria-selected`), `nav` (`<nav>`/`aria-current="page"`), `radio` (`radiogroup`/`radio`/`aria-checked`), `group` (`group`/`aria-pressed`) | Standard focus + click/Enter/Space | Active item clearly highlighted in light & dark |
| `StatusChip` | Inline `<span>` or `<Link>`; forwards `data-*`/`aria-*` | Link focus when `href` present | 6 dark-mode-safe forest tones (`neutral/muted/good/attention/danger/info`) |
| `ModalSurface` | `role="dialog"`, `aria-modal="true"`, `aria-labelledby={titleId}`, `XMarkIcon` close trigger (`aria-label`) | Focus trap, scroll lock, Escape close (incl. non-bubbling `document`), busy lock, focus restore on unmount; `disableTransform` avoids `position: fixed` shift | Forest `bg-paper`, `border-line`, `shadow-[var(--shadow-lg)]` |
| `PageHeader` | Single `<h1>` (`30px` `md` / `24px` `compact`) + amber-dash eyebrow; route `generateMetadata` auth-first | No interactive trap; heading hierarchy preserved | Forest `text-ink`, `text-mute`, `bg-amber` eyebrow dash |

## Completion Source Sentinels

All sentinels below must return **0 matches** at Task 16 closeout (excluding synthetic fixtures inside `color-tokens.test.ts`):

1. `rg -n -- "--status-red" web/`
2. `rg -n "board/panels/use-modal-focus-trap|function FilterSelect" web/components web/app`
3. `rg -n "peer hidden" web/components/auth/auth-card.tsx`
4. `rg -n "export function Chip" web/components/inbox/hitl-panel.tsx`
5. `rg -n "components/primitives\.ts" web/CLAUDE.md .ai-factory/rules/`
6. `rg -n "defaultTheme.*dark|default \`dark\`" web/CLAUDE.md .ai-factory/rules/ .ai-factory/DESCRIPTION.md`

## As-Built Verification

Executed on branch `feature/ui-cleanup` (2026-11-29):

| Gate | Command | Result |
| --- | --- | --- |
| 1. Lockfile & Vitest Discovery | `CI=true pnpm install --frozen-lockfile --offline`; `pnpm --filter maister-web exec vitest list --project unit <18 files>` | PASS — lockfile up to date (212ms); all 18 new `*.test.ts` files discovered by `unit` project |
| 2. Docs & Contracts (CI parity) | `CI=true pnpm validate:docs:all`; `CI=true pnpm validate:contracts` | PASS — 615/615 Mermaid blocks, 1,151 ADR anchors, 5,404 relative links, 199 indexed files, ERD current (239 tables), 28/28 contract checks, 5 adapter mirrors |
| 3. Typecheck (CI parity) | `NODE_OPTIONS=--max-old-space-size=6144 pnpm --filter maister-web typecheck` | PASS — exit 0, 0 TypeScript errors |
| 4. ESLint | `pnpm --filter maister-web exec eslint .` | PASS — exit 0, 0 errors, **4,521 warnings** (down **-11** from Task 0a baseline of 4,532; **0 warnings** across all created/modified files) |
| 5. Full Web Unit Suite | `pnpm --filter maister-web test:unit` (+ unsandboxed re-run of 11 git/socket/docker-probing suites) | PASS — **939/939 test files, 9,574/9,574 tests passing** (0 failures, 0 skipped new tests, 0 React/RAC console warnings in DOM tests) |
| 6. Source Sentinels & Docs Sweep | `rg` across all 6 sentinels + touched `docs/screens/*` | PASS — 0 non-test matches on `--status-red`, `board/panels/use-modal-focus-trap`, `function FilterSelect`, `peer hidden` (`auth-card.tsx`), `export function Chip` (`hitl-panel.tsx`), `components/primitives.ts`, `defaultTheme.*dark`, and residual A-scope `Designed` tags |
| 7. Production Build | `pnpm --filter maister-web build` | PASS — Next.js 16.4.6 (Turbopack) compiled in 56s, TypeScript finished in 29.9s, 0 errors |
| 8. Targeted Playwright E2E (12 specs) | `E2E_PORT=3117 pnpm --filter maister-web test:e2e <12 specs> --workers=2` + isolated `desk.spec.ts` & `i18n-client-messages.spec.ts` | PASS — **58/58 tests passing** across all 12 specs (fixed `pageHeaderRecipe` `shrink-0` responsive overflow caught by `desk.spec.ts` at `390px` / `768px` RU; `i18n-client-messages.spec.ts` verified cleanly on fresh DB separately from `auth-lifecycle.spec.ts`, which intentionally mutates `users.mustChange`) |
| 9. Live Chrome DevTools (`1440×900` + `390×844`, EN & RU, light & dark) | `pnpm --filter maister-web start` (`:3129`) + `chrome-devtools-mcp` | PASS — 0 console errors, 0 HTTP 500s, 0 `MISSING_MESSAGE`; uncookied `/login` `<html class="... light">`; dark toggle persists `theme=dark` via `document.cookie` on plain-HTTP localhost; `CheckboxField` in a11y tree (`display: inline-block`), fern-green fill (`rgb(88, 129, 87)` light / `rgb(150, 183, 149)` dark) with `::before` `display: none` (zero HeroUI blue bleed) and `--on-amber` checkmark (`rgb(255, 255, 255)` light / `rgb(12, 18, 13)` dark); `/settings` `AddButton` computes `40px` / `10px` with dark-mode `--on-amber` text `rgb(12, 18, 13)`; `/runs` `SelectField` triggers compute `36px` / `10px` / `pe: 12px`, date inputs `36px` / `10px`, Reset `36px`; `MobileRailDrawer` opens with `role="dialog" aria-modal="true"`, `dialog` `padding: 0px`, close button `position: static`, `0px` horizontal overflow, closes on `Escape`; all 65 production routes export `<Screen> · MAIster` `<title>` (verified live on `/login`, `/change-password`, `/`, `/settings`, `/knowledge/proposals/new`, `/runs`, `/observatory`, `/account`, `/product`) |
