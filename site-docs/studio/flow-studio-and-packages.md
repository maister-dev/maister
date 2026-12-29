---
title: "Flow Studio and package forks"
description: "Browse sources and installed packages, fork read-only content into a local copy, edit with the AI assistant, import skills or MCP servers, and publish a cut."
---

Flow Studio is the authoring workspace for portable delivery workflows (Flows)
and their supporting files. A package can bundle Flows, skills, platform agents,
subagents, MCP requirements, schemas, rules, scripts, and evaluation methods.

## Prerequisites

- An active MAIster account.
- Project catalog-management permission for project-scoped authoring actions.
- A Ready ACP runner if you plan to use the AI authoring assistant.

![Flow Studio with sources, installed packages, and local packages](/assets/screens/en/flow-studio.png)

## Three package states

| State | Meaning |
| --- | --- |
| Source | A registered upstream repository where MAIster discovers package versions. |
| Installed package | A pinned, read-only revision that you inspect, trust, and attach to projects. |
| Local package | An editable Git working copy stored on your MAIster instance. |

Installed packages stay read-only. Click **Fork to edit** on a whole package or
a supported element. MAIster copies that content into a new local package and
keeps its lineage to the source revision.

## Edit a local package

![Flow graph and package file editors in a local package](/assets/screens/en/flow-editor.png)

The editor combines six views over one shared draft:

- a visual graph canvas for nodes and outcome transitions;
- typed controls for nodes, gates, decisions, and runners;
- `flow.yaml` with autocomplete and live graph updates;
- a package file tree with forms for known frontmatter fields;
- file editors for skills, agents, rules, scripts, and schemas;
- validation errors alongside the Git diff of the local working copy.

Canvas edits and YAML edits share one manifest state. If YAML syntax breaks, the
editor keeps the last valid graph on screen and reports the error. Saving checks
the graph, references, file paths, schema files, and required frontmatter before
writing the draft.

## Guarded edits with the AI assistant

Open the [AI assistant](/studio/ai-assistant) drawer inside a local package to
ask questions about the package or request a bounded edit.

For each turn, the server builds a snapshot of the package inventory, file
hashes, Flow graph, and active editor focus. The assistant's ACP session runs in
a read-only workspace. To propose an edit, the assistant returns a structured
action listing target paths, base hashes, and replacement content. MAIster
validates the complete action and writes all files in a single atomic operation.

This boundary protects your draft:

- the assistant holds no write access to package files;
- a stale base hash causes MAIster to reject the entire action and keep your
  newer edit;
- unsafe paths, broken YAML, invalid frontmatter, invalid schemas, or an
  uncompilable graph fail validation before MAIster touches any file;
- you review the resulting diff in the editor and keep normal Git history.

Ask for one focused change per turn, such as adding a node, changing a runner
slot, creating a result schema, or explaining a package reference. Split broad
redesigns across several reviewable turns.

## Save, commit, cut, and attach

1. Save a valid draft.
2. Inspect the package diff.
3. Commit the local package in Git.
4. Create an immutable **cut** (local build) from the chosen commit.
5. Attach that cut in **Project → Packages**.
6. Inspect executable content and grant trust to the installed revision.
7. Bind runner slots and MCP requirements before launching a task.

Cuts, Flow definitions, skills, and platform-agent instructions move across
projects and MAIster instances. Instance-specific runner IDs, secrets, and
project bindings stay outside the portable package.

## Compare and synchronize a fork

On any local package with upstream lineage, **Compare with upstream** displays
file-level differences from the chosen source revision. Synchronization runs a
three-way merge across the fork base, your current local files, and the new
upstream revision. Resolve any conflicts in the local package, validate, and
commit. MAIster never force-overwrites fork history.

Publishing a local package back to a registered source opens a normal branch and
pull request if the source host supports it. MAIster never modifies the upstream
default branch.

## Failure signals

- **Save refused**: fix blocking graph, YAML, schema, path, or frontmatter
  errors.
- **Installed bundle unavailable**: metadata and the stored graph remain
  readable, while forking and file inspection require the package files on the
  host.
