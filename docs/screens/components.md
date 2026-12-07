# Shared UI primitives (`components.md`)

- **Kind:** primitive (reusable building blocks shared across screens, blocks
  and chrome — not a route).
- **Status:** Implemented.
- **Source:** `web/components/ui/primitives.ts`, `web/components/ui/*`, `web/components/filters/*`, `web/components/navigation/{tabs,numbered-pagination,cursor-pager}.tsx`, and the token conventions documented below.

## Primitives layer and form wrappers (Implemented — UI cleanup A-scope)

`web/components/ui/primitives.ts` (RSC-safe, `tailwind-variants`) is the single source of variant geometry and forest tokens across HeroUI v3 wrappers so `@heroui/styles`'s default `rounded-3xl` (`18px`) and blue `--accent` never drift across screens.

- **Button scale (`buttonRecipe` / `web/components/ui/button.tsx`):** `sm` = `h-8 rounded-md px-2.5 text-[11px]` (`32px`, `r=6px`); `md` = `h-9 rounded-lg px-3.5 text-[12.5px]` (`36px`, `r=10px`); `lg` = `h-10 rounded-lg px-4 text-[13px]` (`40px`, `r=10px`); `isIconOnly` uses square widths (`w-8`/`w-9`/`w-10`, `px-0`). Default `type="button"`.
- **Field scale (`fieldRecipe` / `select-field.tsx`, `text-field.tsx`):** `sm` = `h-8 rounded-md px-2.5 text-[11.5px]` (`32px`, `r=6px`) for dense inline toolbars; `md` = `h-9 rounded-lg px-3 text-[12px]` (`36px`, `r=10px`) for filter bars, forms, and modals; `surface` = `"paper"` (default) | `"ivory"`; `multiline` = `h-auto min-h-[72px] py-2`.
- **`SelectField` (`web/components/ui/select-field.tsx`):** HeroUI `Select` + `ListBox` accepting typed `options[]`; supports controlled (`value`/`onChange`) and uncontrolled GET-form (`name` + hidden `<input>` + render-time `defaultValue` reconciliation). Option keys are prefixed internally (`v:<value>`, plus a reserved key for `""`), so any option value — including ones that look like internal keys — round-trips verbatim. A `value`/`defaultValue` that matches no option (a deleted project slug in an old URL) falls back to the `""` option when one exists, so a stale value is never resubmitted. A disabled select disables its hidden input too, so it is excluded from form submission. `errorMessage` alone marks the field invalid (React Aria's `FieldError` renders nothing otherwise).
- **`TextField` / `SearchField` / `TextareaField` (`web/components/ui/text-field.tsx`):** HeroUI wrappers over `fieldRecipe`; `errorMessage` implies `isInvalid` on all three. `SearchField` exposes a 24px clear button, `Enter` → `onSubmit`, `Escape` → clear, and swaps its amber focus ring for danger when invalid; `TextField` forwards native `list` for `<datalist>`. Labels use the shared `FIELD_LABEL_CLASS`.
- **`CheckboxField` / `SwitchField` (`web/components/ui/checkbox-field.tsx`):** HeroUI v3.2.6 wrappers including mandatory `Checkbox.Content` / `Switch.Content` so a real visually-hidden `<input>` (`display !== "none"`) stays keyboard-reachable (`Tab`/`Space`) in the accessibility tree. They neutralise two `@heroui/styles` layers that otherwise leak through: `.checkbox__control::before` (paints the blue `--accent` over the amber fill → `before:hidden`) and `.switch__thumb`'s own margin shift (doubles our translate → `ms-0`). Checked marks and the selected thumb use `--on-amber` for dark-mode contrast.
- **`FilterBar`, `useUrlFilters`, `ClearFiltersButton` (`web/components/filters/*`):** Generalize the auto-apply filter rules below using pure `url-filter-state.ts`, in-flight patch composition, 300ms debounced text (folded atomically on discrete filter changes), automatic `page`/`cursor` stripping, `aria-busy` + `role="status"` pending indicator, and `ClearFiltersButton` (hidden when inactive; localized via `common.clearFilters`; `disabled` renders an inert control in both button and link modes). External Back/Forward cancels an armed debounce and drops drafts; the hook's own navigation landing keeps text typed meanwhile. **Adoption:** Admin Users, Work, Runs, Activity and Studio use the shared bar and hook. The Desk, review filters, and evidence graph also use the shared Clear control. The Observatory has its own shared-provider bar.
- **`CursorPager` (`web/components/navigation/cursor-pager.tsx`):** RSC-safe pager (First with `ChevronDoubleLeftIcon` / Prev / Next + `pageExpired` `role="status"` recovery; suppressed when empty) matching `NumberedPagination` chrome (`surface="panel"` = `border-t border-line px-5 py-3`). `disabled` blocks callbacks and renders link mode as inert controls while a page loads. Use `NumberedPagination` for offset reads with a reachable last page. A cursor-bound reader such as the proposal review queue can report an authorized total while still using `CursorPager`. Keep First and Next available on an empty page with a continuation. A destination with a section fragment uses the browser's native link navigation so the restored URL has exactly one fragment.
- **`StatusChip` (`web/components/ui/status-chip.tsx`):** RSC-safe chip (`<span>` or `<Link>`) + `statusChipClass` over 6 dark-mode-safe forest tones (`neutral | muted | good | attention | danger | info`), plus `size: "sm" | "md"` (10px / 11px) and `casing: "upper" | "normal"` so consumers do not re-override font classes. `attention` uses the warm `--attention` / `--attention-soft` tokens — `--amber` is the fern-green brand accent, not a warning colour.
- **`ModalSurface` (`web/components/ui/modal.tsx`):** Shared HeroUI `Modal` shell guaranteeing forest surface tokens, `aria-modal="true"`, busy-lock dismissal guards, `XMarkIcon` close trigger (default label `Close`), and optional `disableTransform` (`animate-none !will-change-auto`) for modals hosting `position: fixed` caret popovers. The backdrop sits at `z-[200]`, above the Librarian panel (`z-[60]`) and its memory dialog uses the shared modal stacking order. Nested confirmation stays above its opener. A document-level `Escape` reaches only the most recently opened modal (ranked by open order, not effect order) and respects that modal's busy lock. When `title` is set without `titleId`, a generated id labels the dialog. Focus returns to the opener on close, including when focus had moved inside. It cancels HeroUI's own dialog padding and absolute close-button placement (`p-0`, `static`).
- **`PageHeader` (`web/components/ui/page-header.tsx`):** RSC-safe header standardizing the amber-dash eyebrow (`before:h-px before:w-[18px] before:bg-amber`) and `<h1>` scale (`md`: `26px` → `30px` from `sm`, `compact`: `24px`).
- **Contrast tokens:** filled amber and danger surfaces use `text-on-amber` / `text-on-danger` (`#ffffff` light, `#0c120d` dark). Plain `text-white` measured 1.66:1 on dark amber and 2.62:1 on dark danger.

**Documented exceptions (do not force into generic wrappers):** `web/components/workbench/lifecycle-actions.tsx` (custom compact workbench dialog), `web/components/mcp/mcp-select.tsx` (grouped multi-select badge grid), `web/components/workbench/branch-select.tsx` (URL-routing searchable combobox), `web/components/flows/node-form/multi-select-field.tsx` (creatable chip-picker), `web/components/flows/editor/editor-top-bar.tsx` (toolbar toggle group), and `web/components/flows/code-editor-inner.tsx` (CodeMirror syntax theme).

> This is the canonical reference for the small, cross-cutting UI building
> blocks that must look the **same everywhere**. When a screen needs a tab bar,
> a status/count chip, or a content card, use the pattern here instead of
> hand-rolling another variant — divergence here is exactly the drift this doc
> exists to prevent.

The app theme tokens (`--ink`, `--ink-2`, `--mute`, `--line`, `--paper`,
`--ivory`, `--amber`, `--amber-line`, `--amber-soft`, `--shadow-sm`, …) live in
`web/styles/globals.css` and are light/dark-tuned. Every primitive below is
expressed in those tokens — never raw hex.

## B-scope primitive extensions (Implemented)

| Primitive or surface | Contract |
| --- | --- |
| `TextField` | Accepts native `date` and `datetime-local` types, `min`/`max`/`step`, an input ref and autofocus. Optional start and end adornments share the focus-within amber or danger ring. The label and error stay linked to the input. An invalid field has a danger border at rest and a single danger ring while focused. |
| `ModalSurface` | `size` sets the dialog width to 440 (`sm`), 560 (`md`), 680 (`lg`) or 820px (`xl`) subject to the viewport. Centered dialogs cap height at `85vh`. Top-placed dialogs fit the space within the padded visual viewport. The body scrolls while the header and footer stay visible. The close button sits beside the title. |
| `Tabs` | `disabled` makes the whole control inert during a pending action. Buttons are disabled and links have no active destination. |
| `CheckboxField` | An uncontrolled checkbox reconciles changes in `defaultSelected` when its GET form receives new URL state. Its native input submits the configured name and value when checked. |
| `PopoverSurface` | HeroUI popover with a labeled interactive dialog, forest tokens, and Escape/outside-pointer dismissal. Escape returns focus to the trigger. Opening a modal dismisses the popover and transfers focus into the modal. The top nav uses `z-[60]` and the rail uses `z-[130]`. Modals use `z-[200]`. |

Native radio groups in run recovery, MCP binding and evaluation studies keep their browser keyboard behavior with `NATIVE_RADIO_CLASS`, which applies `accent-amber` and the forest focus ring. The Librarian panel, Run peek panel, Run shell and Flow run center keep the responsive split-pane shell so they can switch between inline complementary content and an overlay dialog without losing mounted state.

The sign-in, registration and forced password-change forms use shared fields and submit buttons. The password visibility control sits inside the field and accepts keyboard activation. Form errors use localized alerts, and a status message announces that a newly registered account awaits administrator activation.

## Feedback primitives (Implemented — UI completion batch)

The shared feedback layer is the only app-wide owner for transient mutation
outcomes and destructive confirmation. It lives under
`web/components/feedback/` and uses HeroUI v3 without a second component
library.

- **Feedback provider / toast:** one provider sits below the theme provider.
  Success uses the existing green-check convention; failure copy is localized,
  non-sensitive, and never shows a raw error code/message. A completed request
  emits at most one toast.
- **Confirm dialog:** a `ConfirmDialogFrame` owns deterministic frame markup;
  `ConfirmDialog` portals it to `document.body`. It supplies an accessible
  label, focus trap/restore, and busy lock. Escape, backdrop, cancel, and a
  repeat confirm do nothing while the unchanged destructive request is pending.
- **Error fallback / skeleton / liveness pill:** error fallback exposes only
  localized recovery plus a recognized diagnostic code label; skeletons mark
  their region `aria-busy`; liveness combines text, color, `aria-live`, and a
  reconnect action. These are presentation state and do not write run state.

The SDD evidence in the UI-completion specification records the implementation
and validation of this contract.

## Tabs — the segmented control

`Tabs` (`web/components/navigation/tabs.tsx`) is the **one** tab/segmented-control
component. It is the rounded-full "pill track" look used by the project board
nav, the run workbench strip, the Flow Studio package viewer, the run inspector,
and the portfolio density toggle. There is no other tab style.

### Why one component renders both Server and Client tabs

`Tabs` has **no `"use client"` directive** and uses no hooks, so it adopts its
importer's environment:

- **href mode** — an item with `href` renders as a `next/link` `<Link>`. Used by
  URL-driven navigation in Server Components (project board, workbench, package
  viewer). Tab state lives in the URL and survives refresh / back-forward.
- **onSelect mode** — an item without `href` renders as a `<button>` that calls
  `onSelect(key)`. Used by state-driven controls in Client Components (run
  inspector, density toggle).

A single file therefore serves both worlds without a client/server split. Do not
fork it.

### API

```ts
interface TabItem {
  key: string;
  label: ReactNode;
  href?: string;      // present → <Link> (href mode); absent → <button> (onSelect mode)
  prefetch?: boolean; // forwarded to <Link> (e.g. false for the HomeSwitch)
  scroll?: boolean;   // forwarded to <Link>
  count?: number;     // optional trailing count badge (uses the chip styling below)
  icon?: ReactNode;   // optional leading glyph (e.g. density toggle)
  disabled?: boolean; // disables an individual tab or link item (skipped by roving keyboard)
  testId?: string;    // forwarded as data-testid on the tab
}

interface TabsProps {
  items: TabItem[];
  activeKey: string;
  onSelect?: (key: string) => void;          // required for href-less items
  mode?: "tabs" | "nav" | "radio" | "group"; // ARIA contract, default "tabs"
  layout?: "inline" | "fill";                // inline (default) = auto width; fill = full-width equal columns
  size?: "sm" | "md";                        // sm = min-h-6 (24px target), md default
  tone?: "mono" | "sans";                    // mono uppercase (default) | sans 12px
  ariaLabel?: string;
  disabled?: boolean;                        // disables buttons, link destinations, and selection
  className?: string;                        // outer spacing or responsive display only
  testId?: string;                           // data-testid on the track
}
```

### Rules

- **Never restyle a tab inline.** Visual changes go into `tabsRecipe` so every
  consumer moves together. Consumers pass data (`items`, `activeKey`), not
  classes — `className` is limited to outer spacing and responsive display
  (e.g. the HomeSwitch's `hidden md:inline-flex`). The track is merged with
  `tailwind-merge`, so a consumer `hidden` really removes the recipe's
  `inline-flex` below `md` instead of losing on stylesheet order (`EDGE-NAV-02`).
- **`layout="fill"`** for tab bars that should span a fixed-width container with
  equal columns (the run-inspector sidebar). Everything else uses `inline`.
- **Counts** render through the shared chip (amber-tinted when active, neutral
  otherwise) — do not add a second count visual.
- **Active state & ARIA modes (Implemented):** default `mode="tabs"` renders `role="tablist"`/`role="tab"`/`aria-selected`; `mode="nav"` renders `<nav>` + `aria-current="page"`; `mode="radio"` renders `role="radiogroup"`/`role="radio"`/`aria-checked`; `mode="group"` renders `role="group"`/`aria-pressed`. Tests pin the mode-specific ARIA contract and `href`.
- **Keyboard (Implemented):** in onSelect mode, `tabs` and `radio` use roving focus — only the active item is in the tab order; `ArrowLeft`/`ArrowRight` (and Up/Down) wrap, `Home`/`End` jump, and focus follows selection. `group` keeps every button tabbable and ignores arrows. `nav` items are links and use normal tab order. The component stays hook-free and RSC-safe.

### Choosing the mode

```mermaid
flowchart TD
  A[Need a tab / segmented control] --> B{Tab state in the URL?}
  B -->|Yes| C[href mode: pass item.href, no onSelect]
  B -->|No| D[onSelect mode: omit href, pass onSelect]
  C --> E{Fixed-width container, equal columns?}
  D --> E
  E -->|Yes| F[layout=fill]
  E -->|No| G[layout=inline default]
```

### Documented exceptions

Two controls are intentionally **not** `Tabs`, but share its tokens:

- **Flow Studio editor toolbar toggles** (`web/components/flows/editor/editor-top-bar.tsx`)
  — the Graph / Files / YAML / Diff drawer toggles sit inside a toolbar next to
  Save/Publish and read as `rounded-md` buttons, not a pill track. They use the
  same `line` / `amber-soft` / `amber` / `ivory` tokens. Treat them as a toolbar
  toggle group, not page navigation.

## Auto-apply filter bar (Implemented — first consumer: Observatory)

A filter bar whose controls take effect the moment they change, with **no Apply
button**. Locked by
[ADR-178](../decisions.md#adr-178-observatory-overview-table-day-aligned-period-url-views-and-auto-apply-filters)
for the Observatory; other screens keep their GET-form bars until they get their
own task. Do not convert a bar to this pattern in passing.

### Rules

- **The URL is the state.** Every control reads its value from the current search
  params and writes back to them. No `useState` mirror of a committed filter, so
  a deep link, a refresh and a back/forward all reproduce the same page.
- **Commit with `router.replace(href, { scroll: false })` inside a
  `useTransition`.** `replace`, not `push`, so a slider of intermediate filter
  states does not fill the history stack; `scroll: false` so the page does not
  jump to the top on every keystroke-free change.
  **Consequence, stated plainly:** because `replace` overwrites the current
  history entry, Back does NOT step through previous filter states — it leaves
  the page. That is the trade `replace` buys. A control that SHOULD be
  history-navigable (a view tab, say) belongs in a `<Link>` instead, which
  pushes; the Observatory's view tabs do exactly that.
- **Apply discrete changes immediately and debounce text by 300 ms.** Compose
  a draft with a second control or destination view where that view owns the
  field. Date ranges apply only as complete pairs.
- **Pending is visible and accessible.** While the transition is pending the bar
  carries `aria-busy` and shows a text-plus-colour indicator (never colour
  alone). The previous content stays on screen — a filter change never blanks the
  page.
- **Clearing a field removes its param**, rather than writing an empty value —
  an empty param is a different URL for the same page.
- **Compose each commit onto the edits still in flight.** The bar's view of the
  current filters is a SERVER value: it does not change until a round-trip
  lands. A second control touched before then, built from that stale value,
  silently overwrites the first edit — and because these controls are
  uncontrolled and re-keyed on their effective value, the discarded one keeps
  DISPLAYING the reader's choice while the page is filtered by something else.
  Accumulate the patch, and discard it the moment the URL the state represents
  changes — that covers both the navigation landing and the reader leaving
  through a link, after which replaying it would re-impose a filter they
  dropped. Do NOT key that reset on the transition's pending flag: a transition
  whose scope schedules no state update settles before the page it asked for
  arrives.
- **Compose pending edits above the bar and related navigation.** A shared
  owner supplies the filter controls and view links with the current patch and
  draft. The destination view retains only the filters it supports.
- **A param the current view does not own is not a filter.** Where the field set
  varies by view (or tab, or mode), drop the unowned params where the URL is
  PARSED, so the applied filters and the rendered controls come from one
  ownership rule. Dropping them only when building the tab link leaves a
  bookmark or a pasted URL narrowing the page through a control it never shows.
- **Announce a draft where an operator needs to distinguish it from applied
  results.** Use an accessible description until the committed navigation
  lands. Browser history disarms a pending text update.
- **Mount the bar once, above any view switch.** If the bar re-mounts when the
  view changes, text typed but not yet committed is lost.
- **Every control has a visible `<label>`** (or, for a grouped control like a
  preset track, a `<fieldset>` whose `<legend>` names the group).
- **This pattern requires JavaScript.** It replaces a GET form rather than
  enhancing one, so a surface that must work without JS keeps its form. The
  Observatory is a read-only view where that trade is acceptable; weigh it
  before adopting the pattern elsewhere.

### Two implementations of the same rules

| | Observatory bar | `FilterBar` + `useUrlFilters` |
| - | - | - |
| Source | `observatory/observatory-filter-bar.tsx` + `observatory-filter-state.tsx` | `web/components/filters/*` |
| Free text commits on | 300ms debounce | 300ms debounce after the last keystroke; a discrete change mid-debounce folds the draft in and cancels the timer |
| In-flight patch owner | mandatory shared provider above every URL-building consumer (view tabs, reset links) | the hook instance; consumers that build URLs must read `values` from the same hook |
| Unsent-draft hint | rendered beside the field | not rendered — the debounce commits within 300ms, so a draft is never left standing |
| Back/Forward | discards the patch | cancels an armed debounce and drops drafts; the hook's own landing keeps text typed meanwhile |
| Consumers | Observatory portfolio + project | Admin Users, Work, Runs, Activity |

Both strip `page`/`cursor` on every filter change, remove a param instead of
writing its default, and expose `aria-busy` plus a text status while pending.
Do not migrate the Observatory to the generic hook without carrying over its
provider: its view tabs and reset links build URLs outside the bar.

### Numeric cells and local time (Implemented)

- **Numeric cells** use the inline convention `text-right tabular-nums` on both
  the `<th>` and the `<td>` (durations, tokens, counts). IDs, statuses and dates
  stay left-aligned. Missing values render `—`, never `0`. No shared variant
  module.
- **`<LocalTime iso>`** (`web/components/ui/local-time.tsx`, client) renders a
  stored UTC instant after hydration in the viewer's browser zone, in the page
  language (`<html lang>`), with an explicit date/time field set plus
  `timeZoneName:"short"` (`dateStyle` cannot be combined with a zone name),
  inside `<time dateTime>`, with the IANA zone in `title`. The server render is
  the locale-neutral `YYYY-MM-DD HH:mm UTC`, so the pre-hydration text is never
  an unlabeled different time and needs no intl context. Used on the task page (history, timeline, activity log), home
  activity/work tables and `/runs`. Views that are explicitly labeled UTC
  (agent/admin) are unchanged.

## Pill / Badge / count chip

A small inline chip used for statuses, counts, lifecycle labels and metadata
tags. Use `StatusChip` (or `statusChipClass` where a non-component class string
is needed); do not hand-roll a pill. Six tones:

| Tone | Use | Tokens |
| - | - | - |
| `neutral` | default metadata | `border-line bg-paper text-ink-2` |
| `muted` | inactive counts, secondary tags | `border-line bg-ivory text-mute` |
| `good` | done / passed | `--good` / `--good-soft` |
| `attention` | waiting, queued, budget warnings | warm `--attention` / `--attention-soft` |
| `danger` | failed / crashed | `--danger` / `--danger-soft` |
| `info` | informational links and gates | `--accent-2` / `--accent-2-soft` |

`--amber` is the fern-green brand accent (active tab, primary button), not a
warning colour, so `attention` deliberately does not use it. The active tab's
count badge is the one amber chip (`border-amber-line bg-amber-soft text-amber`).

Sizing: `shape="pill"` (default) or `"tag"`; `size="sm"` (10px, default) or
`"md"` (11px); `casing="upper"` (default, `tracking-[0.06em]`) or `"normal"`
for branch names, gate ids and other case-sensitive text. Reach for `neutral`
first; escalate only when the state itself needs the reader's attention.

## Card

Content cards are a **token convention**, not yet a single component (≈14
hand-rolled card surfaces share the same shell). Keep them on the canonical
shell so they stay visually uniform:

- **Primary card** — `rounded-[14px] border border-line bg-paper`. The default
  for top-level cards (project cards, element cards, board flight cards).
- **Compact / nested card** — `rounded-[10px] border border-line bg-paper`. For
  denser lists and cards nested inside another surface.
- **Inset / muted panel** — swap `bg-paper` → `bg-ivory` for a recessed panel
  inside a card.

Interactive cards add `transition-colors hover:border-amber` and a focusable
wrapper. Do not introduce new corner radii or border colors for cards — pick the
nearest of the three shells above. (A shared `Card` component is a future
extraction; until then this convention is the contract.)

## Schedule & Event Automation Primitives (ADR-240 — Implemented)

Shared schedule and event authoring primitives live under
`web/components/schedules/` and read localized EN/RU copy from the client
`"scheduleBuilder"` namespace (registered in `web/i18n/client-namespaces.ts`):

- **`ComboBoxField`** (`web/components/ui/combobox-field.tsx`):
  Shared HeroUI `ComboBox` wrapper styled with `fieldRecipe`, `z-[260]`
  popover stacking (`min-w-[var(--trigger-width)]`, `shadow-[var(--shadow-md)]`),
  `allowsCustomValue={false}`, `allowsEmptyCollection`, accessible `ListBox`
  labeling, `readOnly` inertness (`isReadOnly`), inline `errorMessage`, and
  optional `hiddenInputName` for FormData submission.
- **`TimezoneCombobox`** (`web/components/schedules/timezone-combobox.tsx`):
  Searchable `ComboBoxField` pinning the browser local timezone and `UTC`
  first, formatting UTC offsets (`Europe/Moscow (UTC+3)`), filtering by IANA
  zone/region/offset, and supporting controlled, `readOnly`, and FormData
  hidden-input modes.
- **`CronScheduleBuilder`** (`web/components/schedules/cron-schedule-builder.tsx`):
  Dual-density recurring schedule builder powered by pure client-safe
  `web/lib/run-schedules/cron-builder.ts` (zero `croner` import).
  - `variant="full"` (Variant A modal): `Tabs` for `Interval · Daily · Weekly ·
    Monthly · Cron`, interactive day pills/time/interval/raw 5-field chips +
    power-user templates, live EN/RU summary + next 3 fires + high-frequency
    warning.
  - `variant="compact"` (Agents attach modal, Flow Studio frontmatter editor,
    Company Stand Inspections): dense inline controls + 1-click Cron editor
    disclosure + live preview + optional `allowClear`, `showTimezone`,
    `recommendedCron` badge/restore, and `readOnly`.
  - Unknown or complex 5-field expressions open verbatim in `Cron` mode and are
    never silently overwritten.
- **`OneTimeScheduleFields`** (`web/components/schedules/one-time-schedule-fields.tsx`):
  Shared one-time launch timing controls (standard and `compact` for
  `LaunchPopover`): timezone-aware quick chips (`+15 min`, `+1 hour`,
  `Today 18:00`, `Tomorrow 09:00`), accessible Date + Time inputs mapped to
  `YYYY-MM-DDTHH:mm`, `TimezoneCombobox`, live local + UTC preview + 60s tick
  note, and **conditional DST disambiguation** rendered **only** when
  `preview?.isAmbiguous === true`.
- **`EventTriggerPicker`** (`web/components/schedules/event-trigger-picker.tsx`):
  Grouped event-subscription picker backed by `web/lib/domain-events/event-catalog.ts`
  (100% coverage of `AGENT_TRIGGER_EVENT_KINDS` across 4 categories + quick
  bundles), search filter, selected chips bar, optional *Use package
  recommended* restore, lenient unknown-token warning badge, and collapsible
  structured `AgentEventMatchFilters` editor (`flowIds`, `actorTypes`, `causes`,
  `taskStatuses`, `runKinds`) showing only axes relevant to selected events.
  Parameterized by `allowedKinds` for project vs company event forms.

## Where this is used

- `Tabs` — `board/project-tabs.tsx`, `board/board-tools.tsx` (`group`),
  `workbench/workbench-tabs.tsx`, `studio/package-tabs.tsx`,
  `runs/run-inspector.tsx`, `runs/run-peek-content.tsx`,
  `observatory/observatory-views.tsx`, `chrome/home-switch.tsx` (`nav`, `sans`,
  `sm`), `inbox/proposal-reviews.tsx` (`nav`), `automations/automations-panel.tsx`
  (`nav`), `schedules/cron-schedule-builder.tsx` (`tabs`), `auth/auth-card.tsx` (`tabs`), `projects/new-project-form.tsx`
  (`radio`, `fill`), `portfolio/density-toggle.tsx` (`radio`).
- Schedule & event primitives — `schedules/timezone-combobox.tsx`,
  `schedules/cron-schedule-builder.tsx`, `schedules/one-time-schedule-fields.tsx`,
  `schedules/event-trigger-picker.tsx` (used in `schedules/automation-schedule-modal.tsx`,
  `board/launch-popover.tsx`, `board/panels/agents-attach-edit-modal.tsx`,
  `flows/artifact-editors/frontmatter-artifact-editor.tsx`, and
  `specialist-assignments/stand-inspection-schedule-form.tsx`).
- Auto-apply filter bar — Observatory portfolio and project routes
  (`observatory/observatory-filter-bar.tsx`: period presets + custom range, run
  kind, project, flow-ledger drill-down keys). Admin Users, Work, Runs, and
  Activity use `FilterBar` with `useUrlFilters`.
- `ClearFiltersButton` — `inbox/proposal-reviews.tsx`, `board/evidence-graph.tsx`.
- `StatusChip` — `inbox/hitl-card.tsx`, `inbox/hitl-panel.tsx`,
  `runs/run-header.tsx`, among others.
- Card convention — used app-wide; see the shells above.
- Clipboard image paste (`useImagePaste`, `PastedImageStrip`, `ImageAttachButton`, `MessageImageAttachments`) and `CapabilityComposer` `onPasteFiles`/`onDropFiles` — see [Clipboard image paste](../system-analytics/clipboard-image-paste.md).
