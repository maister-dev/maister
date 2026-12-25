# Contributing to MAIster

Thank you for helping improve MAIster. Contributions can be code,
documentation, bug reports, design feedback, or reproducible operating
experience.

By participating, you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
Report vulnerabilities through the private process in [SECURITY.md](SECURITY.md),
not through an issue, discussion, or pull request.

## Before opening an issue

1. Search [existing issues](https://github.com/maister-dev/maister/issues) and
   [discussions](https://github.com/maister-dev/maister/discussions).
2. Check the [public documentation](https://docs.imaister.dev) and the
   [engineering docs](docs/).
3. Reduce bug reports to the smallest reproducible case and remove source code,
   logs, credentials, paths, and other data you cannot publish.

Use a discussion for open-ended design questions. Use an issue when there is a
concrete problem or proposed outcome.

## Development setup

MAIster is a pnpm monorepo. It requires Node 24, pnpm, Git, Docker, PostgreSQL
16, and a supported Agent Client Protocol (ACP) adapter for live agent runs.

```bash
git clone https://github.com/maister-dev/maister.git
cd maister
pnpm install --frozen-lockfile
cp .env.example .env
cp web/.env.sample web/.env.local
cp supervisor/.env.sample supervisor/.env
docker compose up -d postgres
```

Continue with [Getting Started](docs/getting-started.md) for migrations, seed
data, adapter setup, and the two development processes.

## Choose a change

- Keep each change focused on one problem.
- Discuss large product, architecture, schema, or protocol changes before
  implementation.
- Preserve the boundaries in `CLAUDE.md`, `AGENTS.md`, and the relevant nested
  instruction files.
- Distinguish implemented behavior from designed or deferred behavior in docs.
- Do not add secrets, private prompts, customer code, machine-specific paths,
  or personal email addresses to commits, fixtures, logs, or screenshots.

The `.ai-factory/` directory is part of the public engineering record. Plans and
reviews are welcome when they explain decisions, but they must meet the same
privacy standard as source code.

## Make the change

Create a branch, make the smallest coherent change, and use clear conventional
commit subjects such as `fix(web): ...`, `feat(supervisor): ...`, or
`docs: ...`.

Code changes should:

- use strict TypeScript and existing typed error contracts;
- keep agent processes in `supervisor/` and web-to-supervisor calls behind the
  existing HTTP/SSE boundary;
- preserve atomic writes for runtime artifacts;
- include EN and RU copy together for user-visible text;
- add only the minimum integration, end-to-end, or smoke coverage needed for
  the behavior.

Documentation changes should link to one source of truth instead of duplicating
large explanations across README, `docs/`, and `site-docs/`.

## Validate

Run the checks that cover the files you changed. Common commands are:

```bash
pnpm validate:docs
pnpm site-docs:validate
pnpm --filter @maister/site typecheck
pnpm --filter maister-web typecheck
pnpm --filter @maister/supervisor typecheck
pnpm --filter @maister/mcp typecheck
```

For behavior changes, also run the relevant package tests. Integration and E2E
tests require Docker; see [Getting Started](docs/getting-started.md) for their
environment and exact commands. Do not hide a failing check. Explain a known,
pre-existing failure and provide evidence that the change did not introduce it.

For a shared VPS, use the opt-in [worker limit and sequential validation
recipe](docs/system-analytics/test-infrastructure.md#validation-on-a-shared-host).
The default local worker settings are unchanged. Run the mandatory External
owner with `pnpm --filter maister-web test:integration:external` alongside A/B,
isolation, preflight and the remainder. Serialize Web production builds in
one checkout. Use `pnpm --filter maister-web test:integration <file> -t <title>`
for a focused check. Keep explicit filters out of acceptance commands.

Check suite ownership with `pnpm --silent test:inventory` and requirement
references with `pnpm validate:requirements`. For selector changes, run
`pnpm test:stage-ab-lane` and `pnpm test:external-collection`. Verify the
actual reports from the affected lanes before accepting a change.
Match the [CI attempt diagnostics](docs/system-analytics/test-infrastructure.md#ci-attempt-diagnostics)
to the job, shard, source revision and attempt of each A/B, External
(integration and Chromium) or Web remainder report.
For an offline Web A/B projection, supply all three matching summaries to
`node scripts/compare-web-shards.mjs part1.json part2.json part3.json`.
The command leaves shard membership unchanged.
Run the labelled Web partition with `pnpm --filter maister-web test:integration:remainder`.

Run the full Supervisor integration suite with
`pnpm --filter @maister/supervisor test:integration`. It inventories every
integration file and uses the existing invocation runner to own processes,
cleanup, and the complete test report. This command accepts no arguments.
For a focused technical check, use
`pnpm --filter @maister/supervisor exec vitest run --project integration <file>`;
a focused check does not qualify the full suite.

For concurrent E2E invocations in separate checkouts, choose free `E2E_PORT`
and `E2E_SUPERVISOR_PORT` values. Execution A/B uses a dedicated pair,
`E2E_AB_WEB_PORT` and `E2E_AB_SUPERVISOR_PORT` (3102 and 7797 by default).
Studio and live profiles use `E2E_LIVE_WEB_PORT` and
`MAISTER_SUPERVISOR_PORT` (3101 and 7777). Librarian needs four distinct
ports. Set `E2E_LIBRARIAN_WEB_PORT`, `E2E_LIBRARIAN_WEB_CONTROL_PORT`,
`E2E_LIBRARIAN_SUPERVISOR_PORT` and `E2E_LIBRARIAN_SUPERVISOR_CONTROL_PORT`
(defaults 3103, 3104, 7798 and 7799 respectively).

The existing E2E wrapper owns its Postgres
container and places seeded fixture files under its invocation's test-worktree
root, so independent invocations do not overwrite each other's Flow fixtures.

Production test fixtures allocate a fresh port again on a confirmed
`EADDRINUSE` startup race, after the failed owned process group has retired.
Automatic allocation is bounded to three starts and logs each retry; other
startup errors fail immediately. An explicitly supplied port is never silently
reassigned.

## AI-assisted contributions

AI assistance is welcome, but the contributor remains responsible for every
submitted line. In the pull request:

- disclose material AI assistance;
- describe the human verification performed;
- remove fabricated claims, irrelevant generated files, private context, and
  prompt transcripts;
- confirm that licenses and attribution permit any generated or adapted
  material.

## Open a pull request

A useful pull request includes:

- the problem and intended outcome;
- a focused description of the change;
- exact validation commands and results;
- documentation and migration impact;
- security, compatibility, and rollback considerations;
- screenshots only when they materially explain a UI change and contain no
  private information.

Maintainers may ask for a smaller scope, additional evidence, or a design note
before merging. Review comments should focus on the contribution and remain
constructive.

## License

By contributing, you agree that your contribution is licensed under the
project's [MIT License](LICENSE).
