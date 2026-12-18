---
title: "Multi-project Spaces and coordinated release"
description: "Group repositories into a Space, plan cross-repo initiatives with the Space Librarian, accept product outcomes, and qualify coordinated releases."
---

A **Space** groups two or more MAIster projects so product owners, managers, and engineers can plan, discuss, and ship work that spans multiple repositories without merging those repositories into one project. Every repository keeps its own project board, tasks, Runs, and permissions.

## Prerequisites

- An active MAIster account with access to the projects you want to coordinate.
- To create a Space or change its membership and enrolled projects, you need the Space **Owner** role (or create a new Space, which makes you its initial owner).
- To use the **Space Librarian**, an administrator must have an eligible read-only ACP runner enabled in [Runners and models](/administration/runners-and-models).

## Roles and access boundaries

Space roles are independent of Project roles and Global roles:

| Space role | What you can do |
| --- | --- |
| **Owner** | Manage Space name, enrolled projects, member roles, discussions, and initiatives |
| **Contributor** | Start and join Space discussions, confirm proposals into tasks (for projects where you hold task-write rights), and review outcomes |
| **Reader** | Read Space discussions and initiatives for the projects you are allowed to view |

Global administrators do not gain automatic access to private Spaces. Every message, citation, and file excerpt returned by the Space Librarian is checked against the current viewer's project access. A Space always keeps at least one active owner.

## Create and manage a Space

1. Switch to **Product** view in the top bar (or open **Conversations** in the left rail).
2. Choose **Create space**, enter a name, and add the repositories you want to coordinate.
3. Open **Manage space** inside the Space to add or remove projects and assign **Owner**, **Contributor**, or **Reader** roles.

A project can belong to more than one Space. When you open a project from a Space, the header shows a **Go to space** link that returns you directly to the Space you came from.

## Run a shared discussion with the Space Librarian

Product discussions have three scopes:

- **Unbound** — private to your account while you explore an idea.
- **Project** — shared with members of one project.
- **Space** — shared with members of a Space across its enrolled projects.

To attach an existing private **Unbound** discussion to a Space or project, choose **Bind discussion**, click **Preview binding** to review who will gain access, and then **Confirm bind**. Messages derived from private context stay hidden from readers who lack access to their original sources.

Inside a Space discussion, the **Space Librarian** runs isolated read-only turns across the authorized projects you select. It reads default-branch repository files and knowledge records, cites exact sources, and drafts structured cross-repo proposals inline.

> **Space Librarian vs. Personal Librarian** — The Space Librarian operates inside a shared Space discussion and reads only the projects selected for that thread. Your [Personal Librarian](/guides/personal-librarian) stays private to your account in the top-right panel (`Alt+L`) and never leaks personal memory into shared threads.

## Confirm an initiative into project tasks

When the Space Librarian drafts a cross-repo proposal:

1. Review the proposed acceptance criteria, destination projects, task titles, descriptions, and cross-project dependency edges.
2. Reply in the discussion if you want the Librarian to revise scope, split tasks, or adjust dependencies.
3. Choose **Confirm and create tasks**.

MAIster creates all linked project tasks and their cross-project gating relations in one atomic transaction (refusing any dependency cycle). Every created task stays on its native project board and links back to the initiative and originating discussion.

## Review outcomes in Product view

Open the initiative from the Space overview (**By initiative**) to track progress across all linked repositories without switching boards:

- Inspect each agreed criterion alongside pinned artifact revisions or reports attached by runs.
- Choose **View exact sample** to inspect the exact artifact revision captured for a criterion.
- Choose **Accept outcome** when the work satisfies every criterion.
- Choose **Return for changes** to send structured feedback back into the originating discussion.

Deliverable-only initiatives finish when accepted in Product view. Initiatives that coordinate a platform and package change together move through **Coordinated delivery** in Engineering view.

## Run a coordinated release in Engineering view

Engineers open Spaces from the Engineering Desk, Portfolio cards, project header Space chips, or the **Engineering details** link on a Product initiative.

On the Engineering Space initiative screen (`/spaces/<spaceId>/initiatives/<initiativeId>`):

1. **Qualify the 2x2 compatibility matrix** — Run isolated behavioral checks across all four version pairs:
   - Current platform, current package
   - Candidate platform, current package
   - Current platform, candidate package
   - Candidate platform, candidate package
   If the target pair fails or no safe intermediate upgrade order exists, MAIster marks the cell **Incompatible** and holds release.
2. **Inspect Delivery targets and Delivery steps** — MAIster serializes rollout steps under an exclusive lease per installation scope so overlapping releases cannot race on the same target.
3. **Apply steps in order** — Choose **Apply next step**:
   - **Adopt package** updates native MAIster project package attachments directly.
   - **Observe platform deployment** waits for your external deployment system and confirms the installed state through its enrolled observer.
   - **Verify combined result** confirms the post-rollout check.
4. **Verify or recover** — Use **Check installed state** to compare an enrolled target against the pinned revision, **Hold release** to pause rollout, **Prepare another check** to re-run compatibility, or **Confirm recovery** after restoring the prior installation.

## Failure signals

- **Confirm and create tasks refused** — Check that you have task-creation permission in every destination project and that the proposed dependency edges do not form a cycle.
- **Hidden citations or redacted excerpts** — Your account lacks read access to one of the source projects referenced in that turn.
- **Release held or cell marked Incompatible** — One of the intermediate or target combinations failed qualification. Fix the offending repository change and choose **Prepare another check**.
- **Target waiting on external observer** — Platform deployment and rollback happen in your external deployment pipeline; ensure the enrolled observer reports the installed revision.

## Coordinate work with a personal client

Use a global personal token for a current Space member. Grant `spaces:read`
and inspect `space_get`. Before changing a Space, call `space_impact` and show
the audience and change. Send the digest, quoted revision in `ifMatch`,
`expectedScopeGeneration` and a unique `operationKey`. On conflict, read and
review again. Choose the grant for the requested action.

| Action | Additional grant |
| --- | --- |
| Rename, retire or restore | `spaces:manage` |
| Invite, remove or change a role | `spaces:members` |
| Enroll or withdraw a project | `spaces:projects` and project membership management |
| Edit references or task dependencies | `spaces:relations` |
| Read and send discussion messages | `spaces:discuss` |

1. Discover the proposal in `space_discussion_get` with both `spaces:discuss` and `initiatives:read`.
   Use `initiatives:propose` to compare and edit the current draft. Check
   the returned head after each edit.
2. Grant `initiatives:confirm` to the person publishing the agreement.
   Use `initiative_confirm_preview` and show the exact task statements and
   destination projects. After approval pass `previewId` and the unchanged
   selection to `initiative_confirm`. Replay the same key and body to recover
   task keys and dependencies. Amendments require their own preview.
3. Check `initiative_review_inputs`. Attach eligible materials with
   `initiatives:evidence`. The named reviewer needs `initiatives:review`
   and the current `reviewBasisId`. Explain a return in a comment.

Approval does not deploy software. A designated observer uses
`spaces:release:observe` and `space_release_observe` after independent target
readback. Check the latest holds before continuing.

## Related guides

- [Work in the Product view](/guides/product-workspace)
- [Work with your personal librarian](/guides/personal-librarian)
- [Review and promote changes](/guides/review-and-promote)
