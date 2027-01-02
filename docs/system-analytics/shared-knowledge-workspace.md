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

[Private agent conversations](project-agent-conversations.md) are excluded
from task evidence extraction (KW-05). Keep recorded feedback distinct from
a subsequent explanation. KW-06 remains scoped to its original Scratch
owner. Publication requires a separately reviewed, authorized proposal.

1. A member opens **Unorganized**, selects the existing lessons, previews source evidence and creates a topic with the evidence picker.
2. A human or agent opens a current or historical revision, follows a connection and discovers another item with a tag. An authorized editor can attach evidence to an existing page in the same save as a content or metadata edit. Each disclosure checks the consuming principal and the underlying source.
3. Run A proposes a diff against the page it read. A reviewer opens each evidence item and publishes a revision. A fresh Run B finds that revision independently and applies it to its task.
4. A member exports the selected collection as a ZIP, edits the Markdown in Obsidian, previews reimport and applies the reviewed changes. A replay yields zero extra revisions.
5. An owner extracts a genuine preference from a private Scratch, edits and accepts it in review, and confirms reuse in a fresh private Scratch before exercising Forget.

### Page organization and snapshot exchange

Paths are relative to the owner, with slash separators and NFC Unicode. Comparison uses a lowercased NFC key. Empty, dot and parent components, absolute paths and backslashes are invalid. A page can have no organized path. Resolve owner-relative paths before short titles or aliases, and return an ambiguity when a short reference has several matches. Preserve an existing occurrence binding across rename, move, and path reuse. Index repeated occurrences separately, skip Markdown code, and project contextual backlinks from the authorized source revision. The editor suggests authorized pages as the user types a wikilink and prefers the stored path for a filed page.

Use YAML lists for `tags`, `aliases`, `depends_on` and `related_to`. A relation value is an Obsidian wikilink, such as `"[[Delivery/Review policy]]"`. Preserve ordinary Markdown and unrelated frontmatter. Export uses the current in-collection target path and MAIster permalinks for authorized targets outside the selection. The signed manifest records the exact link rewrites. On import, identical exported markup restores a readable base target even if a different page has taken the exported path. Edited destinations resolve using the imported collection and current authorized project notes. `maister_id` and `maister_revision` identify a page and its exported base. A new note without those keys resolves by normalized path in the selected project. The preview identifies ambiguous and unresolved links and offers to skip the page or preview a corrected archive. A readable target outside the collection is shown as a warning and can be linked. Apply rechecks the previewed link decisions, authorization and heads under ordered locks and returns exact receipts.

The page editor accepts the guide's YAML lists in pasted Markdown. An explicit tag or alias list supplied by the editor takes precedence for that field. Omitting a property while editing a relation retains its saved values. An explicit empty list clears it. An unchanged save keeps the current revision and the base of any pending proposal.

Brackets are valid in a MAIster path. The exporter assigns a wikilink-safe filename to such a page and resolves collisions within the collection. The signed manifest associates that filename with the original page and path. Editing the exported file in place retains its MAIster path. Moving the file in the vault previews a move. Embed examples inside inline or fenced code remain ordinary Markdown during import.

### Authority and retrieval

| Consumer | Project pages and native sources | Personal pages |
| --- | --- | --- |
| Project member or task Run | Current grants and each source restriction | Concealed |
| Space | Selected projects intersected with current grants | Concealed |
| Personal Librarian | Owner's enabled aggregate scope and current grants | The active turn's owner when memory use is enabled |
| Private Scratch | Current grants for its active project | The Run's owner when memory use is enabled and the Run is fenced to the owner |
| Project-visible Scratch | Current grants for its active project | Concealed |
| Private, projectless Studio Scratch | Unavailable without a project grant | Owner-only search and revision reads during the current turn, when personal memory use is enabled |

To follow a witness from a Space, supply its ID and the referring page ID and revision returned by navigation. The selected projects must cover its project sources. Company evidence requires the enabled Company scope and current grants. When a folder listing returns only directory names, each displayed name still has a source. The Run or Space retains an authorized page revision that supplied that spelling and rechecks its access on replay.

Authorization precedes candidate generation, ranking, counting and cursor issuance. Recheck before disclosing slow reads and on replay. A topic inherits the selected source revisions' restrictions at creation. A Space evidence read checks current source restrictions against the selected projects and records the referring note's exact revision with the disclosure. Scratch witnesses also check the original evidence audience and current Run visibility wherever a witness can be opened or inherited. Passive Scratch evidence reads leave sharing eligibility unchanged. Explicit private extraction protects the Scratch Run before sending evidence to the provider or returning a cached suggestion for review. Personal recall also protects against subsequent sharing and Git publication. An ambient suggestion or matching tag establishes no source access. Return the exact selected revision with the head hash used to rank it. Text search sees a saved head on commit. Background embedding uses current provider settings and refuses stale writes. Record the contributing `matchedBy` branches per authorized ranked hit. A lexical-only provider state remains visible as such.

Project Knowledge search returns the winning vector segment as `semanticPassage` when its digest matches the authorized revision. The UI identifies it separately from lexical highlights. A vector hit backed by an unavailable or unverifiable segment still reports its branch contribution.

