# Shared Knowledge workspace

**Status:** Implemented. The stand checklist records real-project and desktop Obsidian acceptance separately.

## Purpose

Members turn existing lessons and project evidence into durable Markdown pages. A reader can find a page, open its exact revision, follow its sources and review an evidence-backed change. The same page model serves the owner's private My Memory.

## Domain entities

| Entity | Durable identity and owner |
| --- | --- |
| Project page | Existing `brain_items.id` and project ownership. `brain_record_revisions(record_id, revision)` holds the body and revisioned path, tags, aliases and frontmatter. |
| Personal page | Existing `librarian_memory_items.id` and user ownership. `librarian_memory_item_revisions(item_id, revision)` holds the editable body and metadata. The legacy item's initial content stays immutable. A project relation does not change the owner. |
| Page connection | An occurrence belongs to a source revision and identifies an exact text span or frontmatter property. It binds to a typed target ID and optional revision. Folders, backlinks, connection context and shared tags are derived. |
| Source reference | Repository witness (source, selector, range, hash and commit when known), accepted Run result (`runId`, revision), or accessible Run history (event and anchor). Historical IDs and authorship stay as recorded. |
| Proposal and decision | A native project proposal or personal review card with a candidate version, expected target revision, diff, evidence references and retained decision. |
| Authoring guide | Immutable first-party built-in or installation replacement with revision and SHA-256. The installation selects the effective revision. Runs and turns retain the version they used. |
| Snapshot receipt | One project, actor, archive digest, reviewed heads and resolutions. A committed receipt identifies each applied revision. |

The [Brain ERD](../db/brain-domain.md), [Company Brain ERD](../db/company-brain-domain.md) and [Librarian ERD](../db/librarian-domain.md) own the data model.

## State machine

| From | Action | Result |
| --- | --- | --- |
| Unorganized | Associate reviewed selections with a topic | A new topic and exact references. Each original stays addressable. |
| Current revision N | Manual edit or snapshot apply with expected head N | Revision N+1 after one atomic commit. Unchanged input yields the existing head. |
| Evidence inspected | Extract or propose | Insufficient evidence, an editable candidate, or a reused receipt. |
| Pending proposal or card | Accept the reviewed version against N | Publish N+1 on the same ID, or create revision 1 for a new page. |
| Pending proposal or card | Reject, dismiss, stale target, or lost source permission | No publication. A stale review exposes the conflict to the authorized reviewer. |
| Live personal page | Owner selects Forget | The owner service withdraws all revisions and derived access and fences evidence replay. |

## Process flows

1. A member opens **Unorganized**, selects the existing lessons, previews source evidence and creates a topic with the evidence picker.
2. A human or agent opens a current or historical revision, follows a connection and discovers another item with a tag. Each disclosure checks the consuming principal and the underlying source.
3. Run A proposes a diff against the page it read. A reviewer opens each evidence item and publishes a revision. A fresh Run B finds that revision independently and applies it to its task.
4. A member exports the selected collection as a ZIP, edits the Markdown in Obsidian, previews reimport and applies the reviewed changes. A replay yields zero extra revisions.
5. An owner extracts a genuine preference from a private Scratch, edits and accepts it in review, and confirms reuse in a fresh private Scratch before exercising Forget.

### Page organization and snapshot exchange

Paths are relative to the owner, with slash separators and NFC Unicode. Comparison uses a lowercased NFC key. Empty, dot and parent components, absolute paths and backslashes are invalid. A page can have no organized path. Resolve owner-relative paths before short titles or aliases, and return an ambiguity when a short reference has several matches. Preserve an existing occurrence binding across rename, move, and path reuse. Index repeated occurrences separately, skip Markdown code, and project contextual backlinks from the authorized source revision. The editor suggests authorized pages as the user types a wikilink and prefers the stored path for a filed page.

Use YAML lists for `tags`, `aliases`, `depends_on` and `related_to`. A relation value is an Obsidian wikilink, such as `"[[Delivery/Review policy]]"`. Preserve ordinary Markdown and unrelated frontmatter. Export uses the current in-collection target path and MAIster permalinks for authorized targets outside the selection. The signed manifest records the exact link rewrites. On import, identical exported markup restores the base revision’s link text and binding even if a different page has taken the exported path. Edited link destinations resolve from the new markup. `maister_id` and `maister_revision` identify a page and its exported base. A new note without those keys resolves by normalized path in the selected project. Preview lists unknown/out-of-selection targets, collisions, unsupported entries and changed heads before any write. A changed archive, actor, authorization or head requires another review. Apply rechecks the whole selection under ordered locks and returns exact receipts.

