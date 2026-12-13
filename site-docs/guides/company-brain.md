---
title: "Review company and project knowledge"
description: "Find structured assertions, inspect original evidence, review proposals, and confirm facts under verified permissions."
---

Company Brain stores identifiable company and project knowledge. Open **Memory & Knowledge** to search assertions and inspect their sources. Company ownership works without a repository, and MAIster manages access apart from ownership. Private agent memory and your personal librarian's memory stay separate.

## Prerequisites

You need an active account and current read access to the knowledge records and their sources. Proposing, reviewing, and confirming each require their own permissions. Project knowledge also enforces project access and Project Brain enablement.

For company knowledge, an installation administrator opens **Settings → Company access**, chooses **Grant access**, selects an existing user or specialist, and checks the exact actions to allow. Administrator status grants no company content access by default: an administrator who wants to read or review must grant those actions to their own account. Company access requires no dummy project.

## Give a specialist access across projects

A global administrator authorized to manage a company specialist can include `installationGrant` when creating or updating a company binding with `POST /api/specialists/{specialistId}/bindings` or `PATCH /api/specialists/{specialistId}/bindings/{bindingId}`. For a specialist running without a repository, pass this object to allow task reads across non-archived projects:

```json
{
  "installationGrant": {
    "schemaVersion": 1,
    "reach": "active_projects",
    "scopes": ["tasks:read"],
    "memoryEnabled": false
  }
}
```

A manual Run reads only what both the grant and the launching user permit. A reviewed cron schedule or event runs as the bound agent. After changing the binding revision, review the trigger again. When enabled, the installation agent's vault accepts proposed edits for review.

## Find and inspect an assertion

![Company Brain with search filters and knowledge records](/assets/screens/en/knowledge.png)

Open **Memory & Knowledge** and run a text search. Filter by owner, knowledge kind, confirmation state, freshness, or unresolved conflicts. MAIster keeps active filters in the URL across page reloads and browser navigation. Choose **Next page** to load more accessible results.

Open a record to inspect its stable identity and revision, ownership and visibility, submitting user or agent, originating execution when available, and timestamps. Unknown historical authorship or source applicability stays marked unknown.

Each record separates four facts:

| Field | Meaning |
| --- | --- |
| Assertion basis | Observed, inferred, or unknown |
| Factual confirmation | Unconfirmed, confirmed for this revision, or revoked |
| Freshness | Current, stale, or unknown from available source metadata |
| Conflicting claims | Accessible opposing records with their original revisions |

A search match or confidence score does not confirm an assertion. Choose **Inspect evidence** to check the captured source version, content witness, availability, and original source group. Repeated references to one source do not count as independent observations. A missing or inaccessible reference never permits an invented citation.

## Build a topic from existing knowledge

Choose your project in **Memory & Knowledge** and open **Unorganized**. Select existing lessons, indexed file sections, or accessible Runs. Open the source before linking it, then choose **Create topic from selection**. Moving the topic preserves the linked sources and their revisions.

On an existing project note, choose **Edit → Attach sources**. Review each selection before saving. If an indexed section changes, open the new preview and select it again.

Use the folder tree, tag filters and backlinks to find related pages. While editing Markdown, type `[[` and part of the page title to pick a link. Use the relation editor when the connection has a specific meaning, such as a dependency. The **Authoring guide** explains how to organize a section and its glossary.

To use a collection in Obsidian, select the notes or folders and review the ZIP export. Open the extracted folder in Obsidian. After editing, upload a ZIP of the collection and review the import, including conflicts and unresolved links, before applying it.

On a finished task Run, choose **Extract lessons** to preview proposed changes and their evidence. Reviewers decide what to publish. The project option **Automatically suggest lessons from completed task runs** applies to future completions. Manual extraction remains available either way.

## Propose an addition or correction

If you have direct editing rights for the owner and record kind, use **Add note** or open the record and choose **Edit**. The dialog stays open while saving. If the request fails, your draft stays available for retry.

Choose **Propose knowledge**, pick the owner, and enter a title, kind, assertion, and basis. Use **Search recent evidence** to find the newest matching witnesses you can read. You can also capture an exact source title and text. That capture saves the submitted bytes and attribution; it does not prove that the assertion is true. If evidence is absent, describe what is missing and note relevant limitations.