### Evidence and review

An explicit [promotion from a project agent](project-brain.md#human-review-and-disposition)
can submit one approved vault revision for `knowledge_add` review. The
authorized reviewer sees standalone wording with a source witness. Native
review publishes at most once. Only retrieval of the accepted record ID
and revision through the current Knowledge reader demonstrates publication
to that reader. Preserve all inherited access restrictions. Redaction of
the source blocks reads of the derived record.

Use the same ordered decision packet for manual and automatic extraction. Carry actual offered options, recorded answers, conditions, actors and rationale. Human feedback preserves its available file, review, artifact or diff anchor and revision. A rework episode groups duplicate records of its affected attempt, requester, reason, next attempt, change and observed check result. Mark missing rationale or outcome unknown. An unselected option does not establish a failure. Use current source closure before provider disclosure, submit, accept and replay.

The bounded packet gives substantive decisions and verified corrections priority over routine messages. For both manual and automatic extraction, it groups retained human gate-chat comments with their gate visit and distinguishes the recorded turn state from unknown legacy state. Evidence links resolve the exact retained item and anchor independently of its place in that packet. Task and project-visible Scratch proposals and witnesses retain the resolved Run source restrictions, including legacy Agent Memory Vault dependencies, for subsequent inspection and publication checks. Private extraction checks the resolved restrictions before sending derived passages to the provider.

When a personal suggestion's target changes during review, the reviewer can load its current revision, compare the preserved draft with that revision, and submit the new exact base. Publication checks the reviewer-confirmed base again. A repeated acceptance uses the original receipt.

A prospective activation generation governs each automatic destination separately. Deduplicate on the destination and canonical evidence episode/candidate identity before generating or rematching a page. Manual extraction works independently of either switch. The signed project preview binds candidate versions and their reviewed target. A newer target head requires a fresh preview and human review. Permanently unusable provider output settles as insufficient evidence. Private automatic intake waits for configured distillation. A failed Run claim receives a retry time so the sweep can continue with other eligible Runs. Automatic suggestions and passive review keep the Run's sharing state. A ready explicit extraction or acceptance records the private protection before returning selected evidence or publishing to My Memory. Personal submission binds its idempotency key to the owner, Run, delivery and candidate edits. Forget suppresses episodes that published the forgotten page, clears their retained candidate bodies, and expires cards that only targeted it. The latter episodes can be reviewed again with an accessible target.

### Migration boundaries

Brain migration `0018_shared_knowledge_workspace` owns live shared paths, retained Markdown settings, link occurrences and snapshot receipts. Main migration `0490_shared_knowledge_workspace` extends personal page revisions and authoring history. Migration `0491_authoring_before_runner_setup` permits the installation settings singleton to exist before the first Ready runner. Migration `0492_scratch_knowledge_credentials` admits only assignment-bound Scratch read credentials and holds owner-only retrieval receipts. Migrations `0493_lesson_intake` and `0494_scratch_lesson_evidence` retain prospective enablement and record evidence audience at emission. Unknown historical Scratch audience stays unknown. Migration `0495_knowledge_navigation_receipts` stores ordered authorized navigation and exact references without copying page bodies. Migration `0496_scratch_knowledge_origin_guard` verifies the Run owner of project Scratch credentials. Migration `0497_studio_scratch_personal_memory` adds the separate assignment-bound owner credential for private Studio Scratch to the same token table. The forward `knowledge_persistence_guards` migrations (`0019` Brain, `0498` main) constrain active paths and Scratch review targets, add extraction lookup indexes, and persist private submission receipts and sweep retries. Main migration `0499_retained_personal_read_sources` preserves the read identities needed to withhold derived text after source deletion and records which Scratch Runs track lesson sources from launch. When retained receipts or successful tool audits identify a historical folder read with incomplete sources, dependent outputs become unavailable. A proven personal read with a missing source receipt also makes the affected Scratch capture unknown. Earlier private lessons retain their known inputs. A verified original owner message can remain available independently.

An indexed section selection carries a digest of the inspected bytes, path, line range and indexed source version. The writer compares it under the source locks before creating or appending an attachment. A change requires reviewing the new section. Repository attachments carry their exact witnesses forward through direct edits, accepted corrections and imports. Reviewing a claim is a separate decision from retaining its source attachment. For lessons derived from Scratch, the revision history retains the original source-access dependency through subsequent edits and imports, even when the evidence cited for the current claim changes.

Only active project or company pages reserve a normalized path. Expiry releases the reservation when the decay worker records the status. Historical paths and exact revisions stay readable under their source grants. A main-only installation can search My Memory lexically while the separate Brain vector migration is pending.

The portable ZIP exposes authorized source permalinks in the reserved `maister_sources` property. The import uses the original MAIster source identities already attached to the page. Importing an arbitrary URL does not create an evidence witness.

The [retrospective reader](project-agent-retrospectives.md) treats reviews as evidence with current source permissions. Private turns are ineligible for automatic extraction. Only a [reviewed export](project-agent-improvement.md) may cross audiences.

## Expectations

- **KW-01:** An organized note and its source retain their stable IDs, revision bytes and provenance through path changes, upgrade and repository reindex.
- **KW-02:** A member can build a topic from existing material and another member can discover it through ordinary navigation.
- **KW-03:** One guarded navigation contract returns exact typed references and distinguishable relation, mention and shared-tag contexts under current Project, Space or Librarian grants.
- **KW-04:** An authorized proposal decision publishes the reviewed change at most once, conflicts if the target moved, and leaves the new revision available to a fresh Run.
- **KW-05:** Task Run extraction generates one review candidate per stable evidence episode across manual and automatic triggers and displays exact accessible decision witnesses.
- **KW-06:** Scratch retrieval, visibility changes and learning obey the Run's owner, project grants and original evidence audience.
- **KW-07:** The effective guide matches across editor, Runs and Librarian turns, while each generated draft uses its owner's separately resolved knowledge language.
- **KW-08:** Snapshot replay preserves Markdown and bound links and creates zero duplicate notes or revisions.
- **KW-09:** Authorized ranked results report current revision and branch contribution, with text visible on commit and semantic results available after matching embeddings.
- **KW-10:** My Memory remains owner-scoped across the editor, index, Personal Librarian and private Scratch, including exact revisions and Forget.
- **KW-11:** Owner-reviewed private Scratch candidates publish only to My Memory, coalesce across triggers and cannot be recreated by evidence replay after Forget.

The [stand checklist](../../.ai-factory/plans/feature-shared-knowledge-workspace.md#stand-acceptance-and-usability) records the independent deployed journey. The local checks below identify the implementation tasks and primary tests.

| Requirement | Contract boundary | Enforcing tasks | Primary test | Status |
| --- | --- | --- | --- | --- |
| KW-01 | Organized revisions preserve identity and predecessor metadata | T2 T2c | IT-KW-01, `migration-shared-knowledge-upgrade.integration.test.ts` | Implemented |
| KW-02 | Topics are discoverable from existing project records | T2 T4 | E2E-KW-02, `memory-knowledge-foundation.spec.ts` | Implemented |
| KW-03 | Scoped connections retain an exact, movable target | T3 T5 | IT-KW-03, `knowledge.integration.test.ts` | Implemented |
| KW-04 | Human decision publishes an exact revision a second Run can open | T6 | IT-KW-04, `knowledge.integration.test.ts` | Implemented |
| KW-05 | Manual and automatic project learning preserve evidence and share a receipt | T7 | IT-KW-05, `scratch-lessons.integration.test.ts` | Implemented |
| KW-06 | Personal recall requires an authorized current Scratch turn | T5a T7a | IT-KW-06, `local-package-assistant.integration.test.ts` | Implemented |
| KW-07 | The same conversation uses the current authoring guide and supports restore | T2a | IT-KW-07, `turn.integration.test.ts` | Implemented |
| KW-08 | Snapshot replay preserves Markdown links and avoids duplicate revisions | T8 | IT-KW-08, `knowledge.integration.test.ts` | Implemented |
| KW-09 | Hybrid results report ranking, version and authorized retrieval contribution | T3 T5 | IT-KW-09, `hybrid-wiring.integration.test.ts` | Implemented |
| KW-10 | Owner-only lookup fences disappeared sources and Forget in flight | T2b T4 | IT-KW-10, `memory.integration.test.ts` | Implemented |
| KW-11 | Private Scratch review converges and stays suppressed after Forget | T7a | IT-KW-11, `scratch-lessons.integration.test.ts` | Implemented |

## Edge cases

| Condition | Outcome |
| --- | --- |
| Malformed reference, path, filter or cursor encoding | `CONFIG`, 400 for Knowledge and Scratch session routes and 422 for the external, Librarian and settings routes. |
| Unknown or concealed exact source | 404 with no private target identity or content. |
| Path collision, stale head, changed request on replay or invalidated preview | 409 with an authorized, typed reason. The prior edit survives. |
| Indexed section changed after preview | 409 `knowledge_source_changed`. Inspect the new preview before attaching it. |
| No sufficient evidence | A successful preview with `outcome: insufficient_evidence` and no candidates. |
| Retryable provider outage | 503 before new candidate publication. Search reports lexical contribution while embeddings are unavailable. |
| Scratch contains protected personal context | Visibility promotion returns 409. The owner may launch a separate project-visible Scratch with a fresh session and workspace. |
| Archive exceeds configured compressed, inflated, per-file or entry limits | 413 before apply. Unsupported content is shown in preview. |

## Linked artifacts

- [Session API](../api/web.openapi.yaml), [scoped operations](../api/external/operations.openapi.yaml), [Knowledge errors](../error-taxonomy.md#shared-knowledge-workspace-implemented), [harvest decision](../decisions/adr-242.md), [Scratch visibility](scratch-runs.md), [accepted Run results](run-results.md) and [Librarian memory](librarian-memory.md).
- [Implementation plan, primary test lanes and stand acceptance](../../.ai-factory/plans/feature-shared-knowledge-workspace.md).
