---
title: "Agent runtimes"
description: "Configure ACP runner profiles and understand readiness, credentials, and capability scoping."
---

MAIster delegates agent work through Agent Client Protocol (ACP) adapters. Each
platform runner profile selects an adapter family, model, provider settings,
permission policy, and child-process environment.

## One runtime catalog

Claude, Codex, Gemini, OpenCode, MiMo, and Antigravity CLI (`agy`) profiles live in one governed runner
catalog. Model routing connects to Anthropic, OpenAI, OpenRouter, and other
Anthropic- or OpenAI-compatible endpoints through provider settings. The same
platform controls govern all of these runtime choices.

Every concrete runner profile must pass its adapter diagnostics and smoke
contract before launch. When a configured runner fails checks, MAIster stops the
launch with an error and refuses to substitute another adapter, model, or
provider.

## Runner selection

MAIster resolves the runner for a node in this order:

1. Runner set on the node.
2. Runner set on the Flow binding.
3. Project default runner.
4. Platform default runner.

MAIster captures the resolved profile at launch, so later settings changes leave
active sessions intact.

## Credentials and multi-host execution

Agent CLIs and tokens live on each execution host under the OS account that runs
the supervisor. Store secret references such as `env:OPENAI_API_KEY` in platform
settings, and place the secret value in the supervisor environment. In
multi-host setups, each supervisor resolves its own environment variables and
CLI logins, so separate hosts can run with different API keys or agent
subscriptions; runner readiness is verified on the selected host at launch.

## Capability scope

Each launch receives the capabilities resolved from attached packages (shared
skills and package- or project-scoped MCP servers), project bindings, Flow node
MCP settings, and the bound agent profile. MAIster freezes skills, MCP servers,
tools, settings, environment profiles, and restrictions for that session.
Per-node skill lists are retired for new Flows and new cuts; historical pinned
revisions keep working unchanged. A database record alone does not copy
host-local capability files onto another execution host.
