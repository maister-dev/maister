# Project team

Installation-neutral standalone agents demonstrating direct task assignment,
dual-stem developer routing, verified private-vault learning, non-code design
review, read-only operational monitoring, and GitHub review collection.

- **Supported engine floor:** MAIster `>= 3.19.0` (`compat.engine_min: "3.19.0"`).
- **Zero mandatory automation:** declares `flows: []`, `mcps: []`, and no
  built-in schedules, webhooks, runner IDs, repositories, credentials, or
  delivery preferences. Every binding, runner/model override, schedule, and
  participation policy is configured per project in MAIster.

## Included definitions

| Agent ID | Kind | Workspace | Purpose |
| --- | --- | --- | --- |
| [`project-team:developer`](maister-agents/developer.md) | `code_delivery` | `worktree` | Scoped features, bug fixes, tests, localized refactors, and verified lessons (`@skill:verified-corrections`). |
| [`project-team:developer-complex`](maister-agents/developer-complex.md) | `code_delivery` | `worktree` | Architectural redesigns, multi-module migrations, concurrency/protocol invariants, and high-risk changes. |
| [`project-team:designer`](maister-agents/designer.md) | `code_delivery` | `repo_read` | UI/UX specs, interaction flows, and a11y critiques using non-code human acceptance (or explicit worktree implementation). |
| [`project-team:ops`](maister-agents/ops.md) | `operational` | `none` | Scheduled or manual read-only operational diagnostics via a project-bound `ops-telemetry` MCP; zero external writes or restarts. |
| [`project-team:github-feedback`](maister-agents/github-feedback.md) | `operational` | `none` | Read-only PR review/thread/comment collection via a project-bound `github-review` MCP (`platform_mcp: false`). |

Shared skill: [`capability/skills/verified-corrections/SKILL.md`](capability/skills/verified-corrections/SKILL.md).

## Manual and directly assigned usage

1. Install and trust `project-team` in MAIster, then attach the desired agents
   in **Project Settings → Agents**.
2. Choose a ready runner/model per attachment in project settings (for example,
   assign a fast implementation model to `developer` and a deeper reasoning
   model to `developer-complex`). Runner and model choices stay in project
   settings, never in package manifests or routing output.
3. Set each code-delivery attachment's **Task participation** to **Manual**
   (default for direct assignment) or **Automatic** (only after explicitly
   enabling automatic agent launch in Project Settings → Task Queue).
4. Assign a task without a Flow directly to `project-team:developer`,
   `project-team:developer-complex`, or `project-team:designer`, or run an
   agent manually as a helper session without transferring task ownership.

## Dual-stem routing (`developer` vs `developer-complex`)

Both `developer.md` and `developer-complex.md` declare distinct `route_when`
guidance. When a project uses a trusted qualifier (such as `core:triager`), the
qualifier discovers eligible attachments through `task_target_list` and selects
the matching package stem without emitting runner or model fields. Ambiguous
tasks remain in review for a human decision. Project operators can override
`route_when` per attachment without forking the package.

## Private memory, review approval, and conflict recovery

- Enable the Agent Memory Vault per attachment (recommended write policy:
  **Review**). Each attachment (`developer`, `developer-complex`, `designer`)
  keeps an isolated private vault separate from Project Brain and from other
  attachments.
- Before editing, developers search the vault (`memory_search`) and inspect
  relevant note revisions (`memory` `view`), verifying applicability against
  the current checkout.
- After verifying a fix with a failing-then-passing check, the agent proposes a
  note under `/memories/notes/<topic>.md` using strict CAS (`null` revision/hash
  on create; observed `ifRevisionId` and `ifHash` on edit; fresh request key on
  changed content). Under Review policy the prior approved head stays intact
  until a human approves the proposal.
- On CAS conflict (`409`), the agent re-reads the current revision, merges valid
  evidence, and retries with a new request key. Lessons move to Project Brain
  only through explicit human promotion with independent Brain permissions.

## Trigger prerequisites for read-only operational roles

- **`project-team:github-feedback`:** Set `github_repository` (`OWNER/REPO`)
  and bind `github-review` to a trusted, read-only GitHub MCP scoped to that
  repository. Launch manually with a PR number and full expected head SHA.
- **`project-team:ops`:** Bind `ops-telemetry` to a trusted, read-only
  telemetry or stand diagnostic MCP and optionally configure a cron schedule in
  project settings. Missing or revoked bindings refuse cleanly with an
  actionable diagnostic; no writes or restarts are permitted.

## Optional existing-PR continuation journey (MAIster ADR-257)

When a reviewed task already has an open PR on an approved remote branch and a
human returns it for corrections:

1. Use **Return for corrections** on the reviewed Run (or collect review
   findings first with `github-feedback` and include verified finding IDs).
2. Enable existing-branch continuation when creating the successor Run so
   MAIster freezes the four-ref witness (preparation ref@SHA, unique local
   working ref, expected remote head, and protected integration target plus
   original PR identity).
3. Inspect the diff, verification results, and original PR link in the
   **Workbench Git** panel. If the remote branch moved or the PR closed,
   MAIster refuses automatic rewrite and surfaces conflict inspection.
4. Explicitly confirm the existing-branch update in the Git panel to advance
   the original PR branch with an exact `expectedPriorHead` lease and zero
   duplicate PRs.
