# Supervisor harness

Use `bootHost` for in-process behavior and `startRealSupervisor` for OS lifecycle and real transport. Register `stop` immediately. Close each `collectSessionEvents` collector before host teardown. Use a private state directory and await readiness, the intended event or verified process exit.

Run `pnpm --filter @maister/supervisor test:integration` for the complete owned lane. Keep parent-death and physical isolation coverage on real processes.