- **Assistant action stale**: reload package context and retry; another edit
  changed one of the base hashes.
- **Executable content untrusted**: inspect the cut and grant trust before
  running executable steps.
- **Attachment collision**: rename the fork's package, commit, and create a new
  cut.

## Import skills and MCP servers

For a step-by-step walkthrough of assembling a package from scratch and running
through the 4-step trust and supervisor approval chain, read
[Assemble packages with public skills and MCPs](/studio/skills-and-mcp-catalog).

Inside a local package, open **Skills** or **MCPs** and click **Add from
catalog**. Search by name or paste a supported `skills.sh` or GitHub URL. Pick a
local name and capability root, inspect the pinned source commit, companion
files, and notices, then apply the import. Commit your draft, create a cut, and
attach it in the project. **Update from source** diffs against the last reviewed
revision and lets you resolve file conflicts before saving. Package sharing
settings control which sessions receive those skills and MCP servers.

In an MCP preview, **Compatible runner adapters** lists the adapters that
support the reviewed transport. MAIster verifies runner readiness, host
approval, and credentials at launch. If a descriptor asks for unsupported
configuration, Studio prints the declared names it can display, including HTTP
headers, URL variables, and environment variables. Secret values stay outside
the package. The preview also warns if an update will write default resource
settings into an older package manifest.

Skill search includes public GitHub skills published on `skills.sh`. Enter a
name or paste a `skills.sh` link to preview files from the exact Git commit
before importing. On a self-hosted instance, you need outbound HTTPS access to
`skills.sh` and GitHub, with no Vercel account or custom repository list
required. Studio queries the Skills CLI endpoint and displays source
availability if `skills.sh` is unreachable or rate-limited.

MCP search queries the official MCP Registry. To add custom GitHub sources, set
`MAISTER_STUDIO_CATALOG_REPOS` on Web to a JSON array, for example
`[{"id":"anthropic-skills","repo":"anthropics/skills","kind":"skill"}]`. Setting
this variable replaces the built-in GitHub sources. Pass `"kind":"mcp"` for
repositories publishing Registry-format MCP descriptors. Read
[Execution hosts](/operations/execution-hosts) for MCP installation steps.

## Choose which sessions receive package resources

At launch, a Flow Run pins the project's attached package versions. Each agent
session receives its own slice from that pinned snapshot, so the person
launching a task only picks the Flow.

| Session | Skills | MCP servers |
| --- | --- | --- |
| Flow node without a package agent | The Flow's package and shared skill packages | The Flow package's servers or the node's chosen selection, plus project-shared servers |
| Flow node bound to a session agent | The agent's selected skills, the Flow's package if different, and other shared skill packages | The agent's declared servers, project-instance additions, and project-shared servers, within the node's MCP settings |
| Standalone project agent | The agent's selection from its providing package | Its declared servers, project-instance additions, and project-shared servers |

Skill sharing is on by default. Keep it on for a general coding library, and
turn it off for a specialized design package whose skills belong in design
sessions. Each new MCP declaration starts at package scope. Switch it to project
scope to expose that server to all eligible project sessions. A project
maintainer can override scope in the project MCP Hub or restore the package
default.

In the package agent editor, omitting the skill selection includes all skills
from the providing package. An empty selection includes zero skills. The
prompt editor suggests skills from your package. To use an available shared
skill, enter a [package-qualified reference](/reference/flow-manifest#refer-to-a-skill).
Each project controls
MCP target bindings, credentials, and execution trust.

Per-node `settings.skills` and `enforcement.skills` lists are retired for new
Flows and new package cuts; manage skill availability through package-level
sharing and package agent profiles instead. Existing pinned revisions that
already declare node skill lists continue to run unchanged.

## Next steps

- Register your own repository in
  [Package sources and versions](/guides/package-sources-and-versions).
- Choose [Flow node types](/studio/node-types).
- Use the [AI assistant in Flow Studio](/studio/ai-assistant).
- Pass data with
  [structured results and Run context](/studio/structured-results-and-context).
- Configure [MCP bindings](/administration/mcp-and-secrets).
- Compare process outcomes in [Evaluation Lab](/evaluation/run-comparison).
