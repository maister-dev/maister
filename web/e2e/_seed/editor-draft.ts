import type { AuthoredFlowPackageBody } from "@/lib/catalog/authored-types";
import type { TestInfo } from "@playwright/test";

import { randomUUID } from "node:crypto";

import { test as base } from "@playwright/test";

import { withE2ETransaction } from "./db";
import { loadBrowserBase } from "./fixtures";
import {
  FLOW_VIEWER_BUNDLE_FILES,
  FLOW_VIEWER_FLOW_YAML,
  FLOW_VIEWER_IMPLEMENT_NODE,
  FLOW_VIEWER_MANIFEST,
  FLOW_VIEWER_REVIEW_NODE,
} from "./flow-bundle";
import { insertProjectRecord } from "./project-record";
import { scenarioNamespace } from "./scenario-namespace";

import { contentDigest } from "@/lib/evaluations/digest";
import { classifyPackageFilePath } from "@/lib/flows/editor/package-file-tree";
import { LEGACY_STEPS_REFUSAL_MESSAGE } from "@/lib/flows/manifest-shape";

const M27_EDITOR_SLUG = "e2e-m27-editor";

const M27_EDITOR_MANIFEST = {
  schemaVersion: 1,
  name: "M27 Editor Flow",
  compat: { engine_min: "1.3.0" },
  nodes: [
    {
      id: "plan",
      type: "ai_coding",
      action: { prompt: "Plan the work" },
      transitions: { done: "review" },
    },
    { id: "review", type: "human", transitions: { approve: "done" } },
  ],
};

const M27_FLOW_YAML = `schemaVersion: 1
name: M27 Editor Flow
compat:
  engine_min: "1.3.0"
nodes:
  - id: plan
    type: ai_coding
    action:
      prompt: Plan the work
    transitions:
      done: review
  - id: review
    type: human
    transitions:
      approve: done
`;

const FLOWS_AUTHORING_CAP_SLUG = "e2e-authoring-flow";

const FLOWS_AUTHORING_FLOW_YAML = `schemaVersion: 1
name: E2E Authoring Flow
steps:
  - id: plan
    type: agent
    mode: new-session
    prompt: "/aif-plan {{ task.prompt }}"
`;

const FLOW_STUDIO_ARTIFACTS_CAP_SLUG = "flow-package-viewer-demo";

// The body files: the viewer bundle (minus flow.yaml), classified by path and
// sorted by path — exactly the shape readAuthoredFlowPackageDirectory emits.
const FLOW_STUDIO_ARTIFACTS_FILES = Object.entries(FLOW_VIEWER_BUNDLE_FILES)
  .map(([rel, content]) => ({
    kind: classifyPackageFilePath(rel),
    path: rel,
    content,
  }))
  .sort((a, b) => a.path.localeCompare(b.path));

const graph: AuthoredFlowPackageBody = {
  flowYaml: M27_FLOW_YAML,
  manifest: M27_EDITOR_MANIFEST,
  packageMetadata: { slug: M27_EDITOR_SLUG, name: "M27 Editor Flow" },
  files: [],
  validation: {
    status: "valid",
    issueCount: 0,
    issues: [],
    manifestDigest: null,
    contentHash: null,
  },
};
const legacy: AuthoredFlowPackageBody = {
  flowYaml: FLOWS_AUTHORING_FLOW_YAML,
  manifest: null,
  packageMetadata: {
    slug: FLOWS_AUTHORING_CAP_SLUG,
    name: "E2E Authoring Flow",
    versionLabel: "none",
  },
  files: [],
  validation: {
    status: "invalid",
    issueCount: 1,
    issues: [
      {
        code: "legacy_steps",
        path: "flow.yaml:(root)",
        message: LEGACY_STEPS_REFUSAL_MESSAGE,
      },
    ],
    manifestDigest: null,
    contentHash: null,
  },
};
const studio: AuthoredFlowPackageBody = {
  flowYaml: FLOW_VIEWER_FLOW_YAML,
  manifest: FLOW_VIEWER_MANIFEST,
  packageMetadata: {
    slug: FLOW_STUDIO_ARTIFACTS_CAP_SLUG,
    name: "flow-package-viewer-demo",
    versionLabel: "none",
  },
  files: FLOW_STUDIO_ARTIFACTS_FILES,
  validation: {
    status: "valid",
    issueCount: 0,
    issues: [],
    manifestDigest: null,
    contentHash: null,
  },
};

type EditorDraft = Readonly<{ projectSlug: string; capId: string }>;
export type FlowStudioArtifactsFixture = EditorDraft &
  Readonly<{ implementNode: string; reviewNode: string }>;

// The editor reads draft revisions directly. Only the installed package viewer needs a Git tree.
async function withDraft(
  body: AuthoredFlowPackageBody,
  provide: (draft: EditorDraft) => Promise<void>,
  info: TestInfo,
): Promise<void> {
  const adminId = loadBrowserBase().users.admin.id;
  const namespace = scenarioNamespace(info);
  const projectId = randomUUID();
  const projectSlug = "e2e-flow-" + namespace;
  const capId = randomUUID();
  const revisionId = randomUUID();
  const { slug, name } = body.packageMetadata;
  const { manifest } = body;
  const digest = contentDigest({
    kind: "flow",
    body,
    manifest,
    schemaVersion: 1,
  });

  await withE2ETransaction(async (client) => {
    await insertProjectRecord(client, {
      id: projectId,
      slug: projectSlug,
      name: name + " " + namespace,
      taskKey: "FE" + namespace.slice(0, 8).toUpperCase(),
      nextTaskNumber: 1,
    });
    await client.query(
      `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
      [randomUUID(), projectId, adminId],
    );
    await client.query(
      `INSERT INTO authored_capabilities
       (id, project_id, kind, slug, title, lifecycle, draft_version,
        current_draft_revision_id)
     VALUES ($1, $2, 'flow', $3, $4, 'DRAFT', 1, $5)`,
      [capId, projectId, slug, name, revisionId],
    );
    await client.query(
      `INSERT INTO authored_capability_revisions
       (id, capability_id, project_id, kind, revision_number, lifecycle,
        draft_version, title, body, manifest, schema_version, content_hash)
     VALUES ($1, $2, $3, 'flow', 1, 'DRAFT', 1, $4, $5::jsonb, $6::jsonb, 1, $7)`,
      [revisionId, capId, projectId, name, body, manifest, digest],
    );
  });
  await using resources = new AsyncDisposableStack();
  resources.defer(() =>
    withE2ETransaction(async (client) => {
      const result = await client.query(
        "DELETE FROM projects WHERE id = $1 AND slug = $2",
        [projectId, projectSlug],
      );

      if (result.rowCount !== 1)
        throw new Error(
          "Missing editor project during cleanup: " + projectSlug,
        );
    }),
  );
  await provide({ projectSlug, capId });
}

export const test = base.extend<{
  graphDraft: EditorDraft;
  legacyDraft: EditorDraft;
  artifactDraft: FlowStudioArtifactsFixture;
}>({
  graphDraft: async ({}, provide, info) => withDraft(graph, provide, info),
  legacyDraft: async ({}, provide, info) => withDraft(legacy, provide, info),
  artifactDraft: async ({}, provide, info) =>
    withDraft(
      studio,
      (draft) =>
        provide({
          ...draft,
          implementNode: FLOW_VIEWER_IMPLEMENT_NODE,
          reviewNode: FLOW_VIEWER_REVIEW_NODE,
        }),
      info,
    ),
});
