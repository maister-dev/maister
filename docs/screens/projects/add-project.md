# Add project

- **Type:** screen (admin).
- **Status:** Implemented (local modes under [ADR-093](../../decisions.md#adr-093-project-onboarding--optional-maisteryaml-host-ambient-git-auth-onboarding-modes-advisory-clone-reasons); remote mode under [ADR-246](../../decisions/adr-246.md)).
- **Route:** `/projects/new` (global admin only) and `/projects/new/consent/{intentId}` (named personal host owner).
- **Source:** `web/app/(app)/projects/new/page.tsx`, `web/components/projects/new-project-form.tsx`, `web/components/projects/remote-registration.tsx`.

Remote creation requires an eligible execution host and an approved source. The [registration contract](../../system-analytics/remote-project-source.md#authority-and-lifetime) governs confirmation and recovery.

## JTBD

When I am onboarding a repository, I want to pick how the project enters MAIster
(clone a URL, register an existing local repo, start an empty one or inspect a source on a selected host), see the
project name and task key that will be used before I commit, and get a precise,
fixable message if a clone fails — so I can register the project in one pass
without a pre-existing `maister.yaml` or a guess-and-retry loop.

## Roles & capabilities

| Role | Access |
| --- | --- |
| Global admin | Full access — the form and `POST /api/projects` (`requireGlobalRole("admin")`). |
| Named personal host owner | Review, grant or revoke inspection at `/projects/new/consent/{intentId}`. No project membership is required. |
| Other users | No registration access. A consent link alone grants no authority. |

## Navigation

- **Entry:** the "Add project" button on `/projects` (admin) and the
  [left rail](../chrome/left-rail.md) projects section.
- **Exit:** a successful local registration lands on the new project board
  (`/projects/{slug}`) with validated source configuration or in-memory defaults. Missing-manifest
  registration creates no file. The registration receipt links to declared
  dependencies and another registration. A new Git repository displays the
  initial-commit guidance; a repository without a remote displays the promotion
  guidance. A malformed dependency member appears as a failed installation in
  Packages. Settings → Git offers a separate reviewed save.

```mermaid
flowchart TD
    Mode["Local mode selector"]
    Mode --> Clone["Clone from URL — repoUrl (+ optional token)"]
    Mode --> Existing["Existing local repo — absolute path"]
    Mode --> New["New empty project — name or absolute path"]
    Clone --> Submit["POST /api/projects"]
    Existing --> Submit
    New --> Submit
    Submit -->|201| Board["Project board /projects/SLUG"]
    Submit -->|409 clone PRECONDITION| Remediate["Classified remediation + git-output block"]
    Remediate --> Clone
```

## Remote host

Choose an enrolled machine and its approved Git address. The remote form has no Web path or token field. Personal machines require the owner to review the administrator’s name and email, machine label and ID, store, locator, scope, revision and local expiry. The owner can decline before granting or revoke permission afterwards. A closed link shows the outcome only to the current owner. Only the initiating administrator can review the resulting branch, commit and optional manifest name.

Choose import or supply a name for defaults. Review the slug and task key, then confirm. The page automatically updates while awaiting consent or inspection and announces changes through a persistent status region. Reload `/projects/new?registration={intentId}` or use **Refresh status** after disconnection. When an action removes the focused control, focus moves to the new status. A fresh inspection invalidates the previous revision and requires new personal consent. The original 15-minute deadline remains in effect. Cancelling after commitment keeps the project.

The registration receipt links to the project by slug and shows the current binding state. For a personal machine, open Members to add its owner. The owner offers the host from personal settings. Project settings handles approval for both shared machines and offered personal machines. Setup waits for the host to acknowledge the binding.

## Local layout & regions

- **Mode selector** (segmented control) — `clone | existing | new`,
  switching which fields show. `clone`/`existing` are inferred server-side when
  `mode` is omitted; `new` is always explicit (never inferred from a typo).
- **Location field** — relabeled "Local path or clone folder". For `clone` it
  overrides the on-disk folder name; for `existing` it is the absolute repo path;
  for `new` it is the directory to create (a bare name under `MAISTER_REPOS_ROOT`,
  or an absolute path that must not exist).
- **Git URL** (`clone` only) — the `repoUrl`. A URL containing inline
  credentials shows a nudge toward the token field.
- **Token** (`clone`, http(s) only) — optional one-off HTTPS
  credential (`type="password"`, `autoComplete="off"`); sent as `token`, injected
  via askpass for the single clone, never persisted.
- **Project name** — explicit name, live-prefilled from the URL
  until edited; authoritative only when the repo has no `maister.yaml`.
- **Task key** — live-prefilled from the name/URL until edited; sent and wins
  server-side. An invalid derivation prefills empty rather than an invalid key.
- **Clone-error region** — on a clone `PRECONDITION`, a
  reason-specific remediation (`SSH_AUTH` leads with `ssh-add`; `HTTPS_AUTH` on
  `github.com` surfaces the `gh` / token / SSH fork) plus a collapsible "git
  output" block showing the redacted `detail`.

Registration fields use the shared labeled controls. A Git URL with embedded credentials raises a non-blocking alert. The task key field associates the format error with its input, and clone failures still move focus to the remediation alert.

## Local states

```mermaid
stateDiagram-v2
    [*] --> Editing: form open
    Editing --> Submitting: submit
    Submitting --> Registered: 201 (redirect to board)
    Submitting --> CloneError: 409 PRECONDITION + reason/detail
    Submitting --> ConfigError: 422 CONFIG (present-but-invalid manifest)
    Submitting --> Conflict: 409 CONFLICT (slug/repo/taskKey)
    CloneError --> Editing: fix auth / URL, retry
    ConfigError --> Editing
    Conflict --> Editing
```

## Local data & APIs

- Mutation: `POST /api/projects` — body gains `name?` / `mode?` / `token?`; the
  clone-failure `409` body gains advisory `reason?` / `detail?` (code stays
  `PRECONDITION`). See [`../../api/web.openapi.yaml`](../../api/web.openapi.yaml).
- Client-only prefill derives the name + task key from the URL; the server still
  validates and uses explicit values to initialize a missing manifest. Behavior
  (manifest bootstrap and the three modes):
  [`../../system-analytics/projects.md`](../../system-analytics/projects.md).
  Clone-error classification + token / `gh` / SSH paths:
  [`../../system-analytics/git-integration.md`](../../system-analytics/git-integration.md).

## i18n

`projects` (mode labels, location/name/token/task-key labels + hints, per-reason
clone-error messages, `gh` login hint, submit/sub copy).

## Linked artifacts

- ADR: [#adr-093](../../decisions.md#adr-093-project-onboarding--optional-maisteryaml-host-ambient-git-auth-onboarding-modes-advisory-clone-reasons),
  [#adr-025](../../decisions.md#adr-025-project-repo-onboarding--url-clone-or-local-path-host-credential-auth-configurable-roots).
- Behavior: [`../../system-analytics/projects.md`](../../system-analytics/projects.md),
  [`../../system-analytics/git-integration.md`](../../system-analytics/git-integration.md).
- Source: `web/components/projects/new-project-form.tsx`,
  `web/components/projects/remote-registration.tsx`, `web/app/api/projects/route.ts`, `web/lib/repo-source.ts` and `web/lib/remote-registration.ts`.
