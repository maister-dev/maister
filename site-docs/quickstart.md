---
title: "Quickstart"
description: "Install MAIster on one server, sign in, connect a repository, and run your first task."
---

Follow these steps to run MAIster from source on a single machine. Postgres
runs in Docker, while the web app and the background execution service (the
supervisor) run on the host OS so they can launch coding agent CLIs and work
with local Git repositories.

## Prerequisites

- Node.js 24
- pnpm
- Git with worktree support
- Docker with Compose
- A local Git repository you want to connect
- At least one coding agent available on the machine: Codex, Claude Code,
  OpenCode, Gemini CLI, MiMo, or Antigravity CLI (`agy`)
- Linux or macOS. On Windows, run all steps inside WSL2 (Ubuntu) with Docker
  Desktop WSL integration turned on. Workflows execute shell steps through bash
  and package installs create symlinks, so native Windows is not supported.

## 1. Install MAIster

Run one command to clone the repository into `./maister`, install dependencies,
create environment files with a generated `AUTH_SECRET`, start Postgres in
Docker, apply database migrations, and build the MCP facade:

```bash
curl -fsSL https://imaister.dev/quickstart.sh | bash
```

You can inspect the script at
[`scripts/quickstart.sh`](https://github.com/maister-dev/maister/blob/master/scripts/quickstart.sh).
It leaves existing environment files untouched, so re-running it is safe. To
use an existing Postgres instance instead, export `DB_URL` before running the
command; that database must have the `pgvector` extension enabled.

To run the same setup by hand:

```bash
git clone https://github.com/maister-dev/maister.git
cd maister
pnpm install --frozen-lockfile
cp .env.example .env
cp web/.env.sample web/.env.local
cp supervisor/.env.sample supervisor/.env
```

Set a strong `AUTH_SECRET` in `web/.env.local` (generate one with
`openssl rand -base64 33`). Keep model provider tokens and agent credentials on
the host machine; do not put them into a project manifest.

## 2. Sign in to a coding agent

MAIster needs at least one authenticated coding agent on the supervisor machine
before it can run a workflow. `pnpm install` bundles the Claude and Codex ACP
adapters. For Codex, sign in with:

```bash
pnpm --filter @maister/supervisor exec codex-acp login
```

For Claude Code, OpenCode, Gemini CLI, MiMo, or Antigravity CLI (`agy`), complete the agent's own login
under the same OS user account that runs the supervisor (`agy acp --login` for `agy`). Make sure the
`gemini`, `opencode`, `mimo`, and `agy` binaries are on that account's `PATH`. If you
prefer API keys over interactive login, pass provider secrets through
environment variables on the host; keep secrets out of project files.

## 3. Start Postgres and prepare the database

The quickstart script runs these steps for you. If you installed by hand, run:

```bash
docker compose up -d --wait postgres
pnpm --filter maister-web db:migrate
pnpm --filter maister-web db:migrate:brain
pnpm --filter @maister/mcp build
```

The Brain migration requires the `pgvector`-enabled Postgres image from the
repository's Compose file. Running the migrations creates the initial
administrator account.

## 4. Start MAIster

Start the supervisor on port `7777` and the web app on port `3000` in one
terminal (each log line carries its service name):

```bash
pnpm dev
```

Or run them in two separate terminals:

```bash
pnpm --filter @maister/supervisor dev
```

```bash
pnpm --filter maister-web dev
```

Open `http://localhost:3000/login` and sign in with `admin@maister.local` and
password `maister-admin`. MAIster prompts you to set a new password on first
login.

## 5. Enable a coding agent profile

Open **Settings → ACP runners**, create a profile for the agent you signed in
to, and leave it disabled until diagnostics show **Ready**. Enable the profile
and, if you want, set it as the installation default. Wait until at least one
profile is enabled and **Ready** before launching your first task. See
[Configure ACP runners and models](/administration/runners-and-models) for
provider routes, environment references, and readiness checks.

## 6. Connect a repository

Open **Projects → Add project**, pick an existing local repository directory,
and submit the form. If the repository has no `maister.yaml` file, MAIster
applies safe defaults in memory without writing to your working tree. If an
existing `maister.yaml` has errors, MAIster rejects it without overwriting the
file.

## 7. Run your first session or task

You can start in familiar chat mode or run a structured workflow right away:

- **Dialogue mode (solo quickstart):** press `Cmd/Ctrl+K` (or open **Product**
  view in the top bar and click **New conversation**) to launch a
  [Scratch Run](/guides/solo-workflow-and-scratch-runs) in an isolated Git
  branch with any ready model and harness.
- **Managed Flow (team delivery):**
  1. Open the project board.
  2. Create a task with a clear goal and select a workflow (Flow).
  3. Click **Launch**.
  4. Watch the Run page until the workflow finishes or pauses for your input.
  5. Inspect the diff, check results, and readiness status before delivering the
     changes.

Both modes create an isolated Git working copy, record the exact runner and
workflow snapshot, and keep merging or opening a pull request as a separate
action you trigger yourself.

## Next steps

- Take the [application tour](/product-tour/application-map) or try
  [Product view and Spaces](/guides/product-workspace).
- Start solo with [Scratch Runs and your Personal Librarian](/guides/solo-workflow-and-scratch-runs).
- [Configure agent profiles and models](/administration/runners-and-models) (and mix harnesses across steps).
- [Assemble packages with public skills and MCPs](/studio/skills-and-mcp-catalog).
- [Add extra supervisor hosts](/operations/execution-hosts) for distributed execution.
- [Review changes, request rework, or take over locally](/guides/review-rework-and-takeover).
