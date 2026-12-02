# `.ai-factory/`: the engineering design record

This directory is the working memory of MAIster's AI-assisted development
process, published on purpose. The plans, reviews, and lessons here explain why
the code looks the way it does. Nothing in it is needed to build or run MAIster.

## What is here

| Path              | Content                                                                        |
| ----------------- | ------------------------------------------------------------------------------ |
| `DESCRIPTION.md`  | Product workflows, qualification scope and links to their contracts.            |
| `ARCHITECTURE.md` | Implementation boundaries and the modules that own them.                       |
| `ROADMAP.md`      | Milestone order. The only file here that carries current sequencing.           |
| `PLAN.md`         | Fast-mode plan. Check the requested task and branch before selecting it.        |
| `plans/`          | Named full-mode plans. Check completion and branch before resuming one.         |
| `specs/`          | Frozen specifications that plans implement.                                    |
| `patches/`        | Dated review outcomes: what a review found and what was fixed.                 |
| `evolutions/`     | Periodic distillation of patches into prevention rules.                        |
| `rules/`          | Shared rules and the backend, frontend or database rules relevant to a change. |
| `skill-context/`  | Project-specific instructions read by their corresponding AI Factory skills.   |
| `references/`     | Reference material gathered for design work.                                   |
| `requests/`       | Feature requests captured before planning.                                     |
| `config.yaml`     | AI Factory configuration for this repository.                                  |

The root `.ai-factory.json` records which skills are installed for each agent.

## How it is produced

Use a named plan for phased implementation. Fixes can record their cause and
prevention in `patches/`. The evolve skill reads patches after its saved cursor,
checks the existing rules, and distills recurring lessons into the relevant
skill context. The evolution log records the evidence and decisions. Keep the
installed AI Factory skill files under their installer’s ownership.

Use bare skill names in shared rules. The [harness invocation guide](../AGENTS.md#calling-skills-and-commands)
gives the Claude Code and Codex forms for commands intended for chat.

## Reading rules

- Use the active plan for work still to do. For a shipped feature, check current
  source and tests against the owning contract in `docs/`.
- Milestone labels such as `M11a` or `M43` are changelog vocabulary, not status.
- Product truth lives in [`docs/`](../docs/); the root [`CLAUDE.md`](../CLAUDE.md)
  and [`AGENTS.md`](../AGENTS.md) are the agent-facing operating contracts.

## Contributing

Plans and reviews are welcome in pull requests when they explain a decision.
They meet the same privacy bar as source code: no secrets, private source,
customer data, machine-specific paths, or personal email addresses. See
[CONTRIBUTING.md](../CONTRIBUTING.md).
