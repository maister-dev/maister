# Bootstrap examples

## Discovering commands

In a Node.js repository, read the package manager declaration or lockfile and the actual script names in `package.json`. If a pnpm project declares a `verify:cli` script, document `pnpm run verify:cli` and its effect. In a Go repository, check the Makefile and the flags its test target supplies. If the target has no build step, describe the verified way to run or test it.

## Preserving an existing guide

If the requested package contains `AGENTS.md`, write `AGENTS.md.generated` next to it and summarize the diff. A guide inherited from a parent directory still applies to the package. If the package itself has no guide, write the new package instructions to its own `AGENTS.md`.
