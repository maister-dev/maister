# Company Brain and explicit access

Routes: `/knowledge`, `/knowledge/reviews`, `/knowledge/memory`, `/knowledge/{recordId}`, `/knowledge/proposals`,
`/knowledge/proposals/new`, `/knowledge/proposals/{proposalId}`,
`/knowledge/{recordId}/correct`, `/knowledge/witnesses/{witnessId}`,
`/settings/company-grants`, `/settings/company-grants/new`,
`/knowledge/results/{runId}/{revision}`.
Status: Implemented locally; cross-surface and full runtime qualification remains separate.
Source: `web/app/(app)/knowledge/`, `web/components/brain/knowledge-*`,
`web/components/brain/company-grant-*`.

Knowledge filters keep their URL parameters. The proposal owner, grant
principal, and memory promotion destination must be selected from their
current choices before submission.

- **C6 (Implemented):** Records debounce text and immediately apply owner, kind,
  confirmation, freshness and conflict. Clear preserves the page size. First
  and Next preserve the applied filters.
- **C7 (Implemented):** Memory auto-applies its owner selection, preserving a
  fixed agent. Proposals auto-apply owner and status. Each list uses First and
  Next. Legacy vault scope links remain valid.
- **C5 (Implemented):** Review owner changes preserve the selected kind and
  Pending or History view and restart the scoped result. The review list uses
  First and Next while preview navigation remains independent.

In Knowledge record detail, revision and conflict pagination keep the exact revision and each other’s cursor. Revision paging keeps the disclosure open. Company Grants paging keeps its selected page size.

## Knowledge workspace

[Linked mockups](../../.ai-factory/designs/knowledge-management.html) cover Records, the selected review, decision outcomes, the owner-aware vault catalog, note comparison and promotion. Use the scope and example-state controls to exercise accessible and unavailable selections. The production screen uses the existing HeroUI controls and i18n catalogs.

| Screen | Wide layout | Narrow layout and focus |
| --- | --- | --- |
| Records and proposals | Owner scope and filters above a paged list; selected record or proposal beside the list | A selected detail occupies the screen. Back restores the filter, scroll position and row focus. Keyboard activation moves focus to the detail heading. |
| Decision | Show owner, author, source, reviewed version, reason and acceptance effect. Show the reviewer, time and disposition in history. Mark missing legacy values as unrecorded. | Place actions after evidence in reading order. Announce the current outcome. On conflict retain the reason and offer to load the new version. |
| Vault and comparison | Owner and path navigation, safe preview/source, exact revision metadata and comparison | Navigate owner → folder → note → history as nested views. Historical detail offers comparison and restore as a new revision. Return to the current note before editing. |
| Note promotion | Show destination, exact source version, excerpt and intended outcome before submitting | The receipt links to the pending decision. The decision links to its authorized outcome. |

