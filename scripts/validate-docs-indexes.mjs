#!/usr/bin/env node
// Validates canonical documentation indexes and the Stage B execution-data
// specifications. Requirement IDs, expectation caps, linked artifacts, and
// primary test ownership are documentation contracts, not optional prose.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { COVERAGE_GROUPS } from "./validate-requirement-coverage.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, "..");
export const docsRoot = join(repoRoot, "docs");

const INDEXED = [
  ["system-analytics", false],
  ["db", false],
  ["screens", true],
  ["plans", false],
];

const STAGE_B_GROUP = {
  label: "Stage B",
  documents: [
    "execution-event-plane.md",
    "execution-prompt-lifecycle.md",
    "execution-runtime-objects.md",
    "execution-data-cutover.md",
  ],
  prefixes: ["EVT", "PRM", "OBJ", "CUT"],
  traceabilityFile: "execution-data-cutover.md",
};

const M51_GROUP = {
  label: "M51",
  documents: [
    "work-stages.md",
    "attention.md",
    "home-navigation.md",
    "notifications.md",
  ],
  prefixes: ["STG", "ATN", "NAV", "NTF"],
  traceabilityFile: "m51-traceability.md",
};

// A single-document group: `execution-prompt-lifecycle.md` is already at the
// 12-bullet Expectations cap, and `artifacts.md`/`runs.md` are over it, so the
// TRC contract cannot be hosted by an existing document without failing here.
const RUN_TRACE_GROUP = {
  label: "Run trace",
  documents: ["run-trace.md"],
  prefixes: ["TRC"],
  traceabilityFile: "run-trace.md",
};

// The personal librarian's seven owning documents. Each prefix is one domain;
// the matrix is a standalone file like M51's, and it additionally maps the
// brief's LIB/L ids — rows the requirement regex never matches.
export const LIBRARIAN_GROUP = {
  label: "Librarian",
  documents: [
    "librarian-conversation.md",
    "librarian-authority.md",
    "librarian-operations.md",
    "task-statements.md",
    "task-clarifications.md",
    "librarian-memory.md",
    "librarian-surface.md",
  ],
  prefixes: ["LCV", "LAU", "LOP", "TST", "CLR", "LMM", "LUI"],
  traceabilityFile: "librarian-traceability.md",
};

export const SPACES_GROUP = {
  label: "Multi-project Spaces",
  documents: [
    "multi-project-spaces.md",
    "space-discussions.md",
    "coordinated-release.md",
  ],
  prefixes: ["SPC", "SDS", "CRL"],
  traceabilityFile: "multi-project-spaces-traceability.md",
};

const stageDGroup = COVERAGE_GROUPS["stage-d"];

const onboardingGroup = COVERAGE_GROUPS["supervisor-onboarding"];
const hostBrowserAuthorizationGroup = COVERAGE_GROUPS["host-browser-authorization"];
const scratchInputDeliveryGroup = COVERAGE_GROUPS["scratch-input-delivery"];

