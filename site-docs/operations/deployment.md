---
title: "Single-host deployment"
description: "Deploy MAIster on a Linux host with systemd, a local execution supervisor, Postgres, and a TLS reverse proxy."
---

This guide deploys the web service, the supervisor, and Postgres on one Linux
host. The web service and supervisor run under an unprivileged service account,
and a TLS reverse proxy exposes the web port to clients. To configure a remote
supervisor on a private endpoint, see
[Execution hosts](/operations/execution-hosts).

## Topology

```text
client → TLS proxy → web :3000 → supervisor :7777
                         │              │
                         └→ Postgres    └→ agent adapters + git worktrees
```

Bind the supervisor and Postgres to loopback. Keep both ports off the public
network.

## Host requirements

- Modern Linux with systemd
- Node.js 24, pnpm, git, and Docker
- Dedicated unprivileged service account
- Persistent directories for the repository checkout, managed Git repositories,
  runtime state, and agent credentials
- Git provider authentication for any enabled `pull_request` promotion mode

## Build and database

```bash
pnpm install --frozen-lockfile
docker compose up -d postgres
pnpm --filter maister-web db:migrate
pnpm --filter maister-web db:migrate:brain
pnpm --filter maister-web build
```

The web build also compiles the internal MCP facade used by agents.

Run the supervisor and the web application as separate systemd services under
the same trusted service account. Set a strong `AUTH_SECRET`, a production
`DB_URL`, and the supervisor URL in the service environment.

## Reverse proxy

Terminate TLS at nginx, Caddy, or an equivalent proxy. Preserve streaming for
Server-Sent Events (SSE) and forward the original host and protocol headers.
Route traffic to the web port (`3000`) and keep port `7777` private.

## Upgrades

Pin the source commit or image tag before upgrading. Wait for active Runs to
finish, then stop both services. Capture Postgres, the supervisor's durable
state, its runtime data, and retained worktrees in one consistent backup set.

Install dependencies with `--frozen-lockfile`, run both migration commands
(`db:migrate` and `db:migrate:brain`), and run `pnpm --filter maister-web build`.
Start the supervisor before the web service. On each execution host, verify the
deployed MCP facade with:

```bash
pnpm --filter @maister/mcp verify:stdio-contract
```

Confirm adapter readiness and run a non-critical smoke Run before restoring
normal traffic.

## Activate the agent memory vault

Apply the main database migrations first. During a maintenance window, drain
running agents and stop every service that can write legacy memory files. Back
up Postgres and the runtime directory together.

From the repository checkout, run these commands with the web service's database
configuration, `MAISTER_RUNTIME_ROOT` pointing to the original runtime
directory, and `ADMIN_ID` set to an active global administrator's user ID:

```bash
pnpm --filter maister-web agent-memory:import
pnpm --filter maister-web agent-memory:import --import --actor-user-id "$ADMIN_ID"
pnpm --filter maister-web agent-memory:import --activate --actor-user-id "$ADMIN_ID"
```

The first command prints the inventory preview. Resolve any unresolved owners or
changed files before running activation. Activation verifies the imported files
and switches memory writes to Postgres.

Start the upgraded services, open an imported note on the agent's **Memory**
tab, and confirm you can read it and save an edit. Keep the original files until
that check passes. To return to a pre-vault release, restore the matching
database and runtime backups together so notes match the backup timestamp.
