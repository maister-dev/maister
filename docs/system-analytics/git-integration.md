# Git integration domain

> Reviewed project configuration commits, separate push and recovery are specified in [project configuration persistence](project-config-persistence.md).


## Purpose

Git integration is the host-credential, provider-neutral git layer MAIster
uses to clone repos, initialize them, read remotes, and run worktree /
merge operations. The boundary covers how MAIster talks to git and how it
auto-detects a provider tag from a URL — NOT the project lifecycle that
consumes it (see [`projects.md`](projects.md)). The layer is host-credential
only: clone/push use the host's SSH key or git credential helper and MAIster
holds zero git provider secrets (credential **model B**). See
[ADR-025](../decisions.md#adr-025-project-repo-onboarding--url-clone-or-local-path-host-credential-auth-configurable-roots).
The layer also covers `git push` and **conditional, provider-dispatched
PR creation** for `pull_request` promotion (**Implemented**) — see
[ADR-049](../decisions.md#adr-049-pr-promotion-via-a-hybrid-provider-pradapter-credential-model-b-reverses-the-gh-is-never-invoked-invariant).

## Domain entities

- **Provider tag** — `github | gitlab | gitea | gitverse | generic`,
  derived from the URL host by `detectProvider()`. Metadata for web links and,
  since ADR-049, the **PR-mode dispatch key**; GitVerse is Gitea-family.
- **Host credentials** — the OS user's SSH key (`~/.ssh`) or git
  credential helper. Owned by the host, never by MAIster.
- **Generic git-ops layer** — the provider-neutral operations in
  `web/lib/repo-source.ts`: `cloneRepo`, `gitInit`, `readRemoteOrigin`,
  `isGitRepo`, `assertGitAvailable` (plus the worktree / merge wrappers
  elsewhere). All run against a resolved local path.
- **Clone-failure reason (`CloneFailureReason`)** — **(Implemented, ADR-093)**. A
  classification of a failed `git clone`, computed from the redacted git stderr
  by the pure `classifyGitError(stderr)` helper:
  `SSH_AUTH | SSH_HOSTKEY | HTTPS_AUTH | NOT_FOUND | NETWORK | UNKNOWN`. It is
  **advisory context on the unchanged `PRECONDITION` code**, never a new error
  code — the shape and UI contract live in
  [`../error-taxonomy.md`](../error-taxonomy.md) (R7).
- **Host-ambient git auth** — **(Implemented, ADR-093)**. The host's own
  mechanisms: ssh-agent + `~/.ssh` keys (SSH URLs), the host git credential
  helper (HTTP(S) URLs), optional GitHub `gh` (best-effort `gh auth token`),
  and the one-off **HTTPS token** field. No managed credential store; MAIster
  holds zero git provider secrets at rest (credential model B / Q2=A, ADR-093).
- **One-off HTTPS token (`MAISTER_GIT_TOKEN`)** — **(Implemented, ADR-093)**. An
  optional per-clone token, askpass-injected into the git child-process env and
  a `0700` temp script only, **never persisted** (not in argv, a key file,
  `.git/config`, `projects.repo_url`, or any log). It is **not** a host-read env
  var — see [`../configuration.md`](../configuration.md).
- **Remote management layer (`web/lib/git-remotes.ts`)** — **(Designed,
  ADR-093)**. Orchestrates `git remote` list/add/set-url/remove + push/fetch/
  set-upstream over the validated `worktree.ts` primitives, path-confined to
  `projects.repo_path`; adding/setting `origin` syncs `projects.repo_url` +
  `provider` (`detectProvider`). Backs the single collection route
  `GET/POST/PATCH/DELETE /api/projects/{slug}/remotes`.
- **Branch push (`pushBranch`)** — **Implemented (ADR-049)**. Pushes the run branch
  to the configured remote via the host git credential helper (no MAIster
  secret). Used by `pull_request` promotion before PR creation.
- **Workbench lifecycle git helpers (`listRemotes`, `headCommit`,
  `localBranchHead`, `remoteBranchHead`, `createBranchAtHead`)** —
  **Implemented**. Used by workbench snapshot/handoff/export actions.
  They validate remote and branch names before invoking git, keep the current
  MAIster worktree on its server-owned run branch, and never create or update a
  provider PR.
- **`PrAdapter` (provider PR dispatch)** — **Implemented (ADR-049)**. One interface,
  three implementations selected by the project's provider tag:
  `github`→`GhCliAdapter` (`gh` CLI), `gitlab`→`GlabCliAdapter` (`glab` CLI),
  `gitea`+`gitverse`→a shared `GiteaApiAdapter` (Gitea-compatible REST API,
  host-env bearer token `GITEA_TOKEN`/`GITVERSE_TOKEN`). `generic` (unknown
  host) → `PRECONDITION` "PR mode unsupported for provider". See
  [ADR-049](../decisions.md#adr-049-pr-promotion-via-a-hybrid-provider-pradapter-credential-model-b-reverses-the-gh-is-never-invoked-invariant).

## State machine

N/A — git integration is a stateless operation layer. Each git invocation
is independent; there is no persisted lifecycle to model.

## Process flows

### Provider detection (Implemented)

`detectProvider()` parses the host from both URL and scp (`git@host:org/repo`)
forms, then classifies it. Anything unrecognized — including self-hosted
GitLab/Gitea — falls through to `generic`.

```mermaid
flowchart TD
    Start([url]) --> Host{parse host?}
    Host -- no --> Generic[generic]
    Host -- yes --> GH{host == github.com?}
    GH -- yes --> Github[github]
    GH -- no --> GL{host includes 'gitlab'?}
    GL -- yes --> Gitlab[gitlab]
    GL -- no --> GV{host == gitverse.ru?}
    GV -- yes --> Gitverse[gitverse]
    GV -- no --> GT{host includes 'gitea'?}
    GT -- yes --> Gitea[gitea]
    GT -- no --> Generic
```

### Credentialed clone (Implemented)

Clone runs non-interactive against the host's credentials. A missing or
wrong credential, or an unknown host key, fails fast instead of hanging on a
prompt. Any URL is credential-redacted before it reaches a log or error.

```mermaid
sequenceDiagram
    participant RS as lib/repo-source
    participant GIT as git (host)
    participant CRED as Host credentials

    RS->>RS: validateUrl(repoUrl) (scheme allowlist)
    RS->>GIT: git clone <repoUrl> dir<br/>env: GIT_TERMINAL_PROMPT=0,<br/>GIT_SSH_COMMAND="ssh -o BatchMode=yes"
    GIT->>CRED: resolve SSH key / credential helper
    alt credential present + host key known
        CRED-->>GIT: authorized
        GIT-->>RS: clone OK
    else missing credential or unknown host key
        GIT-->>RS: non-zero (no prompt — fails fast)
        RS->>RS: redactUrl(stderr)
        RS-->>RS: throw MaisterError(PRECONDITION)
    end
```

Status: **Implemented** — `web/lib/repo-source.ts`.

### Clone-failure classification (Implemented, ADR-093)

A failed clone no longer collapses to a generic `PRECONDITION`. `cloneRepo`'s
catch redacts the git stderr, runs `classifyGitError` over it to derive a
`CloneFailureReason`, and attaches advisory `{ reason, detail }` context to the
**unchanged** `PRECONDITION` error. The route serializes it; the UI branches on
`code` and maps `reason` to a specific remediation (it NEVER string-matches
stderr). Marker strings per design §5.1.

```mermaid
flowchart TD
    Start([git clone non-zero exit]) --> Redact[redactUrl on stderr]
    Redact --> Classify{classifyGitError}
    Classify -- "Permission denied publickey / Could not read from remote repository" --> SshAuth[SSH_AUTH]
    Classify -- "Host key verification failed / IDENTIFICATION HAS CHANGED" --> SshHost[SSH_HOSTKEY]
    Classify -- "Authentication failed / could not read Username Password / 403" --> HttpsAuth[HTTPS_AUTH]
    Classify -- "repository not found / does not exist / 404" --> NotFound[NOT_FOUND]
    Classify -- "Could not resolve host / Connection timed out / unable to access" --> Network[NETWORK]
    Classify -- "no marker match" --> Unknown[UNKNOWN]
    SshAuth --> Throw
    SshHost --> Throw
    HttpsAuth --> Throw
    NotFound --> Throw
    Network --> Throw
    Unknown --> Throw
    Throw["throw MaisterError PRECONDITION<br/>details = reason plus detail"] --> Resp["errorResponse 409<br/>code, message, reason?, detail?"]
    Resp --> UI["UI branches on code<br/>maps reason to remediation"]
```

Status: **Designed (ADR-093)** — `classifyGitError` + `cloneRepo` catch in
`web/lib/repo-source.ts`; shape in [`../error-taxonomy.md`](../error-taxonomy.md).

### Auth resolution + one-off HTTPS token (Implemented, ADR-093)

Clone auth is host-ambient. SSH URLs use the host ssh-agent + `~/.ssh` keys.
HTTP(S) URLs use the host git credential helper, unless the user supplies a
one-off **token** (any host) or the URL host is `github.com` and `gh auth token`
succeeds — both feed a `0700` `mkdtemp` **askpass** script
(`GIT_ASKPASS` + `MAISTER_GIT_TOKEN` env), clone the **plain** URL, and remove
the temp dir in `finally`. The token is never in argv, a key file, `.git/config`,
`projects.repo_url`, or any log, and is **not persisted**. `gh` is best-effort:
absent or unauthed degrades to the credential-helper path (likely `HTTPS_AUTH`,
whose remediation surfaces the `gh` fork for `github.com`).

```mermaid
flowchart TD
    Start([clone repoUrl plus optional token]) --> Scheme{scheme is http or https?}
    Scheme -- no --> SSH["SSH path: host-ambient ssh-agent<br/>plus ~/.ssh keys, BatchMode=yes"]
    Scheme -- yes --> Tok{token in body?}
    Tok -- yes --> Askpass
    Tok -- no --> GH{host is github.com?}
    GH -- yes --> Probe["gh auth token, best-effort"]
    Probe -- "exit 0, ok" --> Askpass
    Probe -- "absent or unauthed" --> Helper
    GH -- no --> Helper["host git credential helper<br/>GIT_TERMINAL_PROMPT=0"]
    Askpass["askpass: 0700 mkdtemp script<br/>GIT_ASKPASS plus MAISTER_GIT_TOKEN env<br/>removed in finally"] --> Clone
    SSH --> Clone
    Helper --> Clone
    Clone([git clone plain URL]) --> Done{exit 0?}
    Done -- yes --> OK[clone OK]
    Done -- no --> Fail[classifyGitError to PRECONDITION]
```

**SSH guidance (messages only, no in-app keygen).** When the reason is
`SSH_AUTH`, the remediation copy leads with (1) `ssh-add --apple-use-keychain
~/.ssh/<key>` (load an existing key — the most likely fix), then (2) switch to
HTTPS + a token, then (3) create a **passphrase-less deploy key**
(`ssh-keygen -t ed25519 -N "" -f ~/.ssh/maister_<host>`, add the `.pub` to the
provider, load it). MAIster generates no keys itself.

Status: **Designed (ADR-093)** — `cloneRepo` token/askpass path + `detectGhAuth`
in `web/lib/repo-source.ts`.

### Remote management (Implemented, ADR-093)

A local-only project (`no-remote` / new-empty) attaches a remote later through
Project Settings → Git, served by the single collection route
`GET/POST/PATCH/DELETE /api/projects/{slug}/remotes` (admin/owner). `GET` lists
`git remote -v` with URLs redacted; `POST`/`PATCH`/`DELETE` add/set-url/remove;
the route also drives push/fetch/set-upstream (host-ambient auth, advisory on
failure). The remote `name` travels in the **body** for `PATCH`/`DELETE` (a
`[name]` path segment cannot represent `/`-containing names), validated by the
existing `remoteNameSchema`; the `url` is scheme-validated by `validateUrl`.
Adding/setting `origin` syncs `projects.repo_url` + `provider`; removing it nulls
them.

```mermaid
sequenceDiagram
    actor U as Operator admin or owner
    participant API as remotes collection route
    participant GR as lib/git-remotes
    participant GIT as git (host)
    participant DB as projects row
    U->>API: GET list
    API->>GR: listRemoteUrls(repo_path)
    GR->>GIT: git remote -v
    GIT-->>GR: remotes
    GR-->>API: redactUrl each
    API-->>U: redacted list
    U->>API: POST add / PATCH set-url / DELETE remove (name in body)
    API->>GR: remoteAdd / remoteSetUrl / remoteRemove (validateUrl plus remoteNameSchema)
    GR->>GIT: git remote add / set-url / remove
    alt name is origin
        GR->>DB: sync repo_url plus provider, null on remove
    end
    GR-->>API: ok (redacted)
    API-->>U: ok
    U->>API: POST push / fetch / set-upstream
    API->>GR: pushBranch / fetch (host-ambient auth)
    GR->>GIT: git push / fetch
    alt auth or push rejected
        GIT-->>GR: non-zero (throws)
        GR-->>API: advisory, no DB write
    end
```

Status: **Designed (ADR-093)** — `web/lib/git-remotes.ts` over `worktree.ts`
remote primitives; route `web/app/api/projects/[slug]/remotes/route.ts`.

### Push + provider-dispatched PR creation (Implemented)

`pull_request` promotion pushes the run branch (host credentials) and then
dispatches PR creation on the project's provider tag. The CLI adapters shell
`gh`/`glab` with array args + `--end-of-options` (no shell interpolation); the
Gitea adapter calls the REST API with a host-env bearer token. The operation is
idempotent: the push (under the run's public branch name since ADR-181) moves an
open PR's commits, and an open PR for `(public branch → target)` is returned
untouched (`reused: true`) — never patched, never duplicated; only when none is
open is one created, as a draft on request (gh/glab `--draft`, the Gitea family
a `WIP: ` title). The provider query is the crash-window fallback — see
[`workspaces.md`](workspaces.md). Tokens, credentials, and secret-bearing URLs
are NEVER logged.

```mermaid
sequenceDiagram
    participant PS as promoteRun (web tier)
    participant GIT as git (host)
    participant PA as PrAdapter
    participant PROV as Provider (gh/glab/Gitea API)

    PS->>PS: preflight by provider tag (CLI on PATH or token set, remote configured)
    alt provider = generic
        PS-->>PS: throw MaisterError(PRECONDITION) PR mode unsupported
    end
    PS->>GIT: pushBranch internal:public --set-upstream via host credential helper
    alt push rejected (transient)
        GIT-->>PS: non-zero
        PS-->>PS: throw MaisterError(EXECUTOR_UNAVAILABLE) 503
    end
    PS->>PA: createOrUpdatePr(public branch to target, draft)
    PA->>PROV: list open PRs for public branch to target
    alt open PR exists
        PROV-->>PA: existing PR (returned untouched, reused)
    else no open PR
        PA->>PROV: create PR (draft if asked)
    end
    alt provider 5xx (transient)
        PROV-->>PA: 5xx
        PA-->>PS: throw MaisterError(EXECUTOR_UNAVAILABLE) 503
    else ok
        PROV-->>PA: { url, number }
        PA-->>PS: { url, number, reused }
    end
```

Status: **Implemented** — `web/lib/worktree.ts` (`pushBranch`) +
`web/lib/runs/pr-adapter.ts` (`GhCliAdapter`, `GlabCliAdapter`,
`GiteaApiAdapter`). Wired by the shared promotion service in
[`workspaces.md`](workspaces.md).

> **Manual verification (not in CI).** The provider boundary is MOCKED in CI:
> the `gh`/`glab` CLI exec AND the Gitea-API `fetch` are stubbed, so no real
> remote is touched. A live `gh`/`glab` push + PR and a live Gitea/GitVerse PR
> MUST be exercised in manual verification against a real remote (credential
> **model B** — host credentials + provider tooling). GitVerse's
> Gitea-API compatibility was confirmed: `gitverse` rides the shared
> `GiteaApiAdapter`; only the token var (`GITVERSE_TOKEN`) and `apiBase` differ.

### Workbench snapshot and handoff git operations (Implemented)

Workbench lifecycle actions reuse the same host-credential model but do not
mean promotion. `snapshot-commit` writes one commit on the run branch;
`handoff-branch` creates a new branch at the workbench HEAD, checks local and
remote collisions, pushes that branch, and returns checkout commands.

```mermaid
sequenceDiagram
    actor U as Operator
    participant UI as MAIster UI
    participant LC as workbench lifecycle service
    participant GIT as git (host)

    U->>UI: Commit dirty work
    UI->>LC: POST /api/runs/{runId}/snapshot-commit
    LC->>GIT: statusPorcelain
    LC->>GIT: git add -A && git commit --no-verify
    LC->>GIT: rev-parse HEAD
    LC-->>UI: commit SHA

    U->>UI: Create handoff branch
    UI->>LC: POST /api/runs/{runId}/handoff-branch
    LC->>GIT: remote + branch collision checks
    LC->>GIT: git branch handoff HEAD
    LC->>GIT: git push remote handoff
    LC-->>UI: pushed ref + checkout commands
```

Status: **Implemented** — `web/lib/workbench-lifecycle/service.ts` +
`web/lib/worktree.ts`. Branch/remote/path inputs are validated by typed helper
schemas, and secret-bearing remote output is redacted before errors surface.

### Publish, update, PR before promotion, discard, re-attach (Implemented, ADR-181)

The run git panel ([`workbench-git.md`](workbench-git.md)) drives the same
primitives outside promotion, one writer per worktree under the lifecycle slot:

- **Publish** pushes `refs/heads/<internal>:refs/heads/<public>` with
  `--set-upstream` after `--end-of-options`, leased against the `ls-remote`
  SHA captured before the push; `published_*` is recorded only after it
  succeeded. The internal branch stays the run's identity.
- **Update** is the sync core with `onto` (target, base, or the publication
  fetched from its own remote); its push leases the publication.
- **Open PR** finds or creates the PR from the published branch on `origin`
  (the one provider resolution `preflightedPrAdapter`, shared with
  `pull_request` promotion); **finalize** is DB-only.
- **Discard** writes a rescue ref through a copied index (`add -A`,
  `write-tree`, `commit-tree`, `update-ref`) before `reset --hard` +
  `clean -fd`; the real index is never touched.
- **Re-attach** re-creates the worktree from the local branch, else the
  fetched publication (the branch re-created with its upstream re-set), else
  the archive ref — `git worktree add` without `-b` — and stamps provenance v2.

### PR-state reads (Implemented, ADR-140)

PR lifecycle tracking adds a `getPrState({ remoteUrl, prNumber })` capability to
the existing 4-provider `PrAdapter` family. Where `createOrUpdatePr` is
open-PR-only and cannot report a merge, `getPrState` reads the current provider
state and normalizes every provider onto one shape. It dispatches on the same
provider tag as PR creation; `generic` is not an adapter, so it is a typed
per-item skip (mirroring `selectPrAdapter`'s unsupported-provider path), never a
job failure. Provider tokens stay in the child-process env only and are never
logged.

```mermaid
flowchart TD
    Start([getPrState remoteUrl plus prNumber]) --> Tag{provider tag}
    Tag -- github --> GH["gh pr view --json state, mergedAt, mergeCommit, mergeable, mergeStateStatus"]
    Tag -- gitlab --> GL["glab mr view: state, has_conflicts, detailed_merge_status"]
    Tag -- gitea --> GT["Gitea REST: state, merged, mergeable"]
    Tag -- gitverse --> GT
    Tag -- generic --> Skip["typed per-item skip; generic is not an adapter"]
    GH --> Norm["normalize to state open / merged / closed, mergedAt?, mergeCommitSha?, hasConflicts?"]
    GL --> Norm
    GT --> Norm
    Norm --> Out([normalized PR state])
```

Status: **Implemented (ADR-140)** — `getPrState` on the `PrAdapter` family in
`web/lib/runs/pr-adapter.ts`.

### Push surface with force-with-lease (Implemented, ADR-141)

Branch sync publishes the rebased/merged run branch back to its remote with
`git push --force-with-lease=refs/heads/<branch>:<remote_sha_before>` — an
**explicit-SHA lease**, not a bare `--force-with-lease`. The run branch's remote
SHA is captured BEFORE the `fetch`, which is `git fetch origin` with NO
refspec and therefore refreshes every ref, `origin/<branch>` included. A bare
`--force-with-lease` issued after it would lease against the just-refreshed
remote-tracking ref and succeed even when the branch moved underneath (the
footgun). The capture-then-fetch ORDER is the safety property. A lease rejection (the remote branch moved) surfaces as
a typed `CONFLICT` with both SHAs; the local rebase/merge result is kept. Since
ADR-181 the leased ref is the publication (`<published_remote>/<published_branch>`,
else `origin/<internal>`) and the push is the refspec `internal:public`.

```mermaid
sequenceDiagram
    participant ST as sync-target (web tier)
    participant GIT as git (host)
    participant REMOTE as origin
    ST->>GIT: capture run-branch remote SHA BEFORE fetch (remote_sha_before)
    Note over ST,GIT: a bare --force-with-lease after a fetch that touched origin/branch would lease against the refreshed ref and pass unsafely
    ST->>GIT: fetch origin (all refs — origin/branch IS refreshed)
    ST->>GIT: rebase or merge the run branch onto target, in the worktree
    ST->>REMOTE: git push --force-with-lease=refs/heads/branch:remote_sha_before
    alt lease holds, remote branch unchanged
        REMOTE-->>ST: push accepted
    else lease rejected, branch moved remotely
        REMOTE-->>ST: rejected
        ST-->>ST: throw MaisterError CONFLICT with both SHAs, local result kept
    end
```

Status: **Implemented (ADR-141)** — the sync push path in
`web/lib/runs/sync-target.ts` over `web/lib/worktree.ts`; see
[`branch-sync.md`](branch-sync.md).

### `ai_rebase_merge` promotion is now resolver-backed (Implemented, ADR-141)

The `ai_rebase_merge` promotion mode previously existed only as a label: it
collapsed to a plain `rebase_merge` and did nothing extra on conflict (a no-op).
ADR-141 makes it real by reusing the sync **rebase + AI-resolver core**. A clean
rebase finalizes exactly as `rebase_merge` (→ `Done`); a conflict delegates to
the sync resolver under the **sync** lifecycle claim (never the promotion claim,
so no new promotion crash window), which returns the run to `Review` cleanly
rebased for a manual re-promote, or — with the opt-in `autoFinalize` flag
(default OFF) — best-effort chains the finalize to `Done`. A plain `rebase_merge`
promotion is unchanged. The full state machine and crash windows live in
[`branch-sync.md`](branch-sync.md).

Status: **Implemented (ADR-141)** — `ai_rebase_merge` in `web/lib/runs/promote.ts`
delegating to the shared sync resolver core (`web/lib/runs/sync-target.ts`).

## Git and terminal operations on the selected host Stage C (Implemented)

Retain the selected workspace owner after execution assignment release.
Web authorizes the operation and claims the existing lifecycle fence
before the host mutates Git. Bind the target to the canonical configured
remote/ref and expected prior SHA. Each host cache has its own private
refs. The canonical target remains authoritative across hosts.

On a publication timeout read back the actual target on the same host.
If it equals the planned commit and the receipt's operation evidence
matches, apply the completed publication once. A conflicting ref needs
review. Unprovable effect retains the claim and prevents destructive
cleanup. C-10 exercises a lost response after a real push, target
divergence and competing preservation/deletion.

Manual branch delivery for an addressed Run derives the dedicated branch
from the Run's publication metadata and project policy. Web reads the
approved repository's exact branch tip on the owning supervisor, then
journals the clean HEAD and target lease before dispatch. An absent target
allows creation. The canonical host receipt allows the promotion to settle
and the same operator to replay the completed decision.

Manual merge and rebase delivery with publication enabled bind both the
reviewed source and the canonical target SHA. The supervisor builds a Git
candidate in a temporary checkout and records the candidate in its private
repository. It advances the approved target once under the expected SHA
and reads it back. The original checkout remains at the approved source
commit. A conflict preserves that checkout and leaves the Run in Review.
The retained receipt stores both the reviewed source SHA and the verified
target SHA, which may differ.

Manual PR delivery binds the reviewed source HEAD to a dedicated public
branch and binds the PR base to the reviewed canonical commit. The owning
supervisor checks provider readiness before pushing, then confirms both
branches immediately before creating the PR. It verifies the provider URL
and number against the approved repository. If receipt persistence is
interrupted, it can reuse the exact source and an existing matching PR
even if the base has since advanced. If no PR exists, opening a new one
requires the original base. An unconfirmed outcome holds the workspace
fence for reconciliation. Web records the publication and the PR together
under the original promotion claim.

Updating a retained workspace can publish the resulting commit to the Run's
dedicated branch. The existing publication enables this by default and the
operator can decline it. Web records the exact publication lease separately
from the sync target. Before moving the remote ref, the host proves the
previous public commit is part of the original source and persists the
candidate. It confirms the public ref before changing the checkout. Replay
uses that same candidate and readback. An unverified remote outcome retains
the claim. Web applies the new HEAD and publication evidence together.

For a parked addressed Run, finalization compares the provider's current
PR head to the original supervisor's checkout HEAD after the assignment is
released. The supervisor checks the recorded repository, PR number and base
ref and reads the checkout identity before and after the provider request.
A stale head, closed or retargeted PR, or an unconfirmed provider read leaves
the Run parked. Web verifies the same ownership when applying finalization.

Dropping a parked addressed Run or discarding it through the existing
workbench endpoint first seals the original supervisor's preserved Git tree.
PostgreSQL migration `0398` requires matching preservation and release
receipts for both operations. Web records removal and abandonment together
under the held lifecycle claim. A completed Run keeps its `Done` status.
Repeating the same disposal returns its recorded outcome without another
release. Conflicting disposal intents refuse.

### Addressed conflict resolver

The conflict resolver keeps three Git effects under the existing Run sync
claim. The Web manager authorizes the attempt for an eligible Run and pins the
source HEAD, target branch and exact target SHA. Publication also pins the
dedicated branch's expected old SHA. The original supervisor computes the
mechanical candidate in a private checkout. A clean candidate settles through
the existing sync command. An explicit mechanical conflict returns the
conflicting paths and leaves the live checkout and publication intact.

1. For an authorized AI resolve, the original supervisor records a private
   checkpoint before materializing the conflict. The receipt binds the
   checkpoint, paths and pinned commits to the workspace handle, generation,
   original assignment and sync claim. The host persists this receipt before
   Web can mint the resolver's next assignment on that same workspace. An
   interrupted preparation is reconciled from the original command and Git
   state. An unknown effect holds the claim and cannot launch the resolver.
2. Web journals the resolved runner snapshot and starts an ACP session under
   the existing `sync_resolver` prompt owner. A retry continues that exact
   create or prompt. Web applies the result only after the owner has positively
   retired the resolver's writer. Cancellation and interrupted sessions retain
   the workspace while retirement is unknown. A proved abort restores the
   original checkpoint on the supervisor and releases the Web claim.
3. Before finalization the supervisor checks for a finished Git operation,
   the expected target ancestry, no unresolved entries or conflict markers
   in changed files, and a clean checkout at the resulting commit. It
   publishes only against the approved lease and verifies the actual ref.
   After a confirmed push, reconciliation applies the retained receipt.
   It cannot restore an earlier checkout over that publication. The same
   attempt and workspace claim settle together in PostgreSQL. Migration 0399
   requires the exact predecessor and an increasing fence. A prepared conflict
   holds the workspace until a verified or aborted receipt is applied.

The Review Update action uses this contract for human-requested resolution.
The reviewed `ai_rebase_merge` strategy retains the approved source and
target through resolver dispatch. With `autoFinalize`, the manager rechecks
publication authority and calls the addressed promotion boundary with the
verified checkout and original target SHA. Flow conflict continuations still
use the current autonomous grant and the exact provider wait, publication and
original supervisor binding. The wait UUID also identifies the addressed sync
attempt. The resolver runs once on the retained worktree without pushing.
After verification, the original wait queues a new Flow epoch on that same
supervisor. A changed publication or revoked grant holds the Run in Review
for operator action.

Qualification requires a conflict on a real Git remote, one fresh ACP
resolver, a crash before a prepared reply or before ACP create, and a restart
after a successful leased push. Also exercise a stale target or lease, a
cancelled writer and a failed verification. Check the original dirty or
conflicted bytes, exact resulting commit, single public ref update and no
second writer. Run the legacy local sync scenarios against the same policy.

## Expectations

- MAIster stores zero git provider secrets at rest; auth is host-credential
  only ([ADR-025](../decisions.md#adr-025-project-repo-onboarding--url-clone-or-local-path-host-credential-auth-configurable-roots)).
- All git operations are local and provider-neutral — clone, init, remote
  read, worktree, and merge run against a resolved local path.
- Git runs non-interactive (`GIT_TERMINAL_PROMPT=0`, `BatchMode=yes`) so a
  missing credential or unknown host key fails fast rather than hanging.
- Any URL is credential-redacted (`redactUrl`) before it reaches a log or
  an error message.
- Provider detection is best-effort metadata and NEVER gates cloning;
  `detectProvider()` returns `generic` on any unrecognized host.
- **(Implemented)** `gh`/`glab` and the Gitea REST API are invoked ONLY for
  `pull_request` promotion, dispatched on the provider tag: `github`→`gh`,
  `gitlab`→`glab`, `gitea`+`gitverse`→Gitea REST API, `generic`→`PRECONDITION`
  unsupported. `local_merge` promotion and every clone/worktree/merge path
  NEVER invoke a provider CLI or PR API.
- **(Implemented)** PR creation MUST be idempotent: an existing PR for
  `(run branch → target)` is updated, never duplicated; the run's stored
  `pr_url` plus a provider query are the dedup keys.
- **(Implemented)** `git push` and PR creation MUST use host credentials /
  host-env provider tokens only (credential model B); no provider secret is
  stored by MAIster, and tokens / secret-bearing URLs are NEVER logged.
- **(Implemented, ADR-093)** A failed clone MUST keep `code = "PRECONDITION"` and
  carry advisory `{ reason, detail }` only; the one-off `MAISTER_GIT_TOKEN` MUST
  live solely in the git child-process env + a `0700` askpass file removed in
  `finally` (never argv / key file / `.git/config` / `projects.repo_url` / log),
  MUST NOT be persisted, and adding/setting `origin` via `/remotes` MUST sync
  `projects.repo_url` + `provider` while a remove MUST null them.

## Edge cases

- **Unknown SSH host key** → with `BatchMode=yes` the clone fails fast
  rather than prompting; `known_hosts` must be seeded — see
  [`../deployment.md`](../deployment.md).
- **Token embedded in the URL** → redacted by `redactUrl()` before logging
  or surfacing in any `PRECONDITION` error. The URL is still **persisted as
  entered** in `projects.repo_url` (a user-supplied credential is the user's
  choice, not a MAIster-managed secret); the Add-Project form warns when
  credentials are present and recommends host SSH keys / a credential helper.
- **Self-hosted GitLab / Gitea host** → classified as `generic`; cloning is
  unaffected (provider is metadata only). **(Implemented)** a `generic`
  provider cannot use `pull_request` promotion (`PRECONDITION`); `local_merge`
  is always available.
- **Cloned default branch ≠ `project.main_branch`** → not caught here;
  surfaces at Launch when the run branch base is resolved.
- **(Implemented) PR-mode prerequisite missing** → `gh`/`glab` absent on PATH
  (github/gitlab) or `GITEA_TOKEN`/`GITVERSE_TOKEN` unset (gitea-family), or no
  configured remote → `PRECONDITION`; the run stays `Review`.
- **(Implemented) push rejected / PR-API 5xx** → transient →
  `EXECUTOR_UNAVAILABLE` (HTTP 503); the promotion is idempotently retryable.
- **(Implemented) workbench handoff remote missing or branch collision** →
  `PRECONDITION`/`CONFLICT` (HTTP 409); the workbench remains in its current
  state and no provider PR is created.
- **(Implemented) handoff remote check or push transiently fails** →
  `EXECUTOR_UNAVAILABLE` (HTTP 503); the lifecycle claim is left retryable and
  the operator can re-run the action.
- **(Implemented, ADR-093) clone fails on SSH auth** (`Permission denied
  (publickey)` — e.g. a passphrase key absent from the ssh-agent under
  `BatchMode=yes`) → `PRECONDITION` (HTTP 409) with `reason: "SSH_AUTH"`; the UI
  leads with `ssh-add --apple-use-keychain`.
- **(Implemented, ADR-093) clone fails on HTTPS auth** (`Authentication failed` /
  `403`, no/expired token) → `PRECONDITION` with `reason: "HTTPS_AUTH"`; for a
  `github.com` host the remediation surfaces the `gh auth login` / paste-token /
  SSH fork.
- **(Implemented, ADR-093) clone fails on unknown host key, missing repo, or
  network** → `PRECONDITION` with `reason: "SSH_HOSTKEY" | "NOT_FOUND" |
  "NETWORK"` respectively; an unrecognized stderr → `reason: "UNKNOWN"` with the
  redacted `detail` still surfaced.
- **(Implemented, ADR-093) one-off HTTPS token supplied** → injected via the `0700`
  askpass path and removed in `finally`; on success `projects.repo_url` stores
  the **plain** URL (token never persisted); a still-failing auth → `HTTPS_AUTH`
  `PRECONDITION`.
- **(Implemented, ADR-093) `/remotes` add/set-url with an invalid url or name** →
  `PRECONDITION` (HTTP 409) from `validateUrl` / `remoteNameSchema`; a
  non-admin/owner caller → `UNAUTHORIZED` (HTTP 403); push/fetch auth failure is
  an **advisory** (no DB write, nothing to roll back).

## Implemented: managed-worktree commit provenance (ADR-134)

**Status: Implemented.** Every MAIster-created worktree receives provenance
independently of the host Git identity. The creator first enables
`extensions.worktreeConfig=true`, then writes worktree-scoped
`core.hooksPath` and `commit.template`; the shared repository config is never
used as a leaking per-run marker.

```mermaid
flowchart LR
    Add["git worktree add"] --> Config["enable worktree config"]
    Config --> Metadata["atomic .maister-managed/provenance"]
    Metadata --> Hook["prepare-commit-msg hook"]
    Template["commit template"] --> Hook
    Hook --> Commit["commit with Maister trailers"]
```

The portable `/bin/sh` hook fills missing expected trailers, preserves existing
author identity, rejects a conflicting `Maister-Run-Id`, and avoids duplicate
trailers. Task and Flow are omitted when not truthful and an unexpected Task or
Flow trailer in taskless metadata aborts the commit; Run ID remains enough
for attribution. It covers ordinary, `-m`, amend, and `--no-verify` commits.
Platform-mediated snapshots, squash/rebase output, and non-FF merges explicitly
preserve or compose equivalent trailers because Git's default merge message has
none. A hook/config installation failure compensates a newly created worktree
and returns a typed `MaisterError`; a silently unstamped managed worktree is not
valid. This is provenance, not an AI author-identity claim.

Pre-cutover worktrees with no managed provenance directory remain promotable so
the feature does not change their delivery policy. They cannot use trailer
recovery, while a recognizable managed directory with missing or malformed
metadata fails closed.

## Provider evidence for Flow waits (Implemented)

Select approved GitHub check runs and commit statuses, GitLab pipeline source and Gitea contexts for the published head. Match declared check labels exactly, including spaces and punctuation. Use all required checks from the current attempt across pages. Failure precedes cancellation. Success requires every required trusted result. Missing pages, unknown or revoked outcomes and newer pending attempts remain pending and can invalidate prior green proof for promotion.

See [the governing contract](waits.md).

## Linked artifacts

- ADRs: [ADR-025 Project repo onboarding](../decisions.md#adr-025-project-repo-onboarding--url-clone-or-local-path-host-credential-auth-configurable-roots),
  [ADR-049 PR promotion via a hybrid provider `PrAdapter`](../decisions.md#adr-049-pr-promotion-via-a-hybrid-provider-pradapter-credential-model-b-reverses-the-gh-is-never-invoked-invariant)
  (Implemented),
  [ADR-093 Project onboarding — optional `maister.yaml`, host-ambient git auth, onboarding modes, advisory clone reasons](../decisions.md#adr-093-project-onboarding--optional-maisteryaml-host-ambient-git-auth-onboarding-modes-advisory-clone-reasons)
  (Implemented),
  [ADR-140 PR lifecycle tracking](../decisions.md#adr-140-pr-lifecycle-tracking)
  (Implemented),
  [ADR-141 Branch sync with AI conflict resolver and reopen](../decisions.md#adr-141-branch-sync-with-ai-conflict-resolver-and-reopen)
  (Implemented),
  [ADR-257 Cross-run existing-branch continuation authority](../decisions/adr-257.md)
  (Implemented; see [`cross-run-branch-continuation.md`](cross-run-branch-continuation.md) for update-existing-only `expectedPriorHead` leases and original PR identity verification).
- Clone-failure `{ reason, detail }` shape + UI contract:
  [`../error-taxonomy.md`](../error-taxonomy.md).
- Screens (Implemented, ADR-093): [`../screens/projects/add-project.md`](../screens/projects/add-project.md)
  (classified clone remediation), [`../screens/projects/project-settings-git.md`](../screens/projects/project-settings-git.md)
  (remotes management).
- Deployment (host credentials, `known_hosts` seeding):
  [`../deployment.md`](../deployment.md).
- Related domains: [`projects.md`](projects.md),
  [`instance-config.md`](instance-config.md) (gh/glab + Gitea-API token status),
  [`workspaces.md`](workspaces.md) (promotion service that drives push + PR),
  [`workbench-lifecycle.md`](workbench-lifecycle.md) (snapshot, export, and
  handoff operations), and [`branch-sync.md`](branch-sync.md) (PR-state reads,
  sync push, resolver-backed `ai_rebase_merge`).
- Consumers (ADR-181): [`workbench-git.md`](workbench-git.md) —
  refspec publish `internal:public` with an explicit-SHA lease, PR open with
  `draft`, PR finalize outside promotion.
- Source: `web/lib/repo-source.ts`; **(Implemented)** `web/lib/worktree.ts`
  (facade) + `web/lib/worktree/*` (`remotes.ts`: `pushBranch`, `listRemotes`,
  `remoteBranchHead`; `branches.ts`: `headCommit`, `localBranchHead`,
  `createBranchAtHead`, branch collision helpers),
  `web/lib/runs/pr-adapter.ts`; **(Implemented, ADR-093)** `web/lib/repo-source.ts`
  (`classifyGitError`, token/askpass clone, `detectGhAuth`),
  `web/lib/git-remotes.ts`, `web/app/api/projects/[slug]/remotes/route.ts`;
  **(Implemented, ADR-140)** `web/lib/runs/pr-adapter.ts` (`getPrState`);
  **(Implemented, ADR-141)** `web/lib/runs/sync-target.ts`,
  `web/lib/runs/promote.ts` (facade) + `web/lib/runs/promote/*` (`ai_rebase_merge`).
