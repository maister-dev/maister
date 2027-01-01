# Run git panel

- **Type:** block (a dialog opened from the run's lifecycle actions).
- **Routes:** shared by `/runs/{runId}` (flow and agent runs) and
  `/scratch-runs/{runId}`; deep-linked with `?git=<section>`.
- **Status:** Implemented (ADR-181).
- **Source:** `web/components/workbench/git-panel.tsx` (the read, the one
  mutation shape, the header) composing one component per section —
  `git-panel-{tree,publish,update,pr,commands,reattach}.tsx` over
  `git-panel-kit.tsx` — hosted by
  `web/components/workbench/lifecycle-actions.tsx` (`variant="detail"`).

## JTBD

When a run has stopped writing to its worktree — in review, crashed, failed,
done or abandoned — I want every git action for that worktree in one place,
so I can commit or discard what is there, publish it under a name a reviewer
recognises, bring in the base, the target or my own pushes, and open or
finalize a PR, without a shell on the server.

When the worktree is gone, I want to re-create it from wherever the branch
still lives, so the run's work is never a dead end.

## Roles & capabilities

| Role | Sees / does |
| --- | --- |
| Project viewer | Sees the lifecycle actions; opening the panel shows a localized members-only state (`git-state` answers 403). |
| Project member | Reads `git-state`; commits, discards, publishes, updates, opens and finalizes PRs, re-attaches, archives and drops, as the workbench git policy enables. |
| Open rework-claim owner (`HumanWorking`) | The full git set on the run detail except `archive`, `drop`, `stop` and `finalizePr`, which stay `human-owned`. Cards and the rail offer nothing while the claim is open. |
| Project admin / owner, global admin | Member capabilities. |

Every button is enabled from the `actions[]` the server returns; a disabled
button carries its localized reason as a tooltip. The server routes stay the
authority (`requireProjectAction("promoteRun")` for mutations,
`recoverRun` for `git-state` and reattach).

On a selected supervisor, the panel displays the retained checkout's status
and available actions. During Review, Update can start the conflict resolver
on that supervisor. A recorded PR can be finalized from eligible parked
states with confirmation.

## Navigation

- **Entry:** the run detail's lifecycle actions (the entry that used to open
  the Export dialog); the review panel's sync affordances (`review-sync-open`,
  the drift card's Sync branch) open the Update section; board card, portfolio
  and left-rail menus and the inspector Actions tab link to
  `/runs/{runId}?git=<section>` — never a blind mutation from a card.
- **Within:** `?git=open` keeps the panel open during Run refresh and reload.
  A named section in `git` also scrolls to that section.
- **Exit:** closing the panel keeps the run page; a published branch or an
  opened PR links out to the provider; Finalize returns the run page in `Done`.

```mermaid
flowchart LR
    Card["Board card / portfolio / rail menu"] -->|"?git=section"| Panel["Git panel"]
    Inspector["Inspector Actions tab"] -->|"?git=section"| Panel
    Detail["Run detail lifecycle actions"] --> Panel
    Review["Review panel sync affordance"] -->|"?git=update"| Panel
    Panel --> Provider["Provider PR page"]
    Panel --> RunPage["Run page (refreshed)"]
```

| `git=` value | Section | Actions it hosts |
| --- | --- | --- |
| `tree` | Tree (default when usable) | `snapshotCommit`, `discardChanges` |
| `publish` | Publish | Local export and handoff, or confirmation of a verified cross-Run update |
| `update` | Update | `update` |
| `pr` | PR | `openPr`, `finalizePr` |
| `reattach` | Reattach (default when the worktree is not usable) | `reattach` |

An unknown value opens the default section.

## Layout & regions

