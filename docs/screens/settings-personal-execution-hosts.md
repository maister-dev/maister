# Settings → Personal execution hosts

**Status:** Designed in [ADR-243](../decisions/adr-243.md) for onboarding status.

The signed-in host owner sees their personal hosts and offers to current project memberships. The row shows the authenticated connection state and each offer's approval and application state. The owner can offer or withdraw access. Direct the owner to the project administrator for approval of the current repository revision and to the workload operator for Git and provider setup.

The existing offer API rechecks the current owner, project membership and offer revision. Only redacted readiness facts appear here. [Onboarding](../system-analytics/execution-host-onboarding.md) · [Web API](../api/web.openapi.yaml)
