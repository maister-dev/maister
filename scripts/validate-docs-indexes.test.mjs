import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  validateAnalyticsGroup,
  validateDocsIndexes,
  validateLibrarianAnalytics,
  validateM51Analytics,
  validateRunTraceAnalytics,
  validateStageBAnalytics,
} from "./validate-docs-indexes.mjs";

// Both registered groups are built by the fixture. `validateDocsIndexes` runs
// every group, so a fixture that satisfies only one of them fails the other —
// which is the regression this shape exists to prevent.
const STAGE_B = {
  label: "Stage B",
  traceabilityFile: "execution-data-cutover.md",
  documents: [
    ["execution-event-plane.md", "EVT-01", "EDGE-EVT-01"],
    ["execution-prompt-lifecycle.md", "PRM-01", "EDGE-PRM-01"],
    ["execution-runtime-objects.md", "OBJ-01", "EDGE-OBJ-01"],
    ["execution-data-cutover.md", "CUT-01", "EDGE-CUT-01"],
  ],
};

const M51 = {
  label: "M51",
  traceabilityFile: "m51-traceability.md",
  documents: [
    ["work-stages.md", "STG-01", "EDGE-STG-01"],
    ["attention.md", "ATN-01", "EDGE-ATN-01"],
    ["home-navigation.md", "NAV-01", "EDGE-NAV-01"],
    ["notifications.md", "NTF-01", "EDGE-NTF-01"],
  ],
};

// A single-document group whose matrix lives inside that same document — the
// degenerate case of Stage B's inline idiom, and the shape the TRC group uses.
const RUN_TRACE = {
  label: "Run trace",
  traceabilityFile: "run-trace.md",
  documents: [["run-trace.md", "TRC-01", "EDGE-TRC-01"]],
};

const LIBRARIAN = {
  label: "Librarian",
  traceabilityFile: "librarian-traceability.md",
  documents: [
    ["librarian-conversation.md", "LCV-01", "EDGE-LCV-01"],
    ["librarian-authority.md", "LAU-01", "EDGE-LAU-01"],
    ["librarian-operations.md", "LOP-01", "EDGE-LOP-01"],
    ["task-statements.md", "TST-01", "EDGE-TST-01"],
    ["task-clarifications.md", "CLR-01", "EDGE-CLR-01"],
    ["librarian-memory.md", "LMM-01", "EDGE-LMM-01"],
    ["librarian-surface.md", "LUI-01", "EDGE-LUI-01"],
  ],
};

const OPERATIONAL = {
  label: "Operational agents",
  traceabilityFile: "operational-agents-traceability.md",
  documents: [
    ["operational-agents.md", "OPA-01", "EDGE-OPA-01"],
    ["operational-agent-results.md", "OPR-01", "EDGE-OPR-01"],
    ["operational-agent-lifecycle.md", "OPL-01", "EDGE-OPL-01"],
  ],
};

const AGENT_ACTIVITY = {
  label: "Agent activity",
  traceabilityFile: "agent-activity-traceability.md",
  documents: [
    ["agent-activity-history.md", "UX-01", "EDGE-UX-01"],
    ["agent-incidents.md", "UX-02", "EDGE-UX-02"],
    ["agent-retry.md", "UX-03", "EDGE-UX-03"],
    ["task-qualification.md", "UX-04", "EDGE-UX-04"],
  ],
};

