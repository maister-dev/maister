export const FLOW_VIEWER_IMPLEMENT_NODE = "implement";
export const FLOW_VIEWER_REVIEW_NODE = "review";

export const FLOW_VIEWER_MANIFEST = {
  schemaVersion: 1,
  name: "flow-package-viewer-demo",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: FLOW_VIEWER_IMPLEMENT_NODE,
      type: "ai_coding",
      action: {
        prompt: "/aif-implement {{ task.prompt }}\n\n{{ review_comments }}",
      },
      transitions: { success: FLOW_VIEWER_REVIEW_NODE },
    },
    {
      id: FLOW_VIEWER_REVIEW_NODE,
      type: "human",
      finish: {
        human: { role: "maintainer", decisions: ["approve", "rework"] },
      },
      transitions: { approve: "done", rework: FLOW_VIEWER_IMPLEMENT_NODE },
      rework: {
        allowedTargets: [FLOW_VIEWER_IMPLEMENT_NODE],
        workspacePolicies: ["keep"],
        maxLoops: 3,
        commentsVar: "review_comments",
      },
    },
  ],
  presentation: {
    nodes: [
      { id: FLOW_VIEWER_IMPLEMENT_NODE, x: 80, y: 60 },
      { id: FLOW_VIEWER_REVIEW_NODE, x: 80, y: 260 },
    ],
  },
};

// The raw flow.yaml written to disk + read read-only by the viewer. Kept
// byte-consistent with FLOW_VIEWER_MANIFEST (same nodes/presentation) so the
// rendered graph and the raw text agree.
export const FLOW_VIEWER_FLOW_YAML = `schemaVersion: 1
name: flow-package-viewer-demo
compat:
  engine_min: "1.1.0"
nodes:
  - id: ${FLOW_VIEWER_IMPLEMENT_NODE}
    type: ai_coding
    action:
      prompt: |-
        /aif-implement {{ task.prompt }}

        {{ review_comments }}
    transitions:
      success: ${FLOW_VIEWER_REVIEW_NODE}
  - id: ${FLOW_VIEWER_REVIEW_NODE}
    type: human
    finish:
      human:
        role: maintainer
        decisions: [approve, rework]
    transitions:
      approve: done
      rework: ${FLOW_VIEWER_IMPLEMENT_NODE}
    rework:
      allowedTargets: [${FLOW_VIEWER_IMPLEMENT_NODE}]
      workspacePolicies: [keep]
      maxLoops: 3
      commentsVar: review_comments
presentation:
  nodes:
    - id: ${FLOW_VIEWER_IMPLEMENT_NODE}
      x: 80
      y: 60
    - id: ${FLOW_VIEWER_REVIEW_NODE}
      x: 80
      y: 260
`;

// Bundle artifact files (besides flow.yaml). Each is valid UTF-8 text so the
// fork's `readAuthoredFlowPackageDirectory` decodes them without throwing, and
// each classifies to its kind by path (skills/→skill, rules/→rule, etc.).
export const FLOW_VIEWER_BUNDLE_FILES: Record<string, string> = {
  "skills/demo/SKILL.md": `---
name: demo
description: A demo skill bundled with the viewer fixture flow.
---

# Demo skill

This skill exists to populate the package file list for the viewer e2e.
`,
  "rules/guard.md": `---
allowed_paths:
  - src/**
forbidden_paths:
  - .git/**
---

# Guard rule

Keep edits inside src.
`,
  "schemas/review.json": `${JSON.stringify(
    {
      schemaVersion: 1,
      fields: [
        {
          name: "decision",
          label: "Decision",
          type: "enum",
          required: true,
          options: ["approve", "rework"],
        },
        { name: "notes", label: "Notes", type: "string" },
      ],
    },
    null,
    2,
  )}\n`,
  "scripts/run.sh": `#!/usr/bin/env bash
set -euo pipefail
echo "viewer fixture script"
`,
  "setup.sh": `#!/usr/bin/env bash
set -euo pipefail
echo "viewer fixture setup (never executed by the fork)"
`,
  "README.md": `# flow-package-viewer-demo

Fixture flow package for the Flow Studio Phase 2 nav-path e2e.
`,
};
