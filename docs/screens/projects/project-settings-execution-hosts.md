# Project settings → Execution hosts

**Status:** Designed in [ADR-243](../../decisions/adr-243.md) for selected-runner checks.

A project administrator approves the current repository and sees the host connection, binding application and selected runner readiness. The named runner check confirms the bounded provider operation, shows progress and links the operator to the actionable correction. It runs under the workload identity and emits redacted status without profile environment values.

Current project edit-settings authority gates reads, mutations and live updates. Runner selection and status use the same current grant and lease as placement. [Onboarding](../../system-analytics/execution-host-onboarding.md) · [Settings stream](../../api/async/execution-host-project-settings.asyncapi.yaml)