const COMPANY = {
  label: "Company Brain and specialists",
  traceabilityFile: "company-brain-specialists-traceability.md",
  documents: [
    ["company-brain.md", "CBK-01", "EDGE-CBK-01"],
    ["company-brain-evidence.md", "CBE-01", "EDGE-CBE-01"],
    ["evidence-findings.md", "CBE-04", "EDGE-CBE-04"],
    ["specialist-runtime.md", "CBS-01", "EDGE-CBS-01"],
    ["specialist-assignments.md", "CBA-01", "EDGE-CBA-01"],
    ["specialist-cooperation.md", "CBC-01", "EDGE-CBC-01"],
    ["stand-maintenance.md", "CBO-01", "EDGE-CBO-01"],
    ["company-brain-specialists-qualification.md", "CBX-01", "EDGE-CBX-01"],
  ],
};
const SPACES = {
  label: "Multi-project Spaces",
  traceabilityFile: "multi-project-spaces-traceability.md",
  documents: [
    ["multi-project-spaces.md", "SPC-01", "EDGE-SPC-01"],
    ["space-discussions.md", "SDS-01", "EDGE-SDS-01"],
    ["coordinated-release.md", "CRL-01", "EDGE-CRL-01"],
  ],
};
const MEDIA = {
  label: "R3 files and media",
  traceabilityFile: "r3-files-media-traceability.md",
  documents: [
    ["media-questions.md", "MQ-01", "EDGE-MQ-01"],
    ["media-publications.md", "MP-01", "EDGE-MP-01"],
    ["media-review.md", "MRV-01", "EDGE-MRV-01"],
    ["preview-environments.md", "PVE-01", "EDGE-PVE-01"],
  ],
};
const STAGE_D = {
  label: "Stage D execution hosts",
  traceabilityFile: "execution-host-stage-d-traceability.md",
  documents: [
    ["execution-host-enrollment.md", "HEN-01", "EDGE-HEN-01"],
    ["execution-host-channel.md", "HCH-01", "EDGE-HCH-01"],
    ["execution-host-placement.md", "HPL-01", "EDGE-HPL-01"],
    ["execution-host-inventory.md", "HIN-01", "EDGE-HIN-01"],
  ],
};
const ONBOARDING = {
  label: "Native supervisor onboarding",
  traceabilityFile: "execution-host-onboarding-traceability.md",
  documents: [["execution-host-onboarding.md", "ONB-01", "EDGE-ONB-01"]],
};
const HOST_BROWSER_AUTHORIZATION = {
  label: "Personal execution-host browser authorization",
  traceabilityFile: "execution-host-browser-authorization-traceability.md",
  documents: [["execution-host-browser-authorization.md", "HBA-01", "EDGE-HBA-01"]],
};
const REMOTE_OPERATIONAL = {
  label: "Remote operational agents",
  traceabilityFile: "remote-operational-agents-traceability.md",
  documents: [
    ["remote-operational-integrity.md", "ROI-01", "EDGE-ROI-01"],
    ["remote-operational-execution.md", "ROE-01", "EDGE-ROE-01"],
    ["remote-operational-company.md", "ROC-01", "EDGE-ROC-01"],
  ],
};
const REMOTE_PROJECT = {
  label: "Remote project execution",
  traceabilityFile: "remote-project-execution-traceability.md",
  documents: [
    ["remote-project-channel-parity.md", "RPC-01", "EDGE-RPC-01"],
    ["remote-project-source.md", "RPS-01", "EDGE-RPS-01"],
    ["remote-project-workloads.md", "RPW-01", "EDGE-RPW-01"],
  ],
};
const SCRATCH_INPUT_DELIVERY = {
  label: "Scratch input delivery",
  traceabilityFile: "scratch-input-delivery-traceability.md",
  documents: [["scratch-input-delivery.md", "SID-01", "EDGE-SID-01"]],
};
const EXTERNAL_API = {
  label: "External API and MCP",
  traceabilityFile: "external-api-mcp-traceability.md",
  documents: [
    ["external-mcp-transport.md", "EXTM-01", "EDGE-EXTM-01"],
    ["external-personal-hitl.md", "EXTH-01", "EDGE-EXTH-01"],
    ["librarian-task-attachments.md", "LTA-01", "EDGE-LTA-01"],
    ["external-event-claims-and-idempotency.md", "EXTI-01", "EDGE-EXTI-01"],
    ["external-agents-and-schedules.md", "EXAS-01", "EDGE-EXAS-01"],
    ["external-signals-and-subscriptions.md", "EXSG-01", "EDGE-EXSG-01"],
    ["external-personal-workspaces.md", "EXPW-01", "EDGE-EXPW-01"],
  ],
};
const AI_OUTPUT_REPAIR = {
  label: "AI output repair",
  traceabilityFile: "ai-output-repair-traceability.md",
  documents: [
    ["ai-output-repair.md", "AOR-01", "EDGE-AOR-01"],
    ["ai-output-verification.md", "AOV-01", "EDGE-AOV-01"],
    ["rework-session-selection.md", "RWS-01", "EDGE-RWS-01"],
  ],
};
const DIRECT_TASK_ASSIGNMENT = {
  label: "Direct task assignment",
  traceabilityFile: "direct-agent-assignment-traceability.md",
  documents: [
    ["direct-task-assignment.md", "DTA-01", "EDGE-DTA-01"],
    ["direct-agent-continuation.md", "DAC-01", "EDGE-DAC-01"],
    ["direct-agent-routing-automation.md", "DAR-01", "EDGE-DAR-01"],
    ["direct-agent-config-delivery.md", "DAD-01", "EDGE-DAD-01"],
    ["cross-run-branch-continuation.md", "XRB-01", "EDGE-XRB-01"],
  ],
};
const EXECUTION_ISOLATION = {
  label: "Execution isolation",
  traceabilityFile: "execution-isolation-traceability.md",
  documents: [["execution-isolation.md", "ISO-01", "EDGE-ISO-13"]],
};
const PROJECT_AGENT_CONVERSATIONS = {
  label: "Project agent conversations and work history",
  traceabilityFile: "project-agent-conversations-traceability.md",
  documents: [
    ["project-agent-work-history.md", "AWH-01", "EDGE-AWH-01"],
    ["project-agent-conversations.md", "PAC-01", "EDGE-PAC-01"],
    ["project-agent-retrospectives.md", "PAE-01", "EDGE-PAR-01"],
    ["project-agent-improvement.md", "PAI-01", "EDGE-PAI-01"],
  ],
};
const GROUPS = [DIRECT_TASK_ASSIGNMENT, PROJECT_AGENT_CONVERSATIONS, EXECUTION_ISOLATION, AI_OUTPUT_REPAIR, REMOTE_OPERATIONAL, REMOTE_PROJECT, EXTERNAL_API, STAGE_B, M51, RUN_TRACE, LIBRARIAN, OPERATIONAL, AGENT_ACTIVITY, COMPANY, SPACES, MEDIA, STAGE_D, ONBOARDING, HOST_BROWSER_AUTHORIZATION, SCRATCH_INPUT_DELIVERY];

