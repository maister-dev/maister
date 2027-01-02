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

### Direct project agent runs

The Flow node order applies to Flows. For an
[assigned project agent](/administration/project-platform-agents), review
the resolved runner in **Launch**. An eligible one-time choice changes only
that manual attempt. Automatic launches use the attachment's effective runner.
A change to the attachment or runner can require a fresh preview.

The selected host must support the workspace and the effective tool policy.
A runner that can start a session may lack verified session resume. Strict
native-subagent prohibition stays unavailable until verified enforcement
evidence for that restriction is available for the selected host, adapter, and
permission mode. Check the adapter diagnostics for that host and permission
mode. When required enforcement cannot be verified, switch back to the
inherited policy or adjust the configuration before launching or resuming.
Required MCP servers must be connected and permitted by the project and
attachment.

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
