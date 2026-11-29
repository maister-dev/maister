---
title: "AI assistant in Flow Studio"
description: "Open the assistant beside a local Flow, ask questions about the package, and apply guarded edits without giving the session write access."
---

The Flow Studio assistant operates inside an editable local package. Ask it to
explain the selected Flow, inspect related package files, or propose changes
through a validated action.

## Open the assistant

![AI assistant beside the Flow editor](/assets/screens/en/flow-assistant.png)

1. Open **Flow Studio → Local packages**. Create a package or click **Fork to
   edit** on an installed package.
2. Open a Flow file at `flows/<flow-id>/flow.yaml`. The package home page and
   read-only installed packages hide the assistant control.
3. Wait until your editor holds the package edit lock.
4. Click **AI** with the sparkles icon in the editor toolbar. The right-hand
   properties panel switches to the assistant drawer. Click the same control or
   the close icon to return to node properties.
5. Select a Ready ACP runner, enter one focused request, and start the turn.

Collapsing the drawer keeps the conversation mounted. You can inspect node
properties and switch back without dropping an active turn.

## Context and write protection

For each turn, MAIster builds context on the server from the current package
inventory, file hashes, selected Flow graph, and active editor focus. The editor
flushes unsaved changes into the draft before the turn begins. The ACP session
reads package files through a restricted workspace.

To propose an edit, the assistant returns a structured action with file paths,
base hashes, and replacement content. MAIster checks the edit lock, paths,
hashes, YAML, frontmatter, schemas, and compiled graph before writing all files
as one atomic operation.

During an assistant turn, your editor switches to read-only mode so two writers
cannot modify the same draft at once. If a base hash is stale, MAIster rejects
the action and preserves the newer human edit.

## Example requests

- "Add a review node after `verify` and route rework to `implement`."
- "Create a structured result schema for the planning node and expose it to the
  next node."
- "Explain why this Flow fails validation without changing files."
- "Move the low-cost runner to implementation and keep the stronger model for
  planning and judgment."

Ask for one reviewable operation per turn. Inspect the resulting canvas and
diff, then click **Commit state**. The assistant never commits changes or cuts a
version on your behalf.

## If the assistant is unavailable

| Symptom | Check |
| --- | --- |
| AI control is absent | Open a Flow file (`flows/<flow-id>/flow.yaml`) inside a local package. |
| Runner selector is empty | Configure and validate an ACP runner in Settings. |
| Launch button is disabled | Enter a prompt and confirm your editor owns the package lock. |
| Action rejected as stale | Reload the package state and ask again against the new hashes. |
| Validation refused the action | Fix the named file, schema, reference, or graph error; MAIster applies no partial edit. |

## Related pages

- [Flow Studio and package forks](/studio/flow-studio-and-packages)
- [Flow node types](/studio/node-types)
- [Structured results and Run context](/studio/structured-results-and-context)
