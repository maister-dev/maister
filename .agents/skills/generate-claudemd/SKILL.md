---
name: generate-claudemd
description: Bootstrap a repository or package AGENTS.md for Codex using its actual commands, source layout and conventions.
---

# Generate AGENTS.md

Inspect the requested repository and write a guide a contributor can use on their first change. Default to the repository root. For a requested package guide, use that package as the target and read any parent instructions that apply.

## Inspect the target

Read the README, manifests, build scripts and representative source and test files. Verify the package manager, runnable targets, entry points and conventions from those files. Use local code and configuration to check domain-specific practices. For example, a dependency on a database driver is a reason to inspect the repository's migration workflow.

When the target ships agent skills or commands, check which harness installs them and which entries users can invoke. Label examples by harness. For an installed skill named `review`, Codex uses `$review` and Claude Code uses `/review` when the skill is user-invocable. Take shell commands from the project's scripts and native session commands from that harness's own command list.

## Write the guide

Read the [AGENTS.md template](references/AGENTS_TEMPLATE.md) relative to this skill's `SKILL.md`. Fill it with facts from the target. A minimal guide uses just the overview, commands and architecture. The [examples](references/examples-and-errors.md) cover command discovery and existing guides.

Write `AGENTS.md` in the target directory. If that file already exists, preserve it and write the candidate alongside it as `AGENTS.md.generated`. Use paths and commands relative to the directory where the reader will run them. When a command requires the repository root, state that explicitly.

## Verify the result

Read the written file back. Resolve its paths, match commands to declared scripts or targets, and remove unfilled template text. Report the output path and the checks performed. For an existing guide, show the differences using `git --no-pager diff --no-index -- AGENTS.md AGENTS.md.generated` from the target directory. Exit code 1 means the files differ. Report other errors.
