---
title: "Package sources and versions"
description: "Register a Flow package repository, install tagged versions, trust and attach them, upgrade or roll back per project, and iterate on a local fork."
---

A package source is a Git repository, or a directory on the MAIster server, that MAIster scans for Flow packages. Projects never run a package from a moving branch head: each project pins one installed version, and every Run records the exact revision it started with. Follow the workflow below to move from your own repository to a project pin and back.

## Prerequisites

- Global administrator role to register sources, install revisions, and grant trust.
- Project administrator rights to attach, upgrade, roll back, or detach packages in a project.
- For a Git source: the MAIster server clones the repository with its own credentials (an SSH key, a Git credential helper, or an authenticated `gh` or `glab`). MAIster never prompts for repository credentials in the UI.
- For publishing a fork back as a pull request: the provider CLI (`gh` or `glab`) and a server token such as `GH_TOKEN` or `GITLAB_TOKEN` in the web process environment. Without them, MAIster pushes the branch and gives you a compare link.

## Lay out a package repository

MAIster discovers packages by scanning `packages/*/maister-package.yaml` on the source's default branch. Keep each package directory self-contained:

```text
packages/
  my-flows/
    maister-package.yaml      # package manifest
    flows/feature/flow.yaml   # one directory per Flow
    flows/bugfix/flow.yaml
    capability/               # optional skills/ and agents/ bundle
    schemas/                  # optional JSON schemas for forms and results
    README.md
```

A minimal manifest:

```yaml
schemaVersion: 1
name: my-flows
metadata:
  title: "My delivery flows"
  summary: "Feature and bugfix Flows for our repositories."
flows:
  - { id: my-feature, path: flows/feature }
  - { id: my-bugfix, path: flows/bugfix }
capabilities: []
mcps: []
restrictions: []
```

Installation fails if any of these rules break:

- `name` sets the package name; version tags start with it.
- Every `flows[].id` matches the `name` inside that Flow's `flow.yaml`.
- All paths are relative and stay inside the package directory.
- MCP templates in `mcps[]` contain `env:NAME` references and never secret values.
- The manifest omits a version field; the Git tag is the sole version.

One repository can hold many packages, matching the layout of the built-in `maister-plugins` repository. MAIster discovers a repository with one manifest at its root only when you register it as a local directory source. Read the [Flow manifest reference](/reference/flow-manifest) for the `flow.yaml` format.

## Version with Git tags

- Tag each release `<name>/vX.Y.Z`, such as `my-flows/v1.0.0`. Packages in the same repository tag and release on their own schedules.
- MAIster reads manifests from the default branch, so merge a package there for discovery. Tags determine which versions can install.
- Installing resolves the tag to a commit SHA. Installed revisions are immutable: moving or deleting the tag later leaves installed revisions intact, and every Run keeps the revision it started with.
- A Flow declares its minimum engine version in `compat.engine_min`. Revisions outside the server's engine range stay readable for inspection, while MAIster blocks enabling or launching them.

Release a version:

```bash
git tag my-flows/v1.1.0
git push origin my-flows/v1.1.0
```

Refresh the source in MAIster so the new version appears.

## Register the source

1. Open **Settings → Package sources** (also reachable from **Flow Studio → Sources**).
2. Choose **Add package source**.
3. Complete the form:

   | Field | Value |
   | --- | --- |
   | **Source kind** | `git` for a repository, `local` for a directory on the MAIster server |
   | Source | The clone URL the server can reach (HTTPS or SSH), or the absolute directory path for a local source |
   | **Publish base branch** | Optional. Branch that pull requests from published forks target. Leave blank to use the remote default branch |
   | Note | Optional free text |
   | **Enabled** | MAIster skips disabled sources during refresh and installation |

4. Choose **Refresh**. MAIster lists repository tags and scans `packages/*` on the default branch. Discovered packages appear under the source with their installable versions.

At web startup, MAIster refreshes any source whose snapshot is older than `MAISTER_PACKAGE_DISCOVERY_STALE_HOURS` (24 hours by default). Refresh by hand after pushing a new tag.

MAIster registers `https://github.com/maister-dev/maister-plugins` on first start and marks it **Built-in**; you can disable or delete it. `MAISTER_DEFAULT_PACKAGE_SOURCES` sets which sources register at startup; an empty value registers none.

### Local directory sources

A `local` source points to an absolute path on the MAIster server holding either `maister-package.yaml` at its root or a `packages/*` layout. It uses no tags: MAIster computes a content digest as the version, shown as `local-<digest>`. **Refresh** rescans the directory and marks attachments whose contents changed as having an update available. Local sources carry policy trust because only a global administrator can register them. Use a local source for fast iteration on a working checkout; use a Git source and tags for anything shared.

