# ACP and process fixtures

Reuse a peer matching the exact behavior under test. Keep fault barriers deterministic and make refusal, completion and shutdown observable. Keep stdout reserved for protocol traffic. Use the [Supervisor harness](../../src/__tests__/_fixtures/AGENTS.md) to own the process group and temporary files.

Keep real adapters and installed-artifact qualification separate from controlled peers.