### Authority and retrieval

| Consumer | Project pages and native sources | Personal pages |
| --- | --- | --- |
| Project member or task Run | Current grants and each source restriction | Concealed |
| Space | Selected projects intersected with current grants | Concealed |
| Personal Librarian | Owner's enabled aggregate scope and current grants | The active turn's owner when memory use is enabled |
| Private Scratch | Current grants for its active project | The Run's owner when memory use is enabled and the Run is fenced to the owner |
| Project-visible Scratch | Current grants for its active project | Concealed |
| Private, projectless Studio Scratch | Unavailable without a project grant | Owner-only search and revision reads during the current turn, when personal memory use is enabled |

Authorization precedes candidate generation, ranking, counting and cursor issuance. Recheck before disclosing slow reads and on replay. A note describing a restricted source inherits its disclosure restrictions. An ambient suggestion or matching tag establishes no source access. Return the exact selected revision with the head hash used to rank it. Text search sees a saved head on commit. Background embedding uses current provider settings and refuses stale writes. Record the contributing `matchedBy` branches per authorized ranked hit. A lexical-only provider state remains visible as such.

### Evidence and review

Use the same ordered decision packet for manual and automatic extraction. Carry actual offered options, recorded answers, conditions, actors and rationale. Human feedback preserves its available file, review, artifact or diff anchor and revision. A rework episode groups duplicate records of its affected attempt, requester, reason, next attempt, change and observed check result. Mark missing rationale or outcome unknown. An unselected option does not establish a failure. Use current source closure before provider disclosure, submit, accept and replay.

A prospective activation generation governs each automatic destination separately. Deduplicate on the destination and canonical evidence episode/candidate identity before generating or rematching a page. Skipping, failure or delayed delivery does not authorize background publication. Manual extraction works independently of either switch. Personal Forget retains an owner-local suppression receipt without forgotten text so reprocessing the original episode cannot recreate a candidate.

## Expectations

- **KW-01.** An organized note and its source retain their stable IDs, revision bytes and provenance through path changes, upgrade and repository reindex.
- **KW-02.** A member can build a topic from existing material and another member can discover it through ordinary navigation.
- **KW-03.** One guarded navigation contract returns exact typed references and distinguishable relation, mention and shared-tag contexts under current Project, Space or Librarian grants.
- **KW-04.** An authorized proposal decision publishes the reviewed change at most once, conflicts if the target moved, and leaves the new revision available to a fresh Run.
- **KW-05.** Task Run extraction generates one review candidate per stable evidence episode across manual and automatic triggers and displays exact accessible decision witnesses.
- **KW-06.** Scratch retrieval, visibility changes and learning obey the Run's owner, project grants and original evidence audience.
- **KW-07.** The effective guide matches across editor, Runs and Librarian turns, while each generated draft uses its owner's separately resolved knowledge language.
- **KW-08.** Snapshot replay preserves Markdown and bound links and creates zero duplicate notes or revisions.
- **KW-09.** Authorized ranked results report current revision and branch contribution, with text visible on commit and semantic results available after matching embeddings.
- **KW-10.** My Memory remains owner-scoped across the editor, index, Personal Librarian and private Scratch, including exact revisions and Forget.
- **KW-11.** Owner-reviewed private Scratch candidates publish only to My Memory, coalesce across triggers and cannot be recreated by evidence replay after Forget.

