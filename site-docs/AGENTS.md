# Public documentation rules

The Markdown pages and Mintlify navigation in this package are the published
EN/RU documentation. Check supported behavior against the product when editing
a page.

## Audience

Write for MAIster users, instance operators, integrators, and AI agents helping
those people. Do not publish internal milestones, implementation statuses, ADR
discussion, database internals, or repository-maintainer procedures unless they
are part of a supported public contract.

## Authoring

- Store every page as Markdown with quoted `title` and `description` frontmatter.
  The static export reads both fields to build the agent-readable indexes.
- Keep headings descriptive and unique.
- Put one task or concept on one page.
- State prerequisites, exact inputs, success criteria, and failure signals.
- Prefer stable product terms: project, Flow package, task, Run, workspace,
  evidence, human-in-the-loop request, review, and promotion.
- Update the English page and its `ru/` translation when a public contract
  changes. Register new or moved pages in both language trees in `docs.json`.
- Never put secrets in examples. Refer to environment variables by name.
- Link to the public documentation, not to internal `/docs` files.

## Verification

From the repository root, run `pnpm site-docs:validate` and
`pnpm --filter @maister/site-docs links`. The second command checks link
targets and anchors.