## Install a version

1. In the source's package list, pick a version and choose **install**.
2. MAIster clones the tag, validates the package manifest and every member Flow, records the resolved commit, and stores the bundle. Nothing from the package executes during install: `setup.sh` and MCP commands run only after trust approval.
3. The revision appears under **Installed package revisions**. One tag installs once and serves every project that attaches it.

Failure signals:

- Manifest error (invalid schema, a Flow `id` that mismatches its `flow.yaml` `name`, an unsafe path, or a bad `env:` reference): nothing installs. Fix the package and push a new tag.
- Clone failure: verify the URL, server credentials, and that the tag exists on the remote.
- Engine incompatibility: MAIster stores the revision for inspection without allowing enablement or launch. Publish a version whose engine range covers this MAIster instance.

## Trust a revision

Trust has two parts. Logic trust governs whether a revision's Flows may launch. Executable trust governs whether its `setup.sh` scripts and MCP commands may run on the server.

| State | Meaning |
| --- | --- |
| **Untrusted** | Default for any Git source. MAIster refuses launches, `setup.sh`, and MCP commands from the revision. |
| **Trusted by policy** | Logic trust granted by policy for local sources, Studio cuts, and Git sources whose URL starts with a prefix listed in `MAISTER_TRUSTED_FLOW_SOURCE_PREFIXES`. Package members follow the trust policy of their installed revision. |
| **Trusted** | Confirmed by a global administrator in **Trust review**. |

To trust a revision, open **Trust review**, inspect its full inventory (Flows, agents, skills, MCP templates, scripts, and `setup.sh`), and confirm. The dialog shows how many projects use the revision. MAIster saves the decision for that exact revision and runs required setup for current project attachments. If no project attaches it yet, setup runs upon attachment. If setup fails, open **Project → Packages** to inspect the affected member and retry after fixing the cause. An interrupted setup may ask for recovery confirmation. Other ready dependencies stay usable.

Trust applies to one revision at a time. Every new version needs its own review, even from the same source. Reserve `MAISTER_TRUSTED_FLOW_SOURCE_PREFIXES` for repositories you control.