| Requirement | Primary test to add or extend | Lane and fixture | Stand receipt |
| --- | --- | --- | --- |
| KW-01 | `migration-shared-knowledge-upgrade.integration.test.ts` and `knowledge.integration.test.ts` · preserve predecessor metadata and captured source bytes | Web PostgreSQL, populated predecessor and index re-run | Original lesson heads and moved note ID |
| KW-02 | `memory-knowledge-foundation.spec.ts` · organizes existing lessons and exchanges the topic through the Obsidian ZIP controls | Local Firefox, topic assembled from existing records | First opening, independent discovery and usability counts |
| KW-03 | `knowledge.integration.test.ts` · KW-03 navigation and IT-CBE-06 ordered Run receipts | Web PostgreSQL and built MCP transport | Run tool trace and Librarian or Space receipt |
| KW-04 | `knowledge.integration.test.ts` and `memory-knowledge-foundation.spec.ts` · a second Run opens the reviewed revision and a stale review preserves the intervening edit | Web PostgreSQL, concurrent reviewers | Run A → decision → N+1 → Run B |
| KW-05 | `scratch-lessons.integration.test.ts` · extracts an answered choice from a historical failed task Run and reuses its proposal | Web PostgreSQL, completion and rework history | Historical manual repeat and three exact evidence chains |
| KW-06 | `visibility-e2e-races.integration.test.ts` and `local-package-assistant.integration.test.ts` · fence disclosure and admit projectless owner recall | Web PostgreSQL, controlled changes during reads | Both Scratch audiences and denied promotion |
| KW-07 | `settings.integration.test.ts` · retains the authoring override through upgrade and restores the current built-in | Web PostgreSQL, production image and actual session payloads | Replacement and restore across the editor, same Librarian conversation and new Runs |
| KW-08 | `knowledge.integration.test.ts` · publishes an Obsidian edit under the same ID, preserves exact links and replays without a revision | Firefox consumes preview and apply. PostgreSQL covers retry races. | Stock Obsidian version, portable links and import receipts |
| KW-09 | `hybrid-wiring.integration.test.ts` · materializes the revision matched by authorized search branches | Web PostgreSQL, current and stale vectors | Russian query, exact English revision and vector contribution before and after an edit |
| KW-10 | `memory-boundaries.integration.test.ts` · scopes personal revisions and projections to their owner until Forget | Web PostgreSQL and actual private tool profile | Owner recall, other-user refusal and post-Forget reads |
| KW-11 | `scratch-lessons.integration.test.ts` · converges manual and automatic private candidates and suppresses replay after Forget | Web PostgreSQL, replay and suppression | Automatic and manual receipt identity, one published revision, zero revival |

## Edge cases

| Condition | Outcome |
| --- | --- |
| Malformed reference, path, filter or cursor encoding | `CONFIG`, 400 for Knowledge and Scratch session routes and 422 for the external, Librarian and settings routes. |
| Unknown or concealed exact source | 404 with no private target identity or content. |
| Path collision, stale head, changed request on replay or invalidated preview | 409 with an authorized, typed reason. The prior edit survives. |
| No sufficient evidence | A successful preview with `outcome: insufficient_evidence` and no candidates. |
| Retryable provider outage | 503 before new candidate publication. Search reports lexical contribution while embeddings are unavailable. |
| Scratch contains protected personal context | Visibility promotion returns 409. The owner may launch a separate project-visible Scratch with a fresh session and workspace. |
| Archive exceeds configured compressed, inflated, per-file or entry limits | 413 before apply. Unsupported content is shown in preview. |

## Migration boundaries

Brain migration `0018_shared_knowledge_workspace` owns live shared paths, retained Markdown settings, link occurrences and snapshot receipts. Main migration `0489_shared_knowledge_workspace` extends personal page revisions and authoring history. Migration `0490_authoring_before_runner_setup` permits the installation settings singleton to exist before the first Ready runner. Migration `0491_scratch_knowledge_credentials` admits only assignment-bound Scratch read credentials and holds owner-only retrieval receipts. Migrations `0492_lesson_intake` and `0493_scratch_lesson_evidence` retain prospective enablement and record evidence audience at emission. Unknown historical Scratch audience stays unknown. Migration `0494_knowledge_navigation_receipts` stores ordered authorized navigation and exact references without copying page bodies. Migration `0495_scratch_knowledge_origin_guard` verifies the Run owner of project Scratch credentials. Migration `0496_studio_scratch_personal_memory` adds the separate assignment-bound owner credential for private Studio Scratch to the same token table.

The portable ZIP exposes authorized source permalinks in the reserved `maister_sources` property. The import uses the original MAIster source identities already attached to the page. Importing an arbitrary URL does not create an evidence witness.

## Linked artifacts

- [Session API](../api/web.openapi.yaml), [scoped operations](../api/external/operations.openapi.yaml), [harvest decision](../decisions/adr-242.md), [Scratch visibility](scratch-runs.md), [accepted Run results](run-results.md) and [Librarian memory](librarian-memory.md).
- [Implementation plan, primary test lanes and stand acceptance](../../.ai-factory/plans/feature-shared-knowledge-workspace.md).