const ANALYTICS_GROUPS = [
  {
    ...COVERAGE_GROUPS["project-agent-conversations"],
    traceabilityFile: basename(COVERAGE_GROUPS["project-agent-conversations"].matrixPath),
  },
  {
    ...COVERAGE_GROUPS["direct-task-assignment"],
    traceabilityFile: basename(COVERAGE_GROUPS["direct-task-assignment"].matrixPath),
  },
  {
    ...COVERAGE_GROUPS["execution-isolation"],
    traceabilityFile: basename(COVERAGE_GROUPS["execution-isolation"].matrixPath),
  },
  {
    ...COVERAGE_GROUPS["ai-output-repair"],
    traceabilityFile: basename(COVERAGE_GROUPS["ai-output-repair"].matrixPath),
  },
  {
    ...COVERAGE_GROUPS["remote-operational-agents"],
    traceabilityFile: basename(COVERAGE_GROUPS["remote-operational-agents"].matrixPath),
  },
  {
    ...COVERAGE_GROUPS["remote-project-execution"],
    traceabilityFile: basename(COVERAGE_GROUPS["remote-project-execution"].matrixPath),
  },
  {
    ...scratchInputDeliveryGroup,
    traceabilityFile: basename(scratchInputDeliveryGroup.matrixPath),
  },
  {
    ...COVERAGE_GROUPS["external-api-mcp"],
    traceabilityFile: basename(COVERAGE_GROUPS["external-api-mcp"].matrixPath),
  },
  {
    ...hostBrowserAuthorizationGroup,
    traceabilityFile: basename(hostBrowserAuthorizationGroup.matrixPath),
  },
  {
    ...onboardingGroup,
    traceabilityFile: basename(onboardingGroup.matrixPath),
  },
  {
    ...COVERAGE_GROUPS["r3-files-media"],
    traceabilityFile: basename(COVERAGE_GROUPS["r3-files-media"].matrixPath),
  },
  {
    ...stageDGroup,
    traceabilityFile: basename(stageDGroup.matrixPath),
  },
  {
    ...COVERAGE_GROUPS["company-brain-specialists"],
    traceabilityFile: basename(COVERAGE_GROUPS["company-brain-specialists"].matrixPath),
  },
  {
    label: "Agent activity",
    documents: ["agent-activity-history.md", "agent-incidents.md", "agent-retry.md", "task-qualification.md"],
    prefixes: ["UX"],
    traceabilityFile: "agent-activity-traceability.md",
  },
  {
    label: "Operational agents",
    documents: ["operational-agents.md", "operational-agent-results.md", "operational-agent-lifecycle.md"],
    prefixes: ["OPA", "OPR", "OPL"],
    traceabilityFile: "operational-agents-traceability.md",
  },
  STAGE_B_GROUP,
  M51_GROUP,
  RUN_TRACE_GROUP,
  LIBRARIAN_GROUP,
  SPACES_GROUP,
];

const R5_SECTIONS = [
  "Purpose",
  "Domain entities",
  "State machine",
  "Process flows",
  "Expectations",
  "Edge cases",
  "Linked artifacts",
];

function walkMd(dir, recursive) {
  const out = [];
  for (const ent of readdirSync(dir)) {
    if (ent.startsWith(".")) continue;
    const full = join(dir, ent);
    if (statSync(full).isDirectory()) {
      if (recursive) out.push(...walkMd(full, true));
    } else if (ent.endsWith(".md")) {
      out.push(full);
    }
  }
  return out;
}

function escapedRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function markdownSection(content, title) {
  const match = content.match(
    new RegExp(
      `^## ${escapedRegex(title)}[ \\t]*$([\\s\\S]*?)(?=^## |(?![\\s\\S]))`,
      "m",
    ),
  );
  return match?.[1] ?? null;
}

function requirementIds(section, prefixes) {
  const re = new RegExp(
    `^[ \\t]*- \\*\\*((?:${prefixes.join("|")})-\\d{2}):\\*\\*`,
    "gm",
  );
  return [...section.matchAll(re)].map((match) => match[1]);
}

function edgeIds(section, prefixes) {
  const re = new RegExp(
    `\\*\\*(EDGE-(?:${prefixes.join("|")})-\\d{2}):\\*\\*`,
    "g",
  );
  return [...section.matchAll(re)].map((match) => match[1]);
}

function linkedArtifacts(content, file) {
  const linked = markdownSection(content, "Linked artifacts");
  if (linked === null) return [`${file}: missing Linked artifacts section`];

  const failures = [];
  for (const match of linked.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g)) {
    const target = match[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    if (!existsSync(resolve(dirname(file), target))) {
      failures.push(`${file}: broken linked artifact ${target}`);
    }
  }
  return failures;
}

