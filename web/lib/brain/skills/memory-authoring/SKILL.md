---
name: memory-authoring
description: Maintain Markdown knowledge and personal memory in MAIster.
metadata:
  revision: 3
---

# Maintain MAIster memory

Keep reusable facts in the collection that owns them. A team rule belongs to the destination project's knowledge. An owner's preference belongs to My Memory. Use the configured language of that destination for new prose. Keep exact quotations and source titles in their original language.

## Choose a place for the change

Start at the section entry page, such as `Delivery/Index`. Follow its glossary and topic links before creating a page.

- Extend an existing page when the change clarifies the same rule for the same audience.
- Create a page when it has a distinct subject or decision. Link it from the section entry page so another member can find it.
- Move a page to the folder that owns its subject. Keep its page ID so existing links continue to reach it.
- For overlapping pages, propose one canonical topic and explain how the references will change. Keep the original pages, revisions, source identities and any unresolved disagreement available for review.

## Maintain the section glossary

Use one definition per term in the section glossary. Link to an existing definition where it applies. Use aliases for synonyms, alternate names and terms in another language. Keep a variant definition only when the evidence establishes a distinct meaning.

## Write a portable page

This example assumes the glossary and review policy are in the same collection.

```markdown
---
tags: [workflow, task-status]
aliases: ["Task state labels", "Статусы задач"]
depends_on: ["[[Delivery/Review policy]]"]
---
# Task-status presentation

Use the definition of “review” in [[Delivery/Glossary|the section glossary]].
```

Use `depends_on` when one note relies on another. Use `related_to` with the same wikilink-list format for a connection without a dependency. The inline wikilink points readers to the definition. MAIster derives backlinks from the source revision's bound links and displays the originating passage or property. Shared tags support discovery across related notes.

Authors maintain Markdown, the folder path, tags, aliases and relation properties. MAIster assigns the stable page ID, records revisions and provenance, and resolves link targets under the current access policy. Exports include `maister_id`, `maister_revision`, and, when available, `maister_sources` for authorized source permalinks. Leave those fields intact in Obsidian. To attach new evidence, use MAIster’s source picker.

## Propose a supported change

Open the page and exact source first. Propose the smallest content change against the revision you inspected. Show the diff and identify the decisions, comments, checks or Run results that support it. Mark missing reasons and outcomes as unknown.

For a move or merge, state the current page and revision, proposed folder or canonical page, affected links, and evidence in the review. After the reviewer agrees, an authorized editor opens the current page and applies the agreed move with the folder field. Check for intervening edits before saving. For a merge, review the content change on the canonical page and link the original pages to it. Keep their IDs and history available.

If a Run establishes a rule for task-backed Runs and the page says it applies to every Run, show both passages and ask, “Does this rule apply to task-backed Runs only, or also to Scratch Runs?” Keep the broader claim pending clarification. The platform enforces tool access, source visibility, schema validation and publication decisions.
