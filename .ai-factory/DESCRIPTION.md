# MAIster

MAIster is a self-hosted workspace where product and engineering teams run AI agents across private repositories on their own execution hosts. Teams share versioned processes through packages, track work and evidence in the Web control plane, and decide when a result is ready for review, publication or promotion. The default deployment runs the Web and ACP supervisor together. Projects can also select configured supervisor hosts. Cloud execution nodes are a future direction. [Product vision](../docs/VISION.md) · [Deployment](../docs/deployment.md)

## Core workflows

| Workflow | What to preserve |
| --- | --- |
| Project delivery | A project identifies one repository. A task can have multiple Run attempts. Launch admission records the request and its authorized settings before scheduling. A Flow Run pins its revision and runner inputs. Scratch Runs provide direct conversation outside the board. [Task launch](../docs/system-analytics/task-launch-admission.md) · [Scratch Runs](../docs/system-analytics/scratch-runs.md) |
| Packages and runners | Registration accepts an optional v2 project manifest. The repository's own manifest imports the AIF and core packages by version. Package installation, trust, attachment and enablement govern which Flows and capabilities are available. Runner definitions, provider configuration and readiness belong to the platform ACP runner catalog. [Repository manifest](../maister.yaml) · [Packages](../docs/system-analytics/packages.md) · [ACP runners](../docs/system-analytics/acp-runners.md) |
| Graph execution | The Flow engine executes typed nodes and records attempts, gates, human decisions and results. The assigned supervisor owns the ACP session and its runtime workspace. Operators follow durable Run events, answer requests, review evidence and perform the authorized Git or release action. [Flow graph](../docs/system-analytics/flow-graph.md) · [Run results](../docs/system-analytics/run-results.md) |
| Work across projects | Spaces group projects and coordinate initiatives, compatibility and staged releases. Repository access continues to be checked per project. Engineering and Product views operate on the same records. [Spaces](../docs/system-analytics/multi-project-spaces.md) · [Product workspace](../docs/system-analytics/product-workspace.md) |
| Specialists and knowledge | Project and company specialists accept assignments from the sources allowed by their reviewed bindings. Company work can run without a repository. Review and publication of knowledge use source access and exact revisions. The Personal Librarian has its own conversation and authority. [Assignments](../docs/system-analytics/specialist-assignments.md) · [Company Brain](../docs/system-analytics/company-brain.md) · [Librarian](../docs/system-analytics/librarian-authority.md) |
| Stand operations | Reviewed company targets bind work to specific components. A restart requires the authorized intent, connector evidence and independent verification defined by the stand workflow. [Stand maintenance](../docs/system-analytics/stand-maintenance.md) |

## Project qualification

The product goal is repeatable core-package execution on private projects. For a qualification claim, identify the package revision, engine, runner, prerequisites, evidence, review or promotion outcome, and any recovery needed. M45 closed by scope decision before its proposed multi-repository run matrix was executed. Use the evidence for the particular process and environment being claimed. Keep private prompts, source, diffs and artifact bodies out of telemetry. [Qualification milestones](ROADMAP.md) · [Product validation](../docs/VISION.md#current-validation-focus)

## Engineering sources

- The [repository map](../AGENTS.md) identifies the pnpm packages and their owners. Use package manifests and the lockfile for runtime versions and installed dependencies.
- The [architecture guide](ARCHITECTURE.md) describes implementation boundaries. The [domain index](../docs/system-analytics/README.md) and [decisions](../docs/decisions.md) carry the detailed contracts.
- For current sequencing and open qualification, consult the [roadmap](ROADMAP.md). Historical plans and patch notes explain decisions at their recorded revision.