export function validateAnalyticsGroup(analyticsRoot, group) {
  const { label, documents, prefixes, traceabilityFile } = group;
  const failures = [];
  const allRequirementIds = [];
  const allEdgeIds = [];

  for (const name of documents) {
    const file = join(analyticsRoot, name);
    if (!existsSync(file)) {
      failures.push(`${file}: missing ${label} analytics document`);
      continue;
    }

    const content = readFileSync(file, "utf8");
    for (const section of R5_SECTIONS) {
      if (markdownSection(content, section) === null) {
        failures.push(`${file}: missing R5 section ${section}`);
      }
    }

    const expectations = markdownSection(content, "Expectations");
    if (expectations !== null) {
      const count = expectations.match(/^[ \t]*- /gm)?.length ?? 0;
      if (count > 12) {
        failures.push(`${file}: Expectations has ${count} bullets; maximum is 12`);
      }
      allRequirementIds.push(...requirementIds(expectations, prefixes));
    }

    const edgeCases = markdownSection(content, "Edge cases");
    if (edgeCases !== null) allEdgeIds.push(...edgeIds(edgeCases, prefixes));
    failures.push(...linkedArtifacts(content, file));
  }

  const allIds = [...allRequirementIds, ...allEdgeIds];
  for (const id of allIds) {
    if (allIds.filter((candidate) => candidate === id).length > 1) {
      failures.push(`duplicate ${label} requirement ID ${id}`);
    }
  }

  const traceabilityPath = join(analyticsRoot, traceabilityFile);
  const traceability = existsSync(traceabilityPath)
    ? readFileSync(traceabilityPath, "utf8")
    : "";
  for (const id of allIds) {
    const row = new RegExp(
      `^\\|\\s*${escapedRegex(id)}\\s*\\|[^|]+\\|[^|]+\\|([^|]+)\\|[^|]+\\|\\s*$`,
      "m",
    ).exec(traceability);
    if (!row || row[1].trim().length === 0) {
      failures.push(`${id}: missing traceability row with primary test`);
    }
  }

  return failures;
}

export function validateStageBAnalytics(analyticsRoot) {
  return validateAnalyticsGroup(analyticsRoot, STAGE_B_GROUP);
}

export function validateM51Analytics(analyticsRoot) {
  return validateAnalyticsGroup(analyticsRoot, M51_GROUP);
}

export function validateRunTraceAnalytics(analyticsRoot) {
  return validateAnalyticsGroup(analyticsRoot, RUN_TRACE_GROUP);
}

export function validateLibrarianAnalytics(analyticsRoot) {
  return validateAnalyticsGroup(analyticsRoot, LIBRARIAN_GROUP);
}

export function validateSpacesAnalytics(analyticsRoot) {
  return validateAnalyticsGroup(analyticsRoot, SPACES_GROUP);
}

export function validateDocsIndexes(root = docsRoot) {
  const failures = [];
  let checked = 0;

  for (const [dirName, recursive] of INDEXED) {
    const dir = join(root, dirName);
    const readmePath = join(dir, "README.md");
    let readme;
    try {
      readme = readFileSync(readmePath, "utf8");
    } catch {
      failures.push(`${relative(repoRoot, readmePath)} is missing`);
      continue;
    }
    for (const file of walkMd(dir, recursive)) {
      const rel = relative(dir, file);
      if (rel === "README.md" || rel.endsWith("/README.md")) continue;
      checked += 1;
      if (!readme.includes(`](${rel})`)) {
        failures.push(
          `${relative(repoRoot, file)} is not linked from ${relative(repoRoot, readmePath)}`,
        );
      }
    }
  }

  for (const group of ANALYTICS_GROUPS) {
    failures.push(
      ...validateAnalyticsGroup(join(root, "system-analytics"), group),
    );
  }
  return { checked, failures };
}

function main() {
  const { checked, failures } = validateDocsIndexes();
  if (failures.length === 0) {
    console.log(
      `validate-docs-indexes: ${checked} file(s) indexed across ${INDEXED.length} canonical README(s)`,
    );
    return 0;
  }

  console.error(`validate-docs-indexes: ${failures.length} failure(s):`);
  for (const failure of failures) console.error(`  ${failure}`);
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
