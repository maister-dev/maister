---
title: "Project manifest reference"
description: "Configure a repository, promotion policy, Flow bindings, and scoped capabilities in maister.yaml."
---

Place `maister.yaml` at the root of each registered repository. Schema version 2
binds the project to its default branch, promotion mode, Flow packages, runners,
and capabilities.

## Minimal manifest

```yaml
schemaVersion: 2
project:
  name: my-app
  repo_path: /repos/my-app
  default_branch: main
  branch_prefix: maister/
  default_runner: inherit
promotion:
  mode: local_merge
flows: []
```

## Flow binding

```yaml
flows:
  - id: feature
    source: github.com/example/maister-flow-feature
    version: v1.4.0
    runner: inherit
```

The `version` field pins a Git tag. During installation, MAIster records the
resolved commit, so an active Run stays on that commit even if someone moves the
upstream tag.

## Package binding

```yaml
packages:
  - id: my-flows
    source: https://github.com/example/maister-packages
    version: my-flows/v1.1.0
    path: packages/my-flows
```

One `packages[]` entry attaches all Flows and capability bundles in that
package, pinned to a per-package tag in `<name>/vX.Y.Z` format. Set `path` to
the package directory inside a multi-package repository.

Registration records these requested versions, and MAIster installs and attaches
each dependency after you open the project. UI edits apply to active project
state; writing updated pins back to `maister.yaml` requires a separate
[reviewed save](/guides/save-project-configuration). See
[Package sources and versions](/guides/package-sources-and-versions).

## Promotion

Set `promotion.mode` to `local_merge` when MAIster should merge changes into a
local target branch. Choose `pull_request` with a configured Git remote when the
execution host can push and authenticate to your Git provider.

## Public branch names

Set `project.public_branch_template` to control the branch name MAIster uses
when publishing a Run branch. The default template is
`feature/{task_key}-{slug}`. Include `{task_key}`; `{slug}` and `{attempt}`
are optional.

Without an attached task, MAIster fills `{task_key}` from the Run ID. The
rendered value must be a valid Git branch name. An existing upstream branch or a
recorded publication takes priority over the template. See
[Run Git operations](/guides/run-git).

## Capabilities and secrets

Project capabilities bind skills, MCP servers, tools, settings, agent
definitions, and environment profiles to compatible agent families. Put secret
references such as `env:PROVIDER_TOKEN` in `maister.yaml`. Store secret values
in the matching host process environment.

## Validation behavior

MAIster rejects unknown schema versions, duplicate IDs within `flows[]`, empty
sources or versions, and unresolved runner references. Validation reports the
error and stops without guessing a replacement.
Separate [attached packages](/guides/package-sources-and-versions#choose-between-matching-names)
can use the same local Flow names.

## Incoming qualification policy

Set `project.task_qualification` to `required` or `legacy` to override the
project policy. Omit the field to restore the immutable baseline recorded when
you created the project. Existing projects and tasks stay on `legacy` until an
administrator opts in; new projects default to `required`.

Changing this setting requires project configuration permission. Holds on
`required` tasks remain in effect after a policy change. Before activating a core package that qualifies tasks, set the project policy
to `required`. The current package supports agent routing and requires engine
`3.19.0` or later. The previous Flow-only version requires `3.10.0` or later.

This setting controls qualification policy alone and grants no transferable
launch permission. Automatic task execution requires a current accepted `Ready`
assessment. An authorized
[manual Launch](/product-tour/tasks-and-runs#confirm-before-launching) is a
separate one-time decision that neither requires nor overwrites that assessment.
