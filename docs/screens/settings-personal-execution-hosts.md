# Settings → Personal execution hosts

**Status:** Implemented under [ADR-243](../decisions/adr-243.md) for onboarding status.

The signed-in host owner sees their personal hosts and offers to current project memberships. The row shows the authenticated connection state and each offer's approval and application state. The owner can offer or withdraw access and choose **Refresh status** after approval. A connected host still waits for confirmation until the applied grant acknowledges installation on the current delivery generation. Changed source revisions need fresh approval. A former member can withdraw an outstanding offer without seeing project readiness. Direct the owner to the project administrator for approval of the current repository revision and to the workload operator for Git and provider setup.

The existing offer API rechecks the current owner, project membership and offer revision. Only redacted readiness facts appear here. [Onboarding](../system-analytics/execution-host-onboarding.md) · [Web API](../api/web.openapi.yaml)
