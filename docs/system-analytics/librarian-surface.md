# Librarian surface

## Purpose

The **librarian's place in the application shell**: a persistent top-navigation
entry with a small state indicator, and a right-side panel mounted once in the
authenticated layout that survives route changes. The domain owns the entry and its
indicator semantics, the panel's presentation modes by breakpoint, focus and scroll
behaviour, the subject captured with each message, the Needs attention / Related work
region, the composer's controls and their disabled reasons, keyboard coexistence with
the scratch launcher, and the `librarian` i18n namespace. It does **not** own the
conversation records or turn lifecycle
([`librarian-conversation.md`](librarian-conversation.md)), card semantics
([`librarian-operations.md`](librarian-operations.md)), or the global counters
([`attention.md`](attention.md)); the panel's regions, roles and states are laid out
in the [screen reference](../screens/chrome/librarian-panel.md). The panel never
absorbs the Studio assistant's or a scratch run's history — each composer keeps its
own identity and focus owner. The decision is
[ADR-191](../decisions.md#adr-191-librarian-surface-top-navigation-entry-and-right-side-panel).
The whole domain is **Implemented**.

## Domain entities

- **Top-nav entry** (Implemented) — `web/components/librarian/librarian-trigger.tsx` in
  the right group of `top-nav.tsx`; icon plus label where space permits, an
  accessible icon when compact.
- **Indicator** (Implemented) — one of `running | unread | action_required`, or none;
  `unread` from `librarian_conversations.read_through_seq`, `action_required` from
  pending owner cards; never a number.
- **Panel** (Implemented) — `web/components/librarian/librarian-panel.tsx`, mounted in
  `web/app/(app)/layout.tsx`: docked non-modal at ≥ `xl`, modal sheet at
  `md`–`xl`, full screen below `md`; an expanded reading mode for long statements.
  Two more rules from `librarianPanelMode` ([ADR-191](../decisions.md#adr-191) D4,
  D6): on the wide routes (`/runs/`, `/studio/edit/`, `/studio/local`) it docks only
  at ≥ `2xl`, and while another assistant composer (scratch, Studio AI) is visible
  it opens as the sheet, so two composers are never side by side.
- **Message list** (Implemented) — built on `TranscriptView`; the active turn
  shows a responding state from the conversation snapshot refreshed by librarian
  stream pointers, without an additional run subscription. The reply text appears
  when the turn finishes; jump-to-latest appears when the reader has scrolled up.
- **Subject chip** (Implemented) — **General / Общий вопрос** or the selected task(s);
  stored on the message at send (`librarian_messages.subject`).
- **Composer** (Implemented) — Send, Stop response, queued-message chips with Withdraw,
  Reset context and Memory entries; draft persisted per user in `localStorage` inside
  try/catch.
- **Needs attention / Related work region** (Implemented) — live domain reads from
  `getLinkedWork`, never copied chat text.
- **`librarian` i18n namespace** (Implemented) — `web/messages/en.json` and `ru.json`,
  distinct copy in both.

## State machine

The indicator is derived per read, so this diagram describes precedence rather than a
persisted machine: an action owed by the owner outranks a running response, which
outranks unread results (Implemented).

```mermaid
stateDiagram-v2
    [*] --> Quiet
    Quiet --> Running: a turn is admitted or running
    Quiet --> Unread: a message past read_through_seq arrives
    Quiet --> ActionRequired: a pending owner card exists
    Running --> Unread: turn ends with an unread reply
    Running --> ActionRequired: turn proposes a card requiring the owner
    Unread --> Quiet: read cursor advanced past the latest seq
    ActionRequired --> Unread: card decided with unread messages left
    ActionRequired --> Quiet: card decided, nothing unread
    note right of ActionRequired
        indicator only, never a numeric global count
    end note
```

## Process flows

Presentation mode follows the viewport; the conversation, draft and scroll position
belong to the layout-level panel and survive every switch (Implemented).

```mermaid
flowchart TD
    A["entry activated"] --> B{"viewport width"}
    B -- "xl and wider" --> C["docked beside the page, non-modal"]
    B -- "md to xl" --> D["modal sheet, focus trapped"]
    B -- "below md" --> E["full screen, focus trapped"]
    C --> F["focus the composer"]
    D --> F
    E --> F
    F --> G["close restores focus to the invoker"]
    H["route change or collapse"] --> I["conversation, draft and scroll kept"]
```

Sending from the panel. The subject travels with the message, so navigating away
cannot retarget it; the stream refreshes the list and the indicator (Implemented).

```mermaid
sequenceDiagram
    participant U as Owner
    participant P as Librarian panel
    participant W as Session routes
    participant S as Librarian stream
    U->>P: type, pick subject, Send
    P->>W: POST /api/librarian/messages with clientMessageId, body, subject
    W-->>P: 202 message and turn with queue position
    P->>P: clear draft, show queued chip with Withdraw
    U->>P: navigate to another route
    Note over P: subject of the queued message unchanged
    S-->>P: librarian.turn running
    P->>W: GET conversation and messages
    W-->>P: active turn snapshot
    P->>P: show responding state
    S-->>P: librarian.message reply
    P->>W: GET conversation and messages
    W-->>P: settled reply and current active turn
    P->>P: append without moving a scrolled-up reader, show jump-to-latest
```

Two stop controls, never merged: one ends the librarian's response, the other is a
run action on launched work and is offered only through its own named control
(Implemented).

```mermaid
flowchart LR
    A["Stop response"] --> B["POST /api/librarian/turns/current/stop"]
    B --> C["turn stopped, task runs untouched"]
    D["Stop run on a task chip or card"] --> E["run_cancel operation or run page"]
    E --> F["that run cancelled, librarian turn untouched"]
```

## Current work and Action history (Implemented)

- Default work is limited to current-segment receipts with causal message links, compact related tasks and an independent attention cue. Action history offers bounded keyboard-accessible pages and restores focus when closed.
- Count pending authorized confirmations and unresolved effects before limiting the display. An uncertain card decision suppresses repeat controls. Old failed or refused actions appear in history unless a current canonical read supports authorized remediation.
- Action history is available after reset and reopen. Receipts use localized action labels and canonical task keys, and show missing targets separately from historical outcomes.

## Expectations

- **ASK-02:** (Implemented) Only the active conversation owner may answer its private question and resume the exact suspended turn once.

- **LUI-01:** The top-nav entry MUST render on every `(app)` route with an accessible name and an indicator of `running | unread | action_required`, and MUST NEVER show a numeric global count, enforced by `librarian-trigger.tsx` in `top-nav.tsx` (Implemented).
- **LUI-02:** The panel MUST be mounted in `(app)/layout.tsx`, navigation and collapse MUST preserve conversation, draft and scroll, and reload MUST restore messages and pending operations, enforced by `librarian-panel.tsx` (Implemented).
- **LUI-03:** The panel MUST be docked non-modal at ≥ `xl`, a modal sheet at `md`–`xl` and full screen below `md`, and at 390 px it MUST show no horizontal overflow with Send visible, enforced by the panel's breakpoint layout (Implemented).
- **LUI-04:** A message MUST store its subject at send time, and a route change MUST NEVER retarget a queued message or a pending card, enforced by `librarian_messages.subject` written in `appendOwnerMessage` (Implemented).
- **LUI-05:** Opening MUST focus the composer, closing MUST restore focus to the invoker, and modal modes MUST trap focus, enforced by `useModalA11y` for the responsive drawer and `ModalSurface` for the memory dialog (Implemented).
- **LUI-06:** Arriving messages MUST NEVER move a reader who scrolled up, and a jump-to-latest control MUST appear, enforced by the panel's message list (Implemented).
- **LUI-07:** "Stop response" and "Stop run" MUST be distinct named controls, and every disabled control MUST state its reason, enforced by the panel composer and card controls (Implemented).
- **LUI-08:** Every string in the `librarian` namespace MUST exist in EN and RU with distinct copy, enforced by `web/messages/en.json` and `web/messages/ru.json` (Implemented).
- **LUI-09:** The librarian MUST bind no Cmd/Ctrl+K, and the scratch shortcut MUST still work while the panel is docked, enforced by the panel registering no key binding (Implemented).
- **LUI-10:** The Needs attention / Related work region MUST render from live domain reads, enforced by `readCurrentWork` in `web/lib/librarian/action-history.ts` (Implemented).

## Edge cases

No `EDGE-LUI` ids are declared; the surface renders the conversation domain's refusals
as visible states rather than adding its own:

- The librarian disabled by an admin shows the entry with a disabled composer whose reason names the setting — the admission refusal [`MaisterError("CONFIG")`](../error-taxonomy.md#codes) (Implemented).
- No ready runner shows the same disabled composer with the runner reason — [`MaisterError("EXECUTOR_UNAVAILABLE")`](../error-taxonomy.md#codes) (Implemented).
- An exhausted daily turn cap or a turn past its deadline shows the budget state and keeps the draft — [`MaisterError("BUDGET_EXCEEDED")`](../error-taxonomy.md#codes) (Implemented).
- A card whose target moved shows the refusal and the current target instead of a success glyph — [`MaisterError("CONFLICT")`](../error-taxonomy.md#codes) `target_changed` (Implemented).

## Linked artifacts

- [ADR-191 — librarian surface](../decisions.md#adr-191-librarian-surface-top-navigation-entry-and-right-side-panel) · [record](../decisions/adr-191.md)
- [ADR-172 — home navigation](../decisions.md#adr-172) · [ADR-169 — attention counters](../decisions.md#adr-169)
- [Librarian requirement traceability](librarian-traceability.md)
- [Product brief — personal librarian](../pv/personal-librarian.md)
- [Screen reference — librarian panel](../screens/chrome/librarian-panel.md) · [Screen reference — top nav](../screens/chrome/top-nav.md)
- [Attention](attention.md) · [Home navigation](home-navigation.md) · [Scratch runs](scratch-runs.md)
- [`web/components/chrome/top-nav.tsx`](../../web/components/chrome/top-nav.tsx) · [`web/components/run-transcript/transcript-view.tsx`](../../web/components/run-transcript/transcript-view.tsx) · `web/app/(app)/layout.tsx` (the panel's mount point)

## Child Run peek (Implemented)

See the [navigation contract](run-peek-navigation.md) and [authorized data/live-delivery contract](run-peek-data.md). Existing execution/result lifecycle semantics remain authoritative.