function documentBody(requirement, edge, traceability = "") {
  return `# Fixture\n\n## Purpose\n\nText.\n\n## Domain entities\n\n- Entity.\n\n## State machine\n\nText.\n\n## Process flows\n\nText.\n\n## Expectations\n\n- **${requirement}:** Contract.\n\n## Edge cases\n\n- **${edge}:** Case.\n\n## Linked artifacts\n\n- [Artifact](artifact.md)\n${traceability}`;
}

function traceabilityRows(group) {
  return group.documents
    .map(
      ([, requirement, edge]) =>
        `| ${requirement} | contract | enforcement | IT-${requirement} | Designed |\n| ${edge} | contract | enforcement | IT-${edge} | Designed |`,
    )
    .join("\n");
}

function traceabilityTable(group) {
  return `\n### ${group.label} traceability\n\n| Requirement | Contract | Enforcement | Primary test | Status |\n| --- | --- | --- | --- | --- |\n${traceabilityRows(group)}\n`;
}

async function fixtureRoot() {
  const root = await mkdtemp(join(tmpdir(), "maister-doc-index-"));
  const analytics = join(root, "system-analytics");
  await mkdir(analytics, { recursive: true });
  await mkdir(join(root, "db"));
  await mkdir(join(root, "screens"));
  await mkdir(join(root, "plans"));
  await writeFile(join(root, "db", "README.md"), "# DB\n");
  await writeFile(join(root, "screens", "README.md"), "# Screens\n");
  await writeFile(join(root, "plans", "README.md"), "# Plans\n");
  await writeFile(join(analytics, "artifact.md"), "# Artifact\n");

  const indexed = ["artifact.md"];

  for (const group of GROUPS) {
    for (const [name, requirement, edge] of group.documents) {
      // Stage B keeps its matrix inside one of its own documents; M51 keeps it
      // in a standalone file, so both shapes are exercised.
      const inlineMatrix =
        name === group.traceabilityFile ? traceabilityTable(group) : "";
      await writeFile(
        join(analytics, name),
        documentBody(requirement, edge, inlineMatrix),
      );
      indexed.push(name);
    }

    if (!group.documents.some(([name]) => name === group.traceabilityFile)) {
      await writeFile(
        join(analytics, group.traceabilityFile),
        `# ${group.label} traceability\n${traceabilityTable(group)}`,
      );
      indexed.push(group.traceabilityFile);
    }
  }

  const indexRows = indexed
    .map((name) => `| Fixture | [${name}](${name}) | fixture |`)
    .join("\n");
  await writeFile(
    join(analytics, "README.md"),
    `# Index\n\n| Domain | File | Scope |\n| --- | --- | --- |\n${indexRows}\n`,
  );

  return root;
}