For an existing record, choose **Propose correction**. The proposal targets the exact base revision and keeps its original witness references. Check retained limitations and missing-evidence notes before submitting. If another accepted correction advances the record, your base turns stale: inspect the current record and submit a fresh proposal so you preserve a teammate's work.

## Publish a proposal and confirm its evidence

Open **Inbox → Knowledge & memory**, or follow the review link from Knowledge, Project Brain, or an agent's Memory tab to view proposals for that source. These optional reviews keep their own counter, and leaving one open lets the Run keep going.

Open a proposal to inspect its changes and evidence, then enter a reason. **Accept without confirming** publishes an unconfirmed revision. If you hold both review and confirmation rights and the proposal has an available supporting witness, choose **Accept & Confirm** to publish and confirm that revision in one operation. If the source becomes unavailable before the decision is saved, neither step takes effect. Refresh the proposal and inspect the evidence again.

**Published record** opens the exact accepted revision. **Open current record** resolves the latest head. With confirmation authority, select available supporting witnesses and enter a confirmation reason before choosing **Confirm assertion**. Stale, missing, or unknown source support cannot back a new confirmation. Choosing **Accept without confirming** for a correction leaves the new revision unconfirmed. Confirmation of the prior revision stays in its history.

Revoking confirmation requires its own decision, a written reason, and a confirmation dialog. Past confirmation history stays tied to its original revision.

## Review proposals across projects

Open **Memory & Knowledge → Reviews** and choose an owner and proposal type. **Needs my decision** shows items you can act on. **History** shows finished decisions you still have permission to inspect. A proposal link opens the exact item even when it sits outside the current page.

Inspect the proposed assertion, its base version, and its evidence before deciding. If MAIster reports a conflict, reload the reviewed version; your reason stays in the form. Once the decision succeeds, open the published record or other outcome from its receipt. Use the record's **Revision history** to return to any accessible earlier assertion.

A Project Brain proposal can create a task or an unpublished catalog draft. Accepting a project change proposed from an agent vault records the decision on that proposal. **Accept & Confirm** applies to structured knowledge proposals.

## Use evidence in a governed research Flow

For the `rah` package, use engine 3.11.1 or newer and an immutable package revision. Install the package, review trust, attach it to the target project, and enable the Flows and agent roles. Installing the package grants no knowledge access. Bind the `research` session and subordinate roles to a Ready runner; strict tool enforcement requires a current capability smoke check.

Enable Brain reading on all three role attachments and grant each receiving role the needed company or project read access. Keep personal role memory separate. Include the owner, exact record references, objective, and limitations in the request. The CB0 research Flows launch through a project even when the records belong to the company and require no repository.

Pick the Flow that matches your structure:

- `rah-control` for a single-role check
- `rah-root-d1` for direct researchers
- `rah-root-d2` for research through intermediate coordinators

In the result, verify original evidence links and accepted child result revisions. Pending child Runs park the coordinator; continuing the same Run preserves their identity. A missing or revoked reference must appear as a limitation or refusal, never replaced with a guessed citation or settled by retrieval score.

To let the coordinator submit a knowledge proposal, grant the root coordinator `knowledge:propose`. Only root Flows expose proposal submission; intermediate research and control Flows stay read-only. Inspect the resulting proposal in **Inbox → Knowledge & memory**. A completed Run and accepted child work do not confirm assertions on their own; review and factual confirmation require current authority.

The [stand-maintenance guide](/guides/stand-maintenance) shows how to send a draft from an accepted assignment to Brain review along with its operation and health evidence.

## Handle unavailable references and retries

If a reference becomes unavailable, check current access with its owner. Company-owned knowledge can survive deletion of a source project, though evidence tied to that project may become unavailable. Brain references never block project deletion.

When an action returns an uncertain response, inspect the proposal or record before starting new work. Retrying unchanged input in the same form reuses its delivery identity. A changed revision or conflicting decision requires inspecting the current state first.

Administrators revoke company authority in **Company access** with an exact revision and reason. Revocation takes effect for new actions and reads. Replaying an original grant delivery cannot restore revoked authority; restoring access requires a new grant.