Use readable text labels for states in both themes. A successful empty response, protected content, insufficient evidence and retryable failure each have distinct copy. See the [review lifecycle](../system-analytics/company-brain.md#shared-human-review) and [vault contract](../system-analytics/agent-memory.md#human-catalog-historical-identity-and-review-rationale).

Revision comparison starts at the beginning of both note versions. Each column shows up to 32,768 UTF-16 code units and preserves complete characters. The content hashes indicate whether the entire note texts match, including any omitted suffix. Reading a continuation of the current note requires the same revision and current access.

After a decision, **Next proposal** continues from the selected review's position in the scoped queue. The open detail is revalidated on attention reconnect and review invalidation. In History, the same signal reloads the current filtered page and total. A withdrawn source clears the row, preview and result links. Vault outcomes page applied revisions independently of the proposed changes.

## JTBD

When I need a supported company or project assertion, I want to inspect its
original evidence, author and independent review states, so I can distinguish a
finding from a confirmed fact. When I administer company access, I want explicit
recipient/action grants without creating a repository.

## Roles & capabilities

| Authority                                      | Visible surface and actions                                                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Active user with current native read authority | Accessible search, records, exact revisions and witnesses; source restrictions still apply                                      |
| Current propose authority                      | Dedicated addition/correction form; own submitted proposal inspection                                                           |
| Current review authority                       | Authorized proposal queue and accept/reject controls                                                                            |
| Current confirm authority                      | Separate evidence selection and confirmation/revocation controls on the current record                                          |
| Current global administrator                   | Company grant list, recipient search, dedicated create form and exact-revision revoke dialog; no implicit company content grant |

Native services remain authoritative. `knowledgeOwnerChoices` uses the shared
SQL owner policy; `knowledgeRecordActions` applies narrower record grants.
Grant administration reuses `authorizeCompanyAdministrator`. A stale client
control cannot authorize a mutation. Reference denial and absence share the
same localized unavailable view.

## Navigation

The Knowledge rail entry opens the search surface. The existing
[Project Brain](projects/project-brain.md) links to a project-filtered structured
list; its indexing and improvement controls remain separate. Administrator
[Settings](settings-brain.md) links to company access. Proposal publication links
to the exact accepted revision; **Open current record** resolves the current
head before a new decision.

```mermaid
flowchart TD
    List["Knowledge search"] --> Record["Record and exact evidence"]
    List --> New["Dedicated proposal form"]
    New --> Proposal["Proposal inspection and review"]
    Proposal --> Exact["Exact published revision"]
    Exact --> Record
    Record --> Correction["Exact-base correction form"]
    Correction --> Proposal
    Settings["Settings"] --> Grants["Company authority history"]
    Grants --> Create["Dedicated grant form"]
    Grants --> Revoke["Shared confirmation dialog"]
```

## Layout & regions

Search uses URL-backed owner, kind, confirmation, freshness and conflict filters
and signed next-page links. Its table separates basis, confirmation and
freshness. Record details show the assertion, owner/visibility, attribution and
originating execution, source timestamps or unknowns, evidence, limitations and
accessible conflicting revision links. A shortened legacy assertion cannot be
silently submitted as a complete correction.

Proposal detail keeps publication state and its evidence together. The separate
confirmation panel selects available supporting witnesses and requires a
reason. Source inspection shows exact identity/version/digest, original source
group, availability and a bounded excerpt. The correction form retains original
witness references, including their versions and digests. Selecting another
relation for the same witness keeps both links. Selecting an existing relation
keeps one copy. Authors can retain or remove recorded limitations and
missing-evidence declarations. A newly entered witness ID blocks submission
until inspection succeeds or the reviewer clears the field.

Company authority history is view-only. New grants use a dedicated form with
searchable current recipients and explicit actions/classes. Revocation opens the
shared portaled confirmation, preserves its reason on failure and disables
closure/repeated confirmation while busy. Mutation feedback uses the shared
provider and localized errors. Uncertain retries retain their delivery identity
while input remains unchanged.

## States

```mermaid
stateDiagram-v2
    [*] --> Loading
    Loading --> Empty: no accessible matches
    Loading --> Readable: current native policy succeeds
    Loading --> Unavailable: reference absent or concealed
    Loading --> Error: unrelated failure
    Readable --> Pending: submit proposal
    Pending --> Accepted: authorized publication decision
    Pending --> Rejected: authorized rejection
    Accepted --> Unconfirmed: open published current revision
    Unconfirmed --> Confirmed: separate authority and available proof
    Confirmed --> Revoked: confirmed revocation dialog
    Readable --> Unavailable: refreshed access revoked
```

## Data & APIs

RSC readers call the same native services as the session/bearer API. Client
mutations use `/api/knowledge/sources`, `/api/knowledge/proposals`, proposal
`/decision`, record `/confirmations` and session-only `/api/company/grants`.
Owning behavior: [Company Brain](../system-analytics/company-brain.md),
[evidence](../system-analytics/company-brain-evidence.md). The interface does not
create an execution engine or mix private/librarian memory with company records.

## Native findings and exact result history

The existing run inspector renders structured findings only for the frozen native findings contract. Evidence links open exact record/witness/result identities. The retained result page shows current validity separately from its original schema digest, publication and collection timestamps. Superseded history stays inspectable under current project/source authority or explicit company assignment read authority with an exact retained input binding. Company result inspection includes a separate read-only original-assignment section: identity, revision and digest, followed by separately expandable requested work/verification, standing instructions, recurring request and captured authority. Historical authority describes the input; current grants still govern access. The result API omits private assignment input. Inspection does not collect or accept child work or confirm a Brain fact. The session-only API is documented in the [HTTP contract](../api/web.openapi.yaml); it does not widen MCP collection. Native execution capability remains behind the separate complete-disclosure and installed-package qualification gates.

## i18n

`findings` provides EN/RU native evidence/history labels. `knowledge` provides EN/RU labels and mutation feedback; `nav.knowledge`,
`brain.structuredKnowledge` and `settings.companyAccess*` provide entry points.
System-generated legacy/source-availability warnings use localized diagnostic copy, separately from authored limitations. Corrections retain selected missing-evidence declarations without copying generated diagnostics into authored knowledge. Captured source bytes and submitted assertions retain their original language.
Dates use the active locale and explicit UTC. Loading and error states reuse the
shared route skeleton and error boundary.

## Linked artifacts

- [ADR-202](../decisions.md#adr-202)
- [ADR-236](../decisions.md#adr-236-universal-multilingual-hybrid-retrieval-quantized-cursor-v2-lexical-only-degradation-and-dual-owner-indexing) (Implemented)
- [ADR-234](../decisions.md#adr-234-invisible-by-default-ambient-memory-injection-adr-213-relevance-guard-and-live-rbac-inline-disclosure) (Implemented)
- [ADR-235](../decisions.md#adr-235-two-track-human-authoring-non-destructive-freshness-overrides-atomic-accept-and-confirm-and-unified-memory-and-knowledge-ux) (Implemented)
- [HTTP contract](../api/web.openapi.yaml)
- [Public guide](../../site-docs/guides/company-brain.md)
- `web/e2e/company-brain.spec.ts` — native browser/session qualification;
  installed-package/live ACP qualification remains in its own lane.

## Proposal review (Implemented)

Read authorized proposal and decision history here. Pending items link to the filtered Inbox review group (filter tabs use shared `Tabs mode="nav"` with active highlight and `kind`-aware clear; `KnowledgeHeader` delegates to shared `PageHeader` and every `/knowledge*` route exports `generateMetadata`).

## Unified Memory and Knowledge UX and two-track controls (Implemented — ADR-236, ADR-234, ADR-235)

- **Navigation & IA:** Left-rail and page header rename to **"Memory & Knowledge"** (`Память и знания`), registered in `PRODUCT_RAIL_SECTION_IDS` with a pending review counter badge, active-state HeroUI tabs (`Browse & Search` `/knowledge`, `Reviews` `/knowledge/reviews`, `Agent Memory` `/knowledge/memory`), and `/knowledge/proposals` redirecting/aliasing seamlessly to `/knowledge/reviews?kind=knowledge` (Implemented).
- **Browse & Search (`/knowledge`):** `<KnowledgeOwner>` resolves human-readable Project/Company names (zero raw owner UUIDs); `<BrainStatusStrip>` displays active `Hybrid` vs `Lexical-only` mode (`GET /api/knowledge/status`), authorized counts, last indexed timestamp, and one-click `Reindex now` (`router.refresh()` + toast); search results render safe highlighted `<mark>` snippets from `CBKnowledgeSummary.snippet` (never `dangerouslySetInnerHTML`) and plain-language badges (`Note`, `Active`, `Verified`, `Stale`); the available owner and kind choices reflect current direct-edit authority. Authorized human editors get an **"Add note"** CTA opening `<DirectKnowledgeEditor>` (`POST /api/knowledge/records`) (Implemented).
- **Record detail (`/knowledge/{recordId}`):** Add and Edit keep the dialog open while saving, including when Escape, Cancel or the backdrop is used. A failed save keeps the draft and its request key for retry. Editing starts with the current tags. Clearing the field removes the tags. Exact edited revisions expose the retained change reason. Authorized human editors see direct **Edit** (`PATCH /api/knowledge/{recordId}`) and one-click **Mark stale / Mark current** (`POST /api/knowledge/{recordId}/freshness`) without creating a proposal or breaking `Verified` receipts; cryptographic SHA-256 digests, policy versions, and `source_acl_key` sit inside a collapsed `<details>` **"Verification details"** disclosure (Implemented).
- **Proposals & Reviews (`/knowledge/proposals/new`, `/knowledge/reviews`, `/knowledge/proposals/{proposalId}`):** `<KnowledgeProposalForm>` enforces visible `<label>`s and placeholders plus a **Witness Picker** that shows the newest matching evidence the author can read. Its limit counts eligible witnesses after checking the owner and all required source permissions; `<ProposalReviews>` and `/knowledge/proposals/{proposalId}` share `<KnowledgeProposalDecisionBar>` offering inline **"Accept & Confirm"** (`acceptAndConfirm: true` ONLY when `canAcceptAndConfirm === true`), "Accept without confirming", and "Reject". Both review surfaces submit the available supporting witness IDs for atomic confirmation.
- **Agent & Personal Memory (`/knowledge/memory`):** Adds an **"Open Personal Memory"** CTA opening `<LibrarianMemoryDialog>` alongside vault browsing (Implemented).

## Shared Knowledge workspace (Implemented)

Browse folders or Unorganized, create a topic from selections and follow relations, contextual backlinks and tags. My Memory opens the same page controls for the current owner.

Use **Attach sources** while editing a project note to inspect and select existing notes, indexed sections, Run overviews or exact Run results. The attachments publish with the note. If an indexed section changes before save, search again and select its current version. Search results with a verified vector match can expand the matching **Semantic passage**.

The **Obsidian snapshot** dialog gives import conflicts and file diffs room to read. The import preview identifies missing, ambiguous and out-of-collection links before **Apply import**. If the preview expires, create a fresh preview from the selected archive before applying it. After a successful import, close the receipt to return to the refreshed folder tree.

[Workspace contract](../system-analytics/shared-knowledge-workspace.md).


## Personal memory and lesson evidence

Open [My Memory](my-memory.md) to find [personal notes](my-memory-note.md) and inspect [private Scratch lesson cards](scratch-lesson-review.md). The [task decision](task-lesson-evidence.md) and [Scratch selection](scratch-lesson-evidence.md) pages open cited evidence under current source access.