async function withFixture(run) {
  const root = await fixtureRoot();
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("direct task assignment indexes require expectations and edge witnesses across all five documents", async () => {
  await withFixture(async (root) => {
    const matrix = join(root, "system-analytics", DIRECT_TASK_ASSIGNMENT.traceabilityFile);
    await writeFile(matrix, "# No evidence\n");
    const failures = validateDocsIndexes(root).failures.join("\n");
    assert.match(failures, /DTA-01: missing traceability row with primary test/);
    assert.match(failures, /EDGE-XRB-01: missing traceability row with primary test/);
  });
});

test("execution isolation indexes require both the expectation and its edge witness", async () => {
  await withFixture(async (root) => {
    const matrix = join(root, "system-analytics", EXECUTION_ISOLATION.traceabilityFile);
    await writeFile(matrix, "# No evidence\n");
    const failures = validateDocsIndexes(root).failures.join("\n");
    assert.match(failures, /ISO-01: missing traceability row with primary test/);
    assert.match(failures, /EDGE-ISO-13: missing traceability row with primary test/);
  });
});

test("accepts a complete, indexed Stage B specification fixture", async () => {
  await withFixture(async (root) => {
    assert.deepEqual(validateStageBAnalytics(join(root, "system-analytics")), []);
    assert.deepEqual(validateDocsIndexes(root).failures, []);
  });
});

test("accepts a complete, indexed M51 specification fixture", async () => {
  await withFixture(async (root) => {
    assert.deepEqual(validateM51Analytics(join(root, "system-analytics")), []);
  });
});

test("accepts a complete, indexed Run trace specification fixture", async () => {
  await withFixture(async (root) => {
    assert.deepEqual(validateRunTraceAnalytics(join(root, "system-analytics")), []);
  });
});

test("accepts a complete, indexed Librarian specification fixture", async () => {
  await withFixture(async (root) => {
    assert.deepEqual(validateLibrarianAnalytics(join(root, "system-analytics")), []);
    assert.deepEqual(validateDocsIndexes(root).failures, []);
  });
});

test("rejects a missing Librarian document and an LMM id with no matrix row", async () => {
  await withFixture(async (root) => {
    const analytics = join(root, "system-analytics");
    await rm(join(analytics, "task-clarifications.md"));
    const matrix = join(analytics, "librarian-traceability.md");
    const current = await readFile(matrix, "utf8");
    await writeFile(
      matrix,
      current.replace("| LMM-01 | contract | enforcement | IT-LMM-01 | Designed |\n", ""),
    );
    const failures = validateLibrarianAnalytics(analytics).join("\n");
    assert.match(failures, /task-clarifications\.md: missing Librarian analytics document/);
    assert.match(failures, /LMM-01: missing traceability row with primary test/);
    assert.deepEqual(validateM51Analytics(analytics), []);
  });
});

test("rejects a TRC requirement with no row in the run-trace matrix", async () => {
  await withFixture(async (root) => {
    const analytics = join(root, "system-analytics");
    const matrix = join(analytics, "run-trace.md");
    const current = await readFile(matrix, "utf8");
    await writeFile(
      matrix,
      current.replace("| TRC-01 | contract | enforcement | IT-TRC-01 | Designed |\n", ""),
    );
    const failures = validateRunTraceAnalytics(analytics).join("\n");
    assert.match(failures, /TRC-01: missing traceability row with primary test/);
    // The other groups keep their own documents; a TRC edit is not their problem.
    assert.deepEqual(validateStageBAnalytics(analytics), []);
  });
});

test("rejects a TRC traceability row whose primary test cell is blank", async () => {
  await withFixture(async (root) => {
    const analytics = join(root, "system-analytics");
    const matrix = join(analytics, "run-trace.md");
    const current = await readFile(matrix, "utf8");
    await writeFile(
      matrix,
      current.replace(
        "| EDGE-TRC-01 | contract | enforcement | IT-EDGE-TRC-01 | Designed |",
        "| EDGE-TRC-01 | contract | enforcement |   | Designed |",
      ),
    );
    const failures = validateRunTraceAnalytics(analytics).join("\n");
    assert.match(failures, /EDGE-TRC-01: missing traceability row with primary test/);
  });
});

test("accepts aligned Markdown traceability tables", async () => {
  await withFixture(async (root) => {
    const cutover = join(
      root,
      "system-analytics",
      "execution-data-cutover.md",
    );
    const current = await readFile(cutover, "utf8");
    const aligned = current.replaceAll(
      "| EVT-01 | contract | enforcement | IT-EVT-01 | Designed |",
      "| EVT-01      | contract | enforcement | IT-EVT-01 | Designed |",
    );

    await writeFile(cutover, aligned);

    assert.deepEqual(
      validateStageBAnalytics(join(root, "system-analytics")),
      [],
    );
  });
});

test("rejects missing R5 sections and excess expectation bullets", async () => {
  await withFixture(async (root) => {
    const analytics = join(root, "system-analytics");
    await writeFile(
      join(analytics, "execution-event-plane.md"),
      documentBody("EVT-01", "EDGE-EVT-01").replace("## State machine\n\nText.\n\n", "").replace(
        "- **EVT-01:** Contract.",
        Array.from({ length: 13 }, () => "- **EVT-01:** Contract.").join("\n"),
      ),
    );
    const failures = validateStageBAnalytics(analytics).join("\n");
    assert.match(failures, /missing R5 section State machine/);
    assert.match(failures, /Expectations has 13 bullets/);
  });
});

test("rejects duplicate requirements, a missing primary test, and broken artifacts", async () => {
  await withFixture(async (root) => {
    const analytics = join(root, "system-analytics");
    const eventPath = join(analytics, "execution-event-plane.md");
    await writeFile(
      eventPath,
      documentBody("EVT-01", "EDGE-EVT-01").replace(
        "[Artifact](artifact.md)",
        "[Artifact](missing.md)",
      ),
    );
    await writeFile(
      join(analytics, "execution-prompt-lifecycle.md"),
      documentBody("EVT-01", "EDGE-PRM-01"),
    );
    const cutover = join(analytics, "execution-data-cutover.md");
    const current = await readFile(cutover, "utf8");
    await writeFile(cutover, current.replace("| EVT-01 | contract | enforcement | IT-EVT-01 | Designed |\n", ""));
    const failures = validateStageBAnalytics(analytics).join("\n");
    assert.match(failures, /duplicate Stage B requirement ID EVT-01/);
    assert.match(failures, /EVT-01: missing traceability row with primary test/);
    assert.match(failures, /broken linked artifact missing.md/);
  });
});

test("rejects a missing M51 analytics document, naming the M51 group", async () => {
  await withFixture(async (root) => {
    const analytics = join(root, "system-analytics");
    await rm(join(analytics, "attention.md"));
    const failures = validateM51Analytics(analytics).join("\n");
    assert.match(failures, /attention\.md: missing M51 analytics document/);
    // The Stage B group must not notice an M51 document at all.
    assert.deepEqual(validateStageBAnalytics(analytics), []);
  });
});

test("rejects an M51 requirement with no row in m51-traceability.md", async () => {
  await withFixture(async (root) => {
    const analytics = join(root, "system-analytics");
    const matrix = join(analytics, "m51-traceability.md");
    const current = await readFile(matrix, "utf8");
    await writeFile(
      matrix,
      current.replace("| STG-01 | contract | enforcement | IT-STG-01 | Designed |\n", ""),
    );
    const failures = validateM51Analytics(analytics).join("\n");
    assert.match(failures, /STG-01: missing traceability row with primary test/);
  });
});

test("rejects an M51 traceability row whose primary test cell is blank", async () => {
  await withFixture(async (root) => {
    const analytics = join(root, "system-analytics");
    const matrix = join(analytics, "m51-traceability.md");
    const current = await readFile(matrix, "utf8");
    await writeFile(
      matrix,
      current.replace(
        "| ATN-01 | contract | enforcement | IT-ATN-01 | Designed |",
        "| ATN-01 | contract | enforcement |   | Designed |",
      ),
    );
    const failures = validateM51Analytics(analytics).join("\n");
    assert.match(failures, /ATN-01: missing traceability row with primary test/);
  });
});

test("labels duplicate ids with their own group", async () => {
  await withFixture(async (root) => {
    const analytics = join(root, "system-analytics");
    await writeFile(
      join(analytics, "attention.md"),
      documentBody("STG-01", "EDGE-ATN-01"),
    );
    const failures = validateM51Analytics(analytics).join("\n");
    assert.match(failures, /duplicate M51 requirement ID STG-01/);
    assert.doesNotMatch(failures, /Stage B/);
  });
});

test("validateAnalyticsGroup reports a group with no documents on disk", async () => {
  await withFixture(async (root) => {
    const failures = validateAnalyticsGroup(join(root, "system-analytics"), {
      label: "Fictional",
      documents: ["nope.md"],
      prefixes: ["ZZZ"],
      traceabilityFile: "nope-traceability.md",
    });
    assert.match(failures.join("\n"), /nope\.md: missing Fictional analytics document/);
  });
});

test("rejects an unindexed analytics document", async () => {
  await withFixture(async (root) => {
    const readme = join(root, "system-analytics", "README.md");
    const current = await readFile(readme, "utf8");
    await writeFile(readme, current.replace("| Fixture | [execution-event-plane.md](execution-event-plane.md) | fixture |\n", ""));
    const failures = validateDocsIndexes(root).failures.join("\n");
    assert.match(failures, /execution-event-plane.md is not linked/);
  });
});

test("rejects a 13th indented bullet inside remote operational Expectations under R5a", async () => {
  await withFixture(async (root) => {
    const analytics = join(root, "system-analytics");
    const doc = join(analytics, "remote-operational-integrity.md");
    const current = await readFile(doc, "utf8");
    const twelveWithNested = [
      ...Array.from({ length: 12 }, (_, i) => `- **ROI-${String(i + 1).padStart(2, "0")}:** Contract.`),
      "  - Nested 13th bullet that violates R5a.",
    ].join("\n");
    await writeFile(doc, current.replace("- **ROI-01:** Contract.", twelveWithNested));
    const failures = validateDocsIndexes(root).failures.join("\n");
    assert.match(failures, /remote-operational-integrity\.md: Expectations has 13 bullets; maximum is 12/);
  });
});

test("company specifications are enforced by the registered documentation command", async () => {
  await withFixture(async (root) => {
    const document = join(root, "system-analytics", "specialist-cooperation.md");
    const current = await readFile(document, "utf8");
    await writeFile(document, current.replace("## State machine", "## Missing section"));
    assert.match(validateDocsIndexes(root).failures.join("\n"), /specialist-cooperation.*missing R5 section State machine/);
  });
});
