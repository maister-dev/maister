---
title: "Assemble packages with public skills and MCPs"
description: "Build a Flow package quickly in Flow Studio by importing skills from skills.sh or GitHub and servers from the official MCP Registry, then approve and scope them safely."
---

Flow Studio lets you assemble a reusable package in minutes without hand-writing boilerplate. You create a local package, import reviewed skills and MCP server definitions from public catalogs, set session sharing rules, cut a pinned version, and attach it to one or more projects.

## Prerequisites

- Editor access to **Flow Studio → Local** (`/studio/local`).
- Outbound network access from the MAIster web server to the public catalogs you query (`skills.sh`, GitHub repos listed in `MAISTER_STUDIO_CATALOG_REPOS`, or `registry.modelcontextprotocol.io`).
- For public npm stdio MCP servers, administrator access to the assigned execution host's environment (`MAISTER_MCP_ALLOWED_DIGESTS`).

## 1. Create a local package

1. Open **Flow Studio → Local** and choose **New local package** (or fork an installed package from **Flow Studio → Packages**).
2. Name the package and open its editor. You can add Flows visually, upload folders or `.zip`/`.tar.gz` archives via **Import**, or pull ready-made skills and MCP servers from public catalogs.

## 2. Import skills and MCP servers from public catalogs

Open the **Skills** or **MCPs** tab inside your local package and choose **Add from catalog**.

![Flow Studio package editor with Add from catalog open showing live MCP Registry search results](/assets/screens/en/studio-catalog-import.png)

Supported public sources:

| Resource | Public sources | What MAIster verifies before apply |
| --- | --- | --- |
| **Skills** | `skills.sh` and operator-approved GitHub repos (`MAISTER_STUDIO_CATALOG_REPOS`, defaulting to Anthropic skills and Vercel agent skills) | Exact Git commit SHA, `SKILL.md` identity, file count and size caps (200 files, 512 KiB/file, 2 MiB total), license notices, unified file diff |
| **MCP servers** | Official MCP Registry (`registry.modelcontextprotocol.io`) — public Streamable HTTP servers and exact-version npm stdio packages | Exact package name and version, transport, compatible runner adapters, required `env:NAME` / header slots, and SHA-256 **Runtime approval digest** (`artifactDigest`) |

You can search by name or paste a direct link to an approved source. Always click **Preview** first, inspect the diff, notices, and compatible harnesses, and then choose **Apply to draft**. Later, use **Update from source** to pull a newer pinned commit or registry version through the same review screen.

Secrets never enter the package. Imported MCP entries store only environment-variable references (`env:NAME`) or header placeholders.

## 3. Set capability sharing scope

Package resources follow explicit delivery boundaries so sessions receive only what they need:

- **Skills** — **Share skills with all project Flows** is enabled by default for new package releases. Shared skills load automatically into Flows and Scratch sessions on projects that attach the package. If several packages share a skill with the same name, [specify its package in the prompt](/reference/flow-manifest#refer-to-a-skill).
- **MCP servers** — **Share this MCP across project sessions** is disabled by default. Each package MCP stays scoped to its owning package Flows and agents until you explicitly share it project-wide (or override it in the Project MCP Hub).

> **Retired per-node skill lists** — New Flows and new package cuts no longer declare per-node `settings.skills` or `enforcement.skills` lists. Manage skill availability at the package level (shared skills and package agent profiles). Older pinned revisions that already declare node skill lists continue to run without changes.

## 4. Cut, trust, approve, and bind (the 4-step chain)

Taking an imported npm stdio or HTTP MCP from a Studio draft to a live Run follows four explicit gates:

1. **Review & apply in Flow Studio** — Preview the commit/diff or registry entry and apply it to your local package draft.
2. **Cut version & trust package** — Click **Cut version** to freeze an immutable revision, attach it to a project (**Project → Packages**), and grant package trust (logic trust, plus executable trust if the package ships `setup.sh` or stdio MCP commands).
3. **Approve npm stdio digest on the assigned supervisor** — Copy the SHA-256 **Runtime approval digest** shown in Studio and add it to `MAISTER_MCP_ALLOWED_DIGESTS` on every execution host allowed to run that project. Provide any required runtime secrets via `env:MAISTER_MCP_SECRET_<NAME>` on that host. See [Prepare the selected MCP servers](/operations/execution-hosts#prepare-the-selected-mcp-servers).
4. **Bind & test in the Project MCP Hub** — Open **Project → MCPs** (`/projects/<slug>?tab=mcps`), verify bindings, adjust project overrides if needed, and click **Test connection**.

![Project MCPs tab showing bound MCP requirements, configure controls, and Test connection](/assets/screens/en/project-mcps.png)

## Failure signals

- **Catalog search returns no results or errors** — Check outbound network access from the web server and confirm the repository is listed in `MAISTER_STUDIO_CATALOG_REPOS`.
- **Cut version blocked with retired node skill error** — Remove `settings.skills` / `enforcement.skills` from edited Flow nodes and rely on package-level skill sharing instead.
- **Run refused at launch with unapproved MCP digest** — The assigned supervisor does not list the MCP's SHA-256 `artifactDigest` in `MAISTER_MCP_ALLOWED_DIGESTS`, or the host's `env:MAISTER_MCP_SECRET_*` variable is missing.
- **Runner incompatible with MCP transport** — Check the compatible adapters badge in Studio preview (for example, Codex does not support legacy `sse` transport; prefer Streamable HTTP or stdio).

## Related guides

- [Flow Studio and packages](/studio/flow-studio-and-packages)
- [MCP servers and secrets](/administration/mcp-and-secrets)
- [Package sources and versions](/guides/package-sources-and-versions)
- [Execution hosts](/operations/execution-hosts)