1. **Header** — the internal branch (the run's identity), the public-name chip
   (`<remote>/<branch>`; which rule chose the name — `upstream` / `request` /
   `template` — is the publish response's `nameSource`), the PR chip
   (`open` / `merged` / `closed`, or "open (not tracked)" for a scratch run,
   whose PRs `pr_state_scan` does not track), and a busy chip naming the
   operation that owns the worktree. Below it, a status note names the git
   facts `git-state` could not read (its `warnings`), so a blank count reads as
   "could not read", not "nothing there"; the actions stay enabled and each
   re-checks on the server.
2. **Tree** — dirty counts (tracked / untracked). **Commit** opens the existing
   snapshot-commit form. **Discard** opens the shared destructive confirmation,
   which says every change is saved to a rescue ref first; after success the
   section names that ref and shows the copyable restore command, which brings
   back the working tree. Staged work that differed from it is the ref's
   second parent (`<ref>^2`). Rescue refs already written are listed newest
   first.
3. **Publish** — a remote select (from `remotes`), and a name field pre-filled
   from the project template. The field is hidden when an upstream already
   fixes the name, and the chip says so. A `non_fast_forward` refusal opens the
   shared destructive confirmation, naming the remote ref, the short head a
   force replaces and an open PR on the branch; confirming retries with that
   head as the lease, and a remote that moved on asks again with its new head. A
   secondary **Handoff branch…** action opens the existing handoff form (remote
   + handoff branch name), unchanged.
   For a correction, publishing sends the displayed name even when untouched
   and the selected remote’s review token. A different repository, commit,
   naming template or intervening publication requires a fresh review.
   After an interrupted create-only correction, the form shows the pending
   destination. The confirmation dialog compares the previous ref and commit
   with the proposed ref and current commit. Confirmation sends the explicit
   name and `reviewedCreation` for the displayed attempt and current head.
   A refreshed commit or attempt invalidates the confirmation.
   If an interrupted push already landed and the private branch moved, the
   panel refreshes the published destination and keeps that remote selected.
   The new commit requires another explicit Publish action.
   *(ADR-257 — Implemented)* When a Run carries a verified cross-run
   continuation witness (`git-state.branchContinuation`), the Publish section
   renders the existing-branch continuation block displaying the approved
   preparation ref and SHA, destination remote/branch with expected prior head,
   protected integration target, original open PR link (when present), conflict
   or unverified-PR banners when the remote moved or PR verification failed, and
   a fresh manual confirmation dialog posting `confirmExistingBranchUpdate` to
   `POST /api/runs/{runId}/promote`. Independent `export-branch`, `sync` push,
   and duplicate `pr` paths fail closed until confirmed, while preserving the
   separate `export-branch` force-only `expectedHead` contract for ordinary runs.
   If the push succeeded but the provider could not confirm the original PR,
   **Retry verification** checks the recorded head and PR without pushing
   again. A changed local or remote head blocks that retry. If a push may
   have been interrupted, **Verify and retry update** checks the destination
   first. It can retry a guarded push only against the original remote head.
   A divergent head requires inspection.
   For a continuation, Publish shows only this block. Independent export,
   handoff and sync push stay unavailable after verification. A linked PR
   retains its original task-resolution decision. On a supervisor-owned
   checkout, confirmation requires a clean checkout in `Review` and the
   supervisor's `reviewedSource` (HEAD and fingerprint). Both branch and
   PR updates require the reviewed target HEAD. Missing review
   evidence disables confirmation. The panel keeps local tree, export and
   handoff actions hidden.
4. **Update** — an `onto` choice (`target` / `base` / `published`), each option
   showing its ahead/behind counts; the rebase/merge strategy; a push toggle
   defaulting to "published"; and the AI-resolver toggle with its runner,
   rendered ONLY for a `Review` run. A "the remote moved" hint appears when
   `publishedRemoteHead` differs from `publishedTrackingHead`. A conflict result lists the conflicted paths,
   and the tree is back where it started. A push that would drop commits only
   the publication has (`publication_diverged` — a reviewer's fixup, a
   suggestion committed on the PR) opens the shared destructive confirmation,
   naming the remote ref, the short head, how many commits would leave and an
   open PR on the branch. Its primary action repeats the same update onto the
   publication, which brings those commits in; **Overwrite N commits** retries
   with that head as `expectedRemoteHead`, and a publication that moved on asks
   again with its new head. A refusal whose head moved during the check offers
   no overwrite, only the error copy.
5. **PR** — once the branch is published, the section is the Open PR form:
   title, body, target and a draft checkbox, pre-filled by the server
   (`prDefaults`: the task key and title, the run link); before that it says
   to publish first. A scratch run's target is read-only, with a note that it
   is locked to the run's branch (the server refuses any other as
   `target_locked`). A `reused` answer says the existing PR was returned
   untouched and nothing was applied. **Finalize** is shown while a PR is
   recorded and disabled with a reason when the PR is closed or the run is not
   finalizable. From `Review` it sends the target head the panel rendered, and
   a drift refusal offers **Finalize anyway**; outside `Review` it opens the
   shared destructive confirmation first, since no readiness is asserted
   there. The server finalizes at the head the PR itself carries on the
   provider: a PR merged without the worktree's later commits is refused
   (`merged_pr_behind`), and the copy says to open a new PR for them.
6. **Reattach** — rendered INSTEAD of Tree / Publish / Update / PR when the
   worktree is not usable; lists which sources resolve (local branch,
   published branch, archive ref) and re-creates the worktree from the first.
7. **Commands** — copyable checkout lines for the published branch and the
   restore line for the newest rescue ref.

Typed input — the Open PR form, the publish name, the commit message — is
rendered outside the `git-state` refresh boundary and survives a refetch tick.
Every completed mutation reports through the shared feedback provider, then
re-fetches `git-state` and refreshes the route. Errors resolve from
`MaisterError.code` + `details.reason` to EN/RU copy; no raw server message is
rendered.

The Archive and Drop confirmations (still owned by `lifecycle-actions.tsx`)
fetch `git-state` on open and show the unpushed commits and dirty files that
are missing from the published branch. If the remote is unreachable or
the comparison is unavailable, they warn that publication is unverified.
Cleanup stays disabled while the check runs. After a failed check the operator
can retry or acknowledge the risk of unpublished changes before proceeding.
For a verified comparison they offer **Publish, then archive/drop** (the destructive
operation runs only after a successful publish) or **Archive/drop anyway**.
For a fresh correction, commit dirty changes separately. Review the refreshed
commit and remote branch before confirming publication and removal. A changed
source or destination requires a new review and leaves the workspace in place.
Interrupted creation and existing-branch updates use the Publish panel for
their separate confirmation steps.

## States

The panel's meaningful states; `git-state` drives every transition.

```mermaid
stateDiagram-v2
    [*] --> Loading
    Loading --> MembersOnly: git-state 403
    Loading --> Usable: worktree present
    Loading --> WorktreeMissing: worktree not usable
    Usable --> Busy: another operation owns the worktree
    Busy --> Usable: operation finished (refetch)
    Usable --> Published: publish succeeded
    Published --> PrOpen: open PR succeeded
    PrOpen --> PrClosed: pr_state_scan saw close
    PrClosed --> PrOpen: open PR (new PR, same head/base)
    PrOpen --> [*]: finalize (run Done)
    WorktreeMissing --> Usable: reattach succeeded
```

## Data & APIs

- `GET /api/runs/{runId}/git-state` — the read model; fetched on open, after
  every action and debounced on the run's SSE tick (never in a page RSC).
- `POST /api/runs/{runId}/snapshot-commit`, `POST /api/runs/{runId}/discard-changes`,
  `POST /api/runs/{runId}/export-branch`, `POST /api/runs/{runId}/sync`,
  `POST /api/runs/{runId}/pr`, `POST /api/runs/{runId}/pr/finalize`,
  `POST /api/runs/{runId}/reattach`; the handoff form keeps
  `GET /api/runs/{runId}/handoff-metadata` + `POST /api/runs/{runId}/handoff-branch`.
- Contracts: [`../../api/web.openapi.yaml`](../../api/web.openapi.yaml).
- Behavior (policy, publish, update, discard, PR, reattach — R7):
  [`../../system-analytics/workbench-git.md`](../../system-analytics/workbench-git.md).

## i18n

Action labels extend `workbenchLifecycle.action.*` (one copy of the closed
action set). Panel-only copy — section titles, dialog fields, disabled
reasons, error copy under `workbenchGit.errors.*`, command labels and PR chip
states — lives under `workbenchGit`. EN + RU parity required.

## Linked artifacts

- ADR: [ADR-181](../../decisions.md#adr-181-run-git-panel-status-independent-worktree-git-operations-public-branch-names-and-pr-before-promotion);
  builds on [ADR-141](../../decisions.md#adr-141-branch-sync-with-ai-conflict-resolver-and-reopen),
  [ADR-160](../../decisions.md#adr-160-review-run-rework-claim-with-fast-forward-only-handoff-round-trip),
  [ADR-257](../../decisions/adr-257.md).
- Behavior: [`../../system-analytics/workbench-git.md`](../../system-analytics/workbench-git.md),
  [`../../system-analytics/cross-run-branch-continuation.md`](../../system-analytics/cross-run-branch-continuation.md),
  [`../../system-analytics/workbench-lifecycle.md`](../../system-analytics/workbench-lifecycle.md),
  [`../../system-analytics/branch-sync.md`](../../system-analytics/branch-sync.md).
- Screens: [`flow-run.md`](flow-run.md), [`scratch-run.md`](scratch-run.md),
  [`run-inspector.md`](run-inspector.md), [`workbench.md`](workbench.md),
  [`../projects/project-board.md`](../projects/project-board.md).
- Source: `web/components/workbench/git-panel{,-kit,-tree,-publish,-update,-pr,-commands,-reattach}.tsx`,
  `web/lib/workbench-git/{policy,facts,read-model,service,public-branch-name}.ts`.
