# AGENTS.md template

Start the generated file with `# AGENTS.md`. Fill the sections below from the target repository. Include only commands, conventions and pitfalls you can substantiate.

| Section | Content |
| --- | --- |
| Project overview | Name the project, its purpose, and any terms needed to follow the source. |
| Build and test commands | Give the working directory, exact command and effect for the supported build, test and lint targets. Include a focused test command if the project defines one. |
| Architecture | Link to the entry point, main modules and any scoped instructions. Explain who owns each operation. |
| Code style | Identify conventions visible in the source and which formatter or linter enforces them. |
| Testing conventions | Identify the runner, test location, and any fixtures or services the relevant tests require. |
| Common pitfalls | Describe a verified failure mode and what a contributor can do about it. |

If the project exposes agent skills or commands, list a verified invocation for each supported harness. Use bare skill names in shared prose.

Add a short section for configuration, APIs, migrations or error handling when the repository has a specific convention. For a minimal guide, use only the first three sections.