For public npm `stdio` MCP servers imported through Flow Studio, package trust and supervisor execution approval are separate decisions: operators also approve the SHA-256 `artifactDigest` in `MAISTER_MCP_ALLOWED_DIGESTS` on every eligible execution host. See [Assemble packages with public skills and MCPs](/studio/skills-and-mcp-catalog) and [Prepare the selected MCP servers](/operations/execution-hosts#prepare-the-selected-mcp-servers).

## Attach to a project and pin

1. Open **Project → Packages** and choose **Attach**.
2. Pick the installed revision. The dialog lists its inventory: Flows, agents, skills, MCP requirements, restrictions, schemas, and scripts.
3. Confirm. MAIster adds the package's Flows and pin to project runtime. Run [Save project configuration to Git](/guides/save-project-configuration) when you want to commit this pin to `maister.yaml`:

   ```yaml
   packages:
     - id: my-flows
       source: https://github.com/example/maister-packages
       version: my-flows/v1.1.0
       path: packages/my-flows
   ```

4. Once trusted, choose **Enable** so new launches use this revision. Revisions trusted by policy enable right away.
5. Bind runner slots and MCP requirements in the project tabs before launching a task.

Each pin belongs to one project. Other projects keep their own pins on the same or a different version, backed by one shared installed revision. Registration records the pins from `packages[]` and opens the project. Under **Packages → Declared dependencies**, compare a requested pin with its effective revision. A failed replacement can leave the earlier installed revision active. Choose **Retry installation** to rerun the same input, or **Edit package pin** to change its source, version, or subdirectory. An uncertain setup offers a dedicated recovery confirmation identifying the exact member and revision. Choose **Review configuration in Git settings** to open the Git save flow.

Attaching, upgrading, rolling back, and detaching leave repository files unchanged. Review and commit the pins when you want them in Git.

### Choose between matching names

Two packages can each ship a Flow called `review` and a skill called
`check`. When a command asks for a Flow reference, use `team-api:review`
or `team-ui:review` to select a package. If a standalone Flow also uses
`review`, select it by its project Flow UUID. See
[skill references](/reference/flow-manifest#refer-to-a-skill) for prompts.

You may see generated names such as `team-api-f-review` and
`team-api-s-check` in the workspace. MAIster escapes separator segments
in package names and can shorten long names to fit the runner. Use the
original names in your manifest. An upgrade keeps those references valid
as long as the new version still exports the same members.

## Upgrade, roll back, and switch versions

- **Upgrade:** when MAIster discovers a newer tag for an attached package, the attachment shows an available update. Choose **Upgrade** to open **Upgrade preview**: added, removed, and changed Flows, agents, skills, and MCP templates, plus warnings such as "will stop working here" for an attached project agent. Confirm to move the project to the new revision. Active Runs keep their pinned revision; only new launches switch.
- **Roll back:** choose **Roll back** to view installed revisions alongside their active Run references. Selecting one moves the project's enabled revision back while the newer revision stays installed.
- **Independent projects:** two projects can run different versions for as long as you need, and moving one never affects another. To match another project's version, upgrade or roll back inside the target project.
- **Detach guard:** MAIster refuses to detach a package while a live Run depends on its revision.

## Iterate on a local version

Installed revisions are immutable, so edits happen in a local package inside Flow Studio:

1. Open the installed package in Flow Studio and choose **Fork to edit**. MAIster copies the revision into a local package named `<name>-local` and tracks lineage to the source revision. Choose **Customize** to create a fresh copy when a fork exists, or **New local package** to start from scratch.
2. Edit in the Studio editor and commit. Committing validates changed Flows, manifest, agents, skills, and schemas and refuses invalid content.
3. Choose **Cut version**. MAIster installs the cut as an immutable revision labeled `local-<digest>`. The dialog lets you advance projects attached to an earlier cut of this package; by default it advances none.
4. Attach the cut under **Project → Packages** like any other revision (it carries a *local cut* badge) and confirm executable trust.

If the fork keeps the upstream package name, you cannot attach it beside the upstream package in the same project. Rename it in `maister-package.yaml`, commit, and cut again.

### Choose a version at launch

When the project pins a package with a newer cut, or the local package holds edits that are not cut yet, the launch dialog offers four choices:

| Option | Effect |
| --- | --- |
| **Keep pinned version** | Launch on the current pin. |
| **Adopt newer version** | Move the project pin to the newest cut, then launch. |
| **Try newer once** | Run this launch on the newest cut and leave the project pin unchanged. |
| **Cut latest & adopt** | Cut the current Studio state, move the pin to it, then launch. Refused while the editor lock is held or content is invalid. |

### Keep a fork in sync with upstream

Choose **Compare with upstream** to view file-level differences between the fork and its source revision. When upstream publishes a new tag, choose **Sync from upstream**, select the version, and confirm **Install & sync**. MAIster installs the tag and runs a three-way merge across the fork base, your edits, and the new revision. Resolve any conflicting files in the editor, then finish the sync from the banner or abort to reset the working tree to the last commit. MAIster never overwrites the fork's history.

### Publish a fork back to the source

Choose **Publish** in the local package editor, select the **Target source** (registered Git sources only), and confirm. MAIster pushes committed changes to `maister/<package>`. When the provider CLI and token are present, MAIster opens or updates a pull request targeting the source's publish base branch; otherwise it displays the branch and a compare link.

If the remote branch moved past your fork, publishing stops with **Upstream moved: sync first**. Sync from upstream, resolve conflicts, and publish again. Publishing never force-pushes.

## Failure signals

- **Skill companion missing or outside bundle:** skill preparation can fail on an older installed revision if a companion file links outside its capability bundle or its target disappeared. Include the companion as a regular file inside the bundle, or use a relative link inside the same bundle. Cut and install a new revision, adopt it in the project, and start a new Run.
- **Refresh degraded:** MAIster shows the last snapshot. Check the URL, server credentials, and that `packages/*` exists on the default branch.
- **Version not listed:** the tag is absent on the remote or does not start with the package name from `maister-package.yaml`. Push the tag and refresh.
- **Launch refused for trust:** the revision is untrusted or its `setup.sh` failed. Review and trust it, or install a fixed version.
- **Attach refused:** check whether a standalone Flow occupies the generated Flow ID or another package already provides the same MCP or restriction ID.
- **Detach refused:** a live Run still uses the revision. Wait for it to finish or abandon it.
- **Publish refused:** the target is not a registered Git source, the branch name is invalid, or the upstream branch moved.

## Related pages

- [Repository and project packages](/product-tour/project-repository-and-packages)
- [Flow Studio and package forks](/studio/flow-studio-and-packages)
- [Project manifest reference](/reference/project-manifest)
- [Flow manifest reference](/reference/flow-manifest)
