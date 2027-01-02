#!/usr/bin/env node
// Bidirectional coverage gate for a requirement group (generalized from the M51
// gate, plan T0.14 of the librarian release).
//
// The docs validator already proves every declared requirement has a traceability
// row with a primary test. That is one direction. This script closes the other:
//
//   forward  — every requirement/edge id names at least one enforcing task;
//   backward — every implementation task defined by the plan is named by at
//              least one requirement row.
//
// An orphan on either side is a planning defect: a requirement nothing builds,
// or a task that answers to no contract.
//
// A row whose Status is `Implemented` must also cite primary tests that resolve
// to real test titles in the suite. A `Planned` row names the test the owning
// phase will write; resolving it before that phase lands would make the gate red
// by construction during the specification phase. Release qualification can
// require every citation before promoting its final evidence-gated rows.
//
// Usage: node scripts/validate-requirement-coverage.mjs --group m51|librarian
// Exit 2 on failure so a Stop hook can block.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, "..");
const analyticsRoot = join(repoRoot, "docs", "system-analytics");

export const COVERAGE_GROUPS = {
  "direct-task-assignment": {
    label: "Direct task assignment",
    validateInventory: directAssignmentInventory,
    requireRunnableCases: true,
    planPath: ".ai-factory/plans/feature-direct-task-assignment-to-project-agents.md",
    documents: [
      "direct-task-assignment.md",
      "direct-agent-continuation.md",
      "direct-agent-routing-automation.md",
      "direct-agent-config-delivery.md",
      "cross-run-branch-continuation.md",
    ],
    prefixes: ["DTA", "DAC", "DAR", "DAD", "XRB"],
    matrixPath: "docs/system-analytics/direct-agent-assignment-traceability.md",
    implementationPhases: /^T(?!01[a-c]$)\d+[a-z]?$/,
    requireCheckedTasks: true,
    testRoots: ["web", "mcp", "supervisor", "runtime", "scripts"],
  },
  "project-agent-conversations": {
    requireRunnableCases: true,
    allowMultipleCases: true,
    label: "Project agent conversations and work history",
    planPath: ".ai-factory/plans/feature-project-agent-conversations-and-work-history.md",
    documents: [
      "project-agent-work-history.md",
      "project-agent-conversations.md",
      "project-agent-retrospectives.md",
      "project-agent-improvement.md",
    ],
    prefixes: ["AWH", "PAC", "PAE", "PAR", "PAI"],
    matrixPath: "docs/system-analytics/project-agent-conversations-traceability.md",
    implementationPhases: /^T(?:0[4-9]|[12]\d|3\d)[a-z]?$/,
    requireCheckedTasks: true,
    testRoots: ["web", "supervisor", "runtime", "mcp", "scripts"],
    validateInventory: projectAgentConversationInventory,
  },
  "execution-isolation": {
    label: "Execution isolation",
    planPath: ".ai-factory/plans/codex-multihost-agent-isolation.md",
    documents: ["execution-isolation.md"],
    prefixes: ["ISO"],
    matrixPath: "docs/system-analytics/execution-isolation-traceability.md",
    implementationPhases: /^T\d+[a-z]?$/,
    requireCheckedTasks: true,
    testRoots: ["runtime", "web", "supervisor", "mcp", "scripts"],
    validateInventory: executionIsolationInventory,
  },
  "ai-output-repair": {
    label: "AI output repair",
    planPath: ".ai-factory/plans/ai_output_repair_plan.md",
    documents: [
      "ai-output-repair.md",
      "ai-output-verification.md",
      "rework-session-selection.md",
    ],
    prefixes: ["AOR", "AOV", "RWS"],
    matrixPath: "docs/system-analytics/ai-output-repair-traceability.md",
    implementationPhases: /^T(?:0[4-9]|1\d|2[0-6])$/,
    testRoots: ["web", "supervisor", "mcp", "scripts"],
  },
  "remote-operational-agents": {
    label: "Remote operational agents",
    planPath: ".ai-factory/plans/codex-remote-operational-agents-rpe.md",
    documents: [
      "remote-operational-integrity.md",
      "remote-operational-execution.md",
      "remote-operational-company.md",
    ],
    prefixes: ["ROI", "ROE", "ROC"],
    matrixPath: "docs/system-analytics/remote-operational-agents-traceability.md",
    implementationPhases: /^T(?:0[5-9]|[1-3]\d|4[0-5])$/,
    testRoots: ["runtime", "web", "supervisor", "mcp", "scripts", "stand-connector/test"],
  },
  "remote-project-execution": {
    label: "Remote project execution",
    planPath: ".ai-factory/plans/feature-remote-project-execution.md",
    documents: [
      "remote-project-channel-parity.md",
      "remote-project-source.md",
      "remote-project-workloads.md",
    ],
    prefixes: ["RPC", "RPS", "RPW"],
    matrixPath: "docs/system-analytics/remote-project-execution-traceability.md",
    requireAllTitles: true,
    implementationPhases: /^T(?:0[5-9]|06b|1[0-9]|20b|[2-4][0-9]|5[0-3])$/,
    testRoots: ["runtime", "web", "supervisor", "mcp", "scripts"],
  },
  "external-api-mcp": {
    label: "External API and MCP",
    planPath: ".ai-factory/plans/feature-external-api-mcp-p0-p1.md",
    documents: [
      "external-mcp-transport.md",
      "external-personal-hitl.md",
      "librarian-task-attachments.md",
      "external-event-claims-and-idempotency.md",
      "external-agents-and-schedules.md",
      "external-signals-and-subscriptions.md",
      "external-personal-workspaces.md",
    ],
    prefixes: ["EXTM", "EXTH", "LTA", "EXTI", "EXAS", "EXSG", "EXPW"],
    matrixPath: "docs/system-analytics/external-api-mcp-traceability.md",
    implementationPhases: /^T(?:0[5-9]|[1-4]\d|5[0-5])$/,
    testRoots: ["web", "mcp", "supervisor", "scripts"],
  },
  "knowledge-workspace": {
    label: "Shared Knowledge workspace",
    planPath: ".ai-factory/plans/feature-shared-knowledge-workspace.md",
    documents: ["shared-knowledge-workspace.md"],
    prefixes: ["KW"],
    matrixPath: "docs/system-analytics/shared-knowledge-workspace.md",
    implementationPhases: /^T[2-8][a-z]?$/,
    testRoots: ["web"],
  },
  "r3-files-media": {
    label: "R3 files and media",
    planPath: ".ai-factory/plans/feature-r3-files-media-visual-review.md",
    documents: ["media-questions.md", "media-publications.md", "media-review.md", "preview-environments.md"],
    prefixes: ["MQ", "MP", "MRV", "PVE"],
    matrixPath: "docs/system-analytics/r3-files-media-traceability.md",
    implementationPhases: /^T(?:0[4-9]|[12]\d|3[0-5])$/,
    testRoots: ["web", "supervisor", "mcp", "scripts"],
  },
  "clipboard-image-paste": {
    label: "Clipboard image paste across dialogue surfaces",
    planPath: ".ai-factory/plans/paste_image_clipboard_support.md",
    documents: ["clipboard-image-paste.md"],
    prefixes: ["CLIP"],
    matrixPath: "docs/system-analytics/clipboard-image-paste-traceability.md",
    implementationPhases: /^T(?:0[1-9]|1[0-5])$/,
    testRoots: ["web"],
  },
  "stage-d": {
    label: "Stage D execution hosts",
    planPath: ".ai-factory/plans/feature-stage-d-supervisor-enrollment-placement.md",
    documents: [
      "execution-host-enrollment.md",
      "execution-host-channel.md",
      "execution-host-placement.md",
      "execution-host-inventory.md",
    ],
    prefixes: ["HEN", "HCH", "HPL", "HIN"],
    matrixPath: "docs/system-analytics/execution-host-stage-d-traceability.md",
    implementationPhases: /^T(?:0\d|1\d|2[0-4])$/,
    testRoots: ["web", "supervisor", "mcp", "scripts"],
  },
  "supervisor-onboarding": {
    label: "Native supervisor onboarding",
    planPath: ".ai-factory/plans/feature-supervisor-onboarding.md",
    documents: ["execution-host-onboarding.md"],
    prefixes: ["ONB"],
    matrixPath: "docs/system-analytics/execution-host-onboarding-traceability.md",
    implementationPhases: /^T(?:0[0-9]|1[0-4]|01b)$/,
    testRoots: ["web", "supervisor", "mcp", "scripts"],
  },
  "host-browser-authorization": {
    label: "Personal execution-host browser authorization",
    planPath: ".ai-factory/plans/feature-personal-host-browser-authorization.md",
    documents: ["execution-host-browser-authorization.md"],
    prefixes: ["HBA"],
    matrixPath: "docs/system-analytics/execution-host-browser-authorization-traceability.md",
    implementationPhases: /^T(?:0[1-9]|1\d|2[0-4])$/,
    testRoots: ["web", "supervisor", "scripts"],
  },
  "scratch-input-delivery": {
    label: "Scratch input delivery",
    planPath: ".ai-factory/plans/feature-scratch-run-input-delivery.md",
    documents: ["scratch-input-delivery.md"],
    prefixes: ["SID"],
    matrixPath: "docs/system-analytics/scratch-input-delivery-traceability.md",
    implementationPhases: /^T(?:0[6-9]|[12]\d|3[0-2])$/,
    testRoots: ["web", "supervisor", "runtime", "scripts"],
  },
  "oidc-federation": {
    label: "OIDC and OAuth2 federation",
    planPath: ".ai-factory/plans/oidc_provider_support_plan.md",
    documents: ["oidc-federation.md"],
    prefixes: ["OIDC"],
    matrixPath: "docs/system-analytics/oidc-federation-traceability.md",
    implementationPhases: /^T(?:0[6-9]|1\d|2[0-5])$/,
    testRoots: ["web"],
  },
  "multi-project-spaces": {
    label: "Multi-project Spaces",
    planPath: ".ai-factory/plans/feature-multi-project-spaces.md",
    documents: ["multi-project-spaces.md", "space-discussions.md", "coordinated-release.md"],
    prefixes: ["SPC", "SDS", "CRL"],
    matrixPath: "docs/system-analytics/multi-project-spaces-traceability.md",
    implementationPhases: /^T(?:0[4-9]|1\d|2[0-5])$/,
    testRoots: ["web", "scripts"],
  },
  "ui-compliance": {
    label: "B-scope Web UI compliance",
    planPath: ".ai-factory/plans/ui_compliance_styling_plan.md",
    matrixPath: ".ai-factory/specs/ui-compliance-styling-b-scope.md",
  },
  "studio-catalog": {
    label: "Studio catalog and session delivery",
    planPath: ".ai-factory/plans/feature-studio-catalog-imports.md",
    documents: ["flow-studio.md", "local-packages.md", "capabilities.md", "mcp-management.md", "agents.md", "execution-hosts.md", "hitl.md", "librarian-surface.md", "assignments.md"],
    prefixes: ["CAT", "CAP", "HST", "ASK"],
    matrixPath: "docs/system-analytics/studio-catalog-traceability.md",
    implementationPhases: /^T(?:0[3-9]|1\d|2[0-6])$/,
    testRoots: ["web", "supervisor", "mcp"],
  },
  "company-brain-specialists": {
    label: "Company Brain and specialists",
    planPath: ".ai-factory/plans/codex-company-brain-specialist-assignments.md",
    documents: [
      "company-brain.md", "company-brain-evidence.md", "evidence-findings.md",
      "specialist-runtime.md", "specialist-assignments.md", "specialist-cooperation.md",
      "stand-maintenance.md", "company-brain-specialists-qualification.md",
    ],
    prefixes: ["CBK", "CBE", "CBS", "CBA", "CBC", "CBO", "CBU", "CBX"],
    matrixPath: "docs/system-analytics/company-brain-specialists-traceability.md",
    implementationPhases: /^T(?:04\.1|(?:0[5-9]|[1-3]\d|4[0-3])(?:\.\d+)?)$/,
    testRoots: ["web", "supervisor", "mcp", "scripts", "stand-connector/test"],
  },
  "run-peek": {
    label: "Child Run peek",
    planPath: ".ai-factory/plans/child-run-peek-navigation.md",
    documents: ["run-peek-navigation.md", "run-peek-data.md"],
    prefixes: ["PKN", "PKD"],
    matrixPath: "docs/system-analytics/run-peek-traceability.md",
    implementationPhases: /^T[2-8]$/,
    testRoots: ["web"],
  },
  "agent-activity": {
    label: "Agent activity and qualification",
    planPath: ".ai-factory/plans/feature-operational-agent-kind.md",
    documents: ["agent-activity-history.md", "agent-incidents.md", "agent-retry.md", "task-qualification.md"],
    prefixes: ["UX"],
    matrixPath: "docs/system-analytics/agent-activity-traceability.md",
    implementationPhases: /^UX-T(?:0[5-9]|1[0-4]|19|2[0-3]|2[5-9]|3[0-3])$/,
    testRoots: ["web", "supervisor", "mcp"],
  },
  "project-config": {
    label: "Project configuration persistence",
    planPath: ".ai-factory/plans/project-config-git-workflow.md",
    documents: ["project-config-persistence.md"],
    prefixes: ["CPC"],
    matrixPath: "docs/system-analytics/project-config-persistence-traceability.md",
    implementationPhases: /^T(?:[2-9]|14)\./,
    testRoots: ["web"],
  },
  "operational-agents": {
    label: "Operational agents",
    planPath: ".ai-factory/plans/feature-operational-agent-kind.md",
    documents: ["operational-agents.md", "operational-agent-results.md", "operational-agent-lifecycle.md"],
    prefixes: ["OPA", "OPR", "OPL"],
    matrixPath: "docs/system-analytics/operational-agents-traceability.md",
    implementationPhases: /^T(?:[4-9]|1[0-8])$/,
    testRoots: ["web", "supervisor", "mcp"],
  },
  "operational-preparation-recovery": {
    label: "Operational preparation recovery",
    planPath: ".ai-factory/plans/feature-operational-preparation-recovery.md",
    documents: [
      "operational-agents.md",
      "agent-preparation.md",
      "execution-hosts.md",
      "agent-retry.md",
      "operational-agent-lifecycle.md",
      "agent-incidents.md",
      "workbench-git.md",
    ],
    prefixes: ["APR"],
    matrixPath: "docs/system-analytics/agent-preparation.md",
    implementationPhases: /^T(?:[2-9]|1[0-5])$/,
    testRoots: ["web", "supervisor"],
  },
  m51: {
    label: "M51",
    planPath: ".ai-factory/plans/feature-m51-see-everything.md",
    documents: [
      "work-stages.md",
      "attention.md",
      "home-navigation.md",
      "notifications.md",
    ],
    prefixes: ["STG", "ATN", "NAV", "NTF"],
    matrixPath: "docs/system-analytics/m51-traceability.md",
    // Phases 1-7 build things. Phase 0 writes the specifications the
    // requirements live in, and phase 8 reconciles them.
    implementationPhases: /^T[1-7]\./,
    testRoots: ["web"],
  },
  librarian: {
    label: "Librarian",
    planPath: ".ai-factory/plans/claude-peaceful-lamport-84s9c3.md",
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
    matrixPath: "docs/system-analytics/librarian-traceability.md",
    // Phase 0 writes the specifications and phase 7 qualifies them.
    implementationPhases: /^T[1-6]\./,
    testRoots: ["web", "supervisor", "mcp"],
  },
};

function markdownSection(content, title) {
  const match = content.match(
    new RegExp(`^## ${title}[ \\t]*$([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m"),
  );
  return match?.[1] ?? null;
}

export function declaredIds(documentSources, prefixes) {
  const ids = [];
  const group = prefixes.join("|");

  for (const content of documentSources) {
    const expectations = markdownSection(content, "Expectations") ?? "";
    const edges = markdownSection(content, "Edge cases") ?? "";

    for (const m of expectations.matchAll(
      new RegExp(`^[ \\t]*- \\*\\*((?:${group})-\\d{2}):\\*\\*`, "gm"),
    )) {
      ids.push(m[1]);
    }
    for (const m of edges.matchAll(
      new RegExp(`\\*\\*(EDGE-(?:${group})-\\d{2}):\\*\\*`, "g"),
    )) {
      ids.push(m[1]);
    }
  }
  return ids;
}

export function matrixRows(src, prefixes) {
  const rows = new Map();
  const rowRe = new RegExp(
    `^\\|\\s*((?:EDGE-)?(?:${prefixes.join("|")})-\\d{2})\\s*\\|([^|]*)\\|([^|]*)\\|([^|]*)\\|([^|]*)\\|\\s*$`,
    "gm",
  );

  for (const m of src.matchAll(rowRe)) {
    if (rows.has(m[1])) throw new Error(`duplicate matrix row ${m[1]}`);
    rows.set(m[1], {
      contract: m[2].trim(),
      tasks: [...m[3].matchAll(/\b(?:UX-)?T\d+(?:[a-z]|\.\d+)?\b/g)].map((t) => t[0]),
      primaryTest: m[4].trim(),
      status: m[5].trim(),
    });
  }
  return rows;
}

// Tier-agnostic on purpose: UT / IT / E2E / CT / QL and their `-EDGE`
// variants, so a tier this pattern did not anticipate is caught rather than
// silently skipped.
export function testIdPattern(prefixes) {
  return new RegExp(
    `[A-Z][A-Z0-9]*(?:-EDGE)?-(?:${prefixes.join("|")})-\\d{2}`,
    "g",
  );
}

const webRequire = createRequire(new URL("../web/package.json", import.meta.url));

// A quoted example is not a declaration. Follow table and conditional
// modifiers only from the outer call that actually supplies the title.
function isTitleCall(ts, expression) {
  let callee = expression;
  while (ts.isPropertyAccessExpression(callee) || ts.isCallExpression(callee)) {
    if (ts.isCallExpression(callee)) {
      if (!ts.isPropertyAccessExpression(callee.expression) ||
          !["each", "for", "skipIf", "runIf"].includes(callee.expression.name.text)) return false;
      callee = callee.expression.expression;
    } else {
      if (!["describe", "only", "skip", "todo", "concurrent", "sequential", "parallel", "serial",
        "fails", "fail", "fixme"].includes(callee.name.text)) return false;
      callee = callee.expression;
    }
  }
  return ts.isIdentifier(callee) && ["it", "describe", "test"].includes(callee.text);
}

// Static alternatives are candidates. The report join proves which titles ran.
function* titleParts(ts, title) {
  if (ts.isStringLiteralLike(title)) yield title.text;
  if (ts.isConditionalExpression(title)) {
    yield* titleParts(ts, title.whenTrue);
    yield* titleParts(ts, title.whenFalse);
  }
  if (ts.isTemplateExpression(title)) {
    yield title.head.text;
    for (const span of title.templateSpans) {
      yield* titleParts(ts, span.expression);
      yield span.literal.text;
    }
  }
}

export function testIdsInSource(src, prefixes, file = "suite.ts") {
  const found = new Set();
  const idRe = testIdPattern(prefixes);
  if (src.search(idRe) < 0) return found;
  const ts = webRequire("typescript");
  const tree = ts.createSourceFile(file, src, ts.ScriptTarget.Latest);
  function visit(node) {
    if (ts.isCallExpression(node) && node.arguments.length && isTitleCall(ts, node.expression)) {
      for (const text of titleParts(ts, node.arguments[0])) {
        for (const id of text.match(idRe) ?? []) found.add(id);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return found;
}

export function assignmentCaseFailures(cases, { allowMultipleCases = false } = {}) {
  const locations = new Map();
  const failures = [];

  for (const { id, file } of cases) {
    const path = file.split(sep).join("/");
    const suite = id.startsWith("E2E-")
      ? /^web\/e2e\/.+\.spec\.ts$/
      : /^(web|mcp|supervisor|runtime)\/.+\.integration\.test\.ts$/;

    if (!/^(IT|E2E)-/.test(id) || !suite.test(path)) failures.push(`${id}: wrong test tier in ${path}`);
    if (!allowMultipleCases && locations.has(id)) failures.push(`${id}: duplicate case in ${locations.get(id)} and ${path}`);
    locations.set(id, path);
  }
  return failures;
}

function suiteTestIds(roots, prefixes, requireRunnableCases) {
  const cases = [];
  const found = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === "node_modules" ||
        entry.name === ".next" ||
        entry.name === "test-results" ||
        entry.name === "playwright-report" ||
        entry.name === "dist"
      ) {
        continue;
      }
      const full = join(dir, entry.name);

      if (entry.isDirectory()) walk(full);
      else if (
        /\.(test|spec)\.(m?[jt]sx?)$/.test(entry.name) ||
        // Match the explicit Vitest include in darwin-isolation/vitest.config.mts.
        (dir === join(repoRoot, "web", "test-support", "darwin-isolation") &&
          entry.name.endsWith(".native.mts"))
      ) {
        const source = readFileSync(full, "utf8");

        if (source.search(testIdPattern(prefixes)) < 0) continue;
        const ids = requireRunnableCases
          ? runnableTestIds(webRequire("typescript"), full, source, prefixes, (id) => {
              cases.push({ id, file: relative(repoRoot, full) });
            })
          : testIdsInSource(source, prefixes, full);

        for (const id of ids) {
          found.add(id);
        }
      }
    }
  };
  for (const root of roots) {
    const dir = join(repoRoot, root);
    if (existsSync(dir)) walk(dir);
  }
  return { suiteIds: found, cases };
}

// Task definitions only — the bold header that opens a task body. Prose
// cross-references elsewhere in the plan must not be mistaken for one.
const PLAN_TASK_RE =
  /(?:^\*\*(T\d+\.\d+)\s*\[([ x])\]\s*—|^- \[([ x])\] \*\*((?:UX-)?T\d+[a-z]?)(?:\.\s|\s+[—·]\s))/gm;

export function planTaskIds(src) {
  return [...src.matchAll(PLAN_TASK_RE)]
    .map((match) => match[1] ?? match[4]);
}

export function planTaskStates(src) {
  const states = new Map();
  for (const match of src.matchAll(PLAN_TASK_RE)) {
    const id = match[1] ?? match[4];
    const checked = (match[2] ?? match[3]) === "x";
    states.set(id, (states.get(id) ?? true) && checked);
  }
  return states;
}

// Pure: every input is supplied, so fixtures exercise it without the repo.
export function evaluateCoverage({
  ids,
  rows,
  tasks,
  taskStates,
  suiteIds,
  prefixes,
  implementationPhases,
  requireAllTitles = false,
  validateInventory,
}) {
  const failures = validateInventory ? validateInventory(ids, rows, tasks) : [];
  const idRe = testIdPattern(prefixes);

  if (ids.length === 0) failures.push("no requirement ids discovered");
  if (tasks.length === 0) failures.push("no plan tasks discovered");
  for (const [name, values] of [["requirement", ids], ["task", tasks]]) {
    const seen = new Set();
    for (const value of values) {
      if (seen.has(value)) failures.push(`duplicate ${name} ${value}`);
      seen.add(value);
    }
  }

  for (const id of ids) {
    const row = rows.get(id);
    if (!row) {
      failures.push(
        `${id}: declared in a requirement document but absent from the matrix`,
      );
      continue;
    }
    if (row.tasks.length === 0) {
      failures.push(`${id}: matrix row names no enforcing task`);
    }
    if (row.primaryTest.length === 0) {
      failures.push(`${id}: matrix row names no primary test`);
    }
    if ((row.primaryTest.match(idRe) ?? []).length === 0) {
      failures.push(`${id}: no recognizable primary test id`);
    }
    if (!["Planned", "Implemented", "Implemented for Claude; Codex ineligible"].includes(row.status)) {
      failures.push(`${id}: unsupported status ${row.status}`);
    }
    if (requireAllTitles || row.status === "Implemented") {
      for (const cited of row.primaryTest.match(idRe) ?? []) {
        if (!suiteIds.has(cited)) {
          failures.push(
            `${id}: primary test ${cited} resolves to no test in the suite — ` +
              `rename the test to carry the id, or cite the id the suite actually has`,
          );
        }
      }
    }
    if (taskStates && row.status === "Implemented") {
      for (const task of row.tasks) {
        if (taskStates.get(task) === false) {
          failures.push(`${id}: Implemented row references unchecked task ${task}`);
        }
      }
    }
  }

  const declared = new Set(ids);
  for (const id of rows.keys()) {
    if (!declared.has(id)) {
      failures.push(`${id}: matrix row for an id no requirement document declares`);
    }
  }

  const named = new Set([...rows.values()].flatMap((row) => row.tasks));
  for (const task of tasks) {
    if (implementationPhases.test(task) && !named.has(task)) {
      failures.push(`${task}: implementation task named by no requirement row`);
    }
  }
  const defined = new Set(tasks);
  for (const [id, row] of rows) {
    for (const task of row.tasks) {
      if (!defined.has(task)) {
        failures.push(`${id}: names task ${task}, which the plan does not define`);
      }
    }
  }

  return failures;
}

// Pin the reviewed mapping independently of the editable plan and matrix.
// Entries within each series follow its two-digit requirement ordinal.
function projectAgentConversationInventory(ids, rows, tasks) {
  const owners = {
    AWH: ["T04", "T05", "T06", "T07", "T24"],
    "EDGE-AWH": ["T25"],
    PAC: ["T08", "T12", "T14", "T15", "T18", "T19", "T20", "T21", "T23", "T17a"],
    "EDGE-PAC": ["T09", "T13 T13a", "T16", "T17", "T22", "T08a", "T14a"],
    PAE: ["T10", "T11", "T26", "T27"],
    PAR: ["T36", "T37", "T39"],
    "EDGE-PAR": ["T38"],
    PAI: ["T28", "T29", "T31", "T32", "T34", "T35"],
    "EDGE-PAI": ["T30", "T33", "T29a"],
  };
  const journeys = new Set(["AWH-04", "PAC-05", "PAC-09", "PAE-04", "PAR-03", "PAI-03", "PAI-06"]);
  const failures = [];
  const expected = new Set();
  for (const [prefix, series] of Object.entries(owners)) {
    for (const [index, owner] of series.entries()) {
      const id = prefix + "-" + String(index + 1).padStart(2, "0");
      expected.add(id);
      if (!ids.includes(id)) failures.push(`${id}: missing declaration`);
      for (const task of owner.split(" ")) {
        if (!tasks.includes(task)) failures.push(`${task}: missing plan task`);
      }
      const row = rows.get(id);
      if (!row) continue;
      if (!row.contract) failures.push(`${id}: missing contract`);
      if (row.tasks.toSorted().join(" ") !== owner) {
        failures.push(`${id}: wrong enforcing tasks, expected ${owner}`);
      }
      const title = `${journeys.has(id) ? "E2E" : "IT"}-${id}`;
      if (row.primaryTest !== title && row.primaryTest !== "`" + title + "`") {
        failures.push(`${id}: wrong primary test, expected ${title}`);
      }
      if (row.status !== "Planned" && row.status !== "Implemented") {
        failures.push(`${id}: unsupported status ${row.status}`);
      }
    }
  }
  for (const id of ids) {
    if (!expected.has(id)) failures.push(`${id}: unexpected declaration`);
  }
  return failures;
}

// Freeze both inventories so deleting an owner or requirement on both sides still fails.
function directAssignmentInventory(ids, rows, tasks) {
  const sequence = (prefix, length) => Array.from({ length }, (_, i) => prefix + String(i + 1).padStart(2, "0"));
  const contracts = [["DTA", 12, 4], ["DAC", 12, 3], ["DAR", 10, 3], ["DAD", 12, 3], ["XRB", 5, 2]];
  const required = contracts.flatMap(([prefix, count, edges]) => [
    ...sequence(prefix + "-", count), ...sequence("EDGE-" + prefix + "-", edges),
  ]);
  const browser = new Set(["DTA-08", "DAC-06", "DAC-10", "DAC-12", "DAR-01", "DAR-09", "DAD-10", "XRB-05"]);
  const owners = [...sequence("T", 52).slice(1), "T01a", "T01b", "T01c", "T09a", "T18a", "T45a"];

  return [
    ...[...rows].flatMap(([id, row]) => {
      const expected = (browser.has(id) ? "E2E-" : "IT-") + id;

      return row.primaryTest === "`" + expected + "`" ? [] : [id + ": wrong primary test, expected " + expected];
    }),
    ...required.filter((id) => !ids.includes(id)).map((id) => id + ": missing declaration"),
    ...ids.filter((id) => !required.includes(id)).map((id) => id + ": unexpected declaration"),
    ...owners.filter((id) => !tasks.includes(id)).map((id) => id + ": missing plan task"),
    ...tasks.filter((id) => !owners.includes(id)).map((id) => id + ": unexpected plan task"),
  ];
}

function executionIsolationInventory(ids, rows, tasks) {
  const failures = [];
  const sequence = (length) => Array.from({ length }, (_, i) => String(i + 1).padStart(2, "0"));
  const expected = new Set(sequence(24).map((n) => Number(n) <= 12 ? `ISO-${n}` : `EDGE-ISO-${n}`));
  const owners = new Set([...sequence(40).map((n) => `T${n}`), "T02a", "T03a", "T12a", "T14a"]);

  for (const task of owners) {
    if (!tasks.includes(task)) failures.push(`${task}: missing plan task`);
  }
  for (const task of tasks) {
    if (!owners.has(task)) failures.push(`${task}: unexpected plan task`);
  }
  for (const id of expected) {
    if (!ids.includes(id)) failures.push(`${id}: missing declaration`);
  }
  for (const id of ids) {
    if (!expected.has(id)) failures.push(`${id}: unexpected declaration`);
    const row = rows.get(id);
    if (!row) continue;
    if (!row.contract) failures.push(`${id}: missing contract`);
    if (row.status !== "Planned" && row.status !== "Implemented") {
      failures.push(`${id}: unsupported status ${row.status}`);
    }
    const tier = id === "ISO-11" ? "E2E" : id === "EDGE-ISO-20" ? "QL" : "IT";
    const titles = row.primaryTest.match(/\b[A-Z][A-Z0-9]*-(?:EDGE-)?ISO-[\w-]+/g) ?? [];
    if (titles.length !== 1 || titles[0] !== `${tier}-${id}`) {
      failures.push(`${id}: wrong primary test, expected ${tier}-${id}`);
    }
  }
  return failures;
}

// The generic forward/backward check cannot see an ID removed from both sources.
export function evaluateRemoteOperationalCoverage(ids, rows) {
  const expectedCounts = [
    ["ROI", 12, 8],
    ["ROE", 12, 8],
    ["ROC", 10, 6],
  ];
  const expected = new Set();
  const failures = [];
  for (const [prefix, reqCount, edgeCount] of expectedCounts) {
    for (const [kind, count] of [["", reqCount], ["EDGE-", edgeCount]]) {
      for (let n = 1; n <= count; n++) {
        const id = kind + prefix + "-" + String(n).padStart(2, "0");
        expected.add(id);
        if (!ids.includes(id)) failures.push(id + ": missing declaration");
      }
    }
  }
  for (const id of ids) {
    if (!expected.has(id)) failures.push(id + ": unexpected declaration");
    const row = rows.get(id);
    if (!row) continue;
    for (const title of row.primaryTest.split(/[,\s]+/).filter(Boolean)) {
      if (!new RegExp("^(UT|IT|CT|E2E|QL)-" + id + "$").test(title)) {
        failures.push(id + ": wrong primary test " + title);
      }
    }
  }
  return failures;
}

export function evaluateRemoteProjectCoverage(ids, rows) {
  const expected = new Set();
  const failures = [];
  for (const prefix of COVERAGE_GROUPS["remote-project-execution"].prefixes) {
    for (const [kind, count] of [["", 12], ["EDGE-", 8]]) {
      for (let n = 1; n <= count; n++) {
        const id = kind + prefix + "-" + String(n).padStart(2, "0");
        expected.add(id);
        if (!ids.includes(id)) failures.push(id + ": missing declaration");
      }
    }
  }
  for (const id of ids) {
    if (!expected.has(id)) failures.push(id + ": unexpected declaration");
    const row = rows.get(id);
    if (!row) continue;
    for (const title of row.primaryTest.split(/[,\s]+/)) {
      if (!new RegExp("^(UT|IT|CT|E2E|QL)-" + id + "$").test(title)) {
        failures.push(id + ": wrong primary test " + title);
      }
    }
    if (!/\bJ(?:0[1-9]|1[0-8])\b/.test(row.contract)) failures.push(id + ": no journey");
  }
  return failures;
}

const UI_TEST_SUITES = new Set([
  "describe",
  "describe.concurrent",
  "test.describe",
  "test.describe.serial",
  "test.describe.parallel",
]);

export function runnableTestIds(ts, file, source, prefixes, onCase) {
  const ids = new Set();
  const idPattern = testIdPattern(prefixes);
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);

  function directCall(statement) {
    if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)) {
      return statement.expression;
    }
  }

  function disablesBlock(statement) {
    const call = directCall(statement);
    const callee = call?.expression.getText(sourceFile);

    return (
      (callee === "test.skip" || callee === "test.fixme") &&
      (!call.arguments.length || call.arguments[0].kind === ts.SyntaxKind.TrueKeyword)
    );
  }

  function visit(statements) {
    if (statements.some(disablesBlock)) return;

    for (const statement of statements) {
      if (ts.isForOfStatement(statement) || ts.isForStatement(statement)) {
        const loop = statement.statement;

        visit(ts.isBlock(loop) ? loop.statements : [loop]);
        continue;
      }
      const call = directCall(statement);

      if (!call) continue;

      const name = call.expression.getText(sourceFile);
      const [title] = call.arguments;
      const body = call.arguments.slice(1).find((argument) =>
        ts.isArrowFunction(argument) || ts.isFunctionExpression(argument),
      );

      if (!title || !(ts.isStringLiteralLike(title) || ts.isTemplateExpression(title)) || !body) {
        continue;
      }

      const bodyStatements = ts.isBlock(body.body) ? body.body.statements : [];

      // Registered tests and suites must be direct calls in an enabled scope.
      if (UI_TEST_SUITES.has(name)) {
        visit(bodyStatements);
      } else if ((name === "it" || name === "test") && !bodyStatements.some(disablesBlock)) {
        const parts = ts.isTemplateExpression(title)
          ? [title.head.text, ...title.templateSpans.map((span) => span.literal.text)]
          : [title.text];

        for (const id of new Set(parts.flatMap((text) => text.match(idPattern) ?? []))) {
          onCase?.(id);
          ids.add(id);
        }
      }
    }
  }

  visit(sourceFile.statements);

  return ids;
}

export function evaluateUiComplianceCoverage(matrix, plan, readEvidence) {
  const ts = webRequire("typescript");
  const ids = Array.from({ length: 22 }, (_, i) => `UIB-${String(i + 1).padStart(2, "0")}`);
  const tasks = new Map(
    [...plan.matchAll(/^- \[x\] \*\*Task (\d+[a-z]?) \((.*?)\):/gm)]
      .filter(([, , scope]) => !scope.includes(".."))
      .map(([, task, scope]) => [task, scope.match(/UIB-\d{2}/g) ?? []]),
  );
  const failures = [];
  const rows = new Map();
  const suiteIds = new Set();

  for (const row of matrix.matchAll(/^\| `(UIB-\d+)` \|.*$/gm)) {
    const [line, id] = row;
    if (!ids.includes(id)) failures.push(`${id}: unknown requirement`);
    if (rows.has(id)) failures.push(`${id}: duplicate matrix row`);
    const [, , , , taskCell, evidenceCell] = line.split(/(?<!\\)\|/);
    const own = taskCell?.trim().match(/^Tasks? (\d+[a-z]?(?:, \d+[a-z]?)*)$/);
    const owners = own?.[1].split(", ") ?? [];
    const evidence = evidenceCell?.trim().split(", ") ?? [];

    if (owners.length === 0) failures.push(`${id}: missing owning tasks`);
    for (const task of owners) {
      if (!tasks.get(task)?.includes(id)) {
        failures.push(`${id}: Task ${task} must be completed and cite the requirement`);
      }
    }
    for (const entry of evidence) {
      const file = entry.match(/^`(web\/[\w./-]+\.(?:spec|test)\.ts)`$/)?.[1];
      const source = file && !file.split("/").includes("..") ? readEvidence(file) : undefined;

      if (!source) {
        failures.push(`${id}: unresolved primary test evidence ${entry || "(empty)"}`);
        continue;
      }
      const testIds = runnableTestIds(ts, file, source, ["UIB"]);

      if (![...testIds].some((testId) => testId.endsWith(`-${id}`))) {
        failures.push(`${id}: ${file} has no runnable test with a matching requirement ID`);
        continue;
      }
      suiteIds.add(file);
    }
    if (evidence.length === 0) failures.push(`${id}: missing primary test evidence`);
    rows.set(id, new Set(owners));
  }

  for (const id of ids) {
    if (!rows.has(id)) failures.push(`${id}: missing matrix row`);
  }
  for (const [task, requirements] of tasks) {
    for (const id of requirements) {
      if (!rows.get(id)?.has(task)) failures.push(`Task ${task}: ${id} omits its owning task`);
    }
  }

  return { failures, ids, rows, tasks: [...tasks.keys()], suiteIds };
}

export function checkGroupCoverage(group) {
  if (group === COVERAGE_GROUPS["ui-compliance"]) {
    const readSource = (path) => {
      const file = join(repoRoot, path);
      return existsSync(file) ? readFileSync(file, "utf8") : undefined;
    };
    return evaluateUiComplianceCoverage(
      readSource(group.matrixPath) ?? "",
      readSource(group.planPath) ?? "",
      readSource,
    );
  }

  const failures = [];
  const sources = [];

  for (const name of group.documents) {
    const file = join(analyticsRoot, name);
    if (!existsSync(file)) {
      failures.push(`docs/system-analytics/${name}: missing owning document`);
      continue;
    }
    sources.push(readFileSync(file, "utf8"));
  }
  const ids = declaredIds(sources, group.prefixes);

  const matrixFile = join(repoRoot, group.matrixPath);
  if (!existsSync(matrixFile)) {
    failures.push(`${group.matrixPath}: missing matrix`);
    return { failures, ids, rows: new Map(), tasks: [], suiteIds: new Set() };
  }
  const rows = matrixRows(readFileSync(matrixFile, "utf8"), group.prefixes);

  const planFile = join(repoRoot, group.planPath);
  if (!existsSync(planFile)) {
    failures.push(
      `${group.planPath}: missing plan file — the backward direction is unprovable`,
    );
    return { failures, ids, rows, tasks: [], suiteIds: new Set() };
  }
  const planSource = readFileSync(planFile, "utf8");
  const tasks = planTaskIds(planSource);
  const taskStates = group.requireCheckedTasks ? planTaskStates(planSource) : undefined;
  const { suiteIds, cases } = suiteTestIds(group.testRoots, group.prefixes, group.requireRunnableCases);

  if (group.requireRunnableCases) failures.push(...assignmentCaseFailures(cases, group));
  if (group === COVERAGE_GROUPS["remote-project-execution"]) {
    failures.push(...evaluateRemoteProjectCoverage(ids, rows));
  }
  if (group === COVERAGE_GROUPS["remote-operational-agents"]) {
    failures.push(...evaluateRemoteOperationalCoverage(ids, rows));
  }

  failures.push(
    ...evaluateCoverage({
      ids,
      rows,
      tasks,
      taskStates,
      suiteIds,
      prefixes: group.prefixes,
      implementationPhases: group.implementationPhases,
      requireAllTitles: group.requireAllTitles,
      validateInventory: group.validateInventory,
    }),
  );
  return { failures, ids, rows, tasks, taskStates, suiteIds };
}

function main(argv) {
  if (argv.length === 1 && argv[0] === "--all") {
    const outcomes = Object.keys(COVERAGE_GROUPS).map(name => main(["--group", name]));
    return Math.max(...outcomes);
  }
  const index = argv.indexOf("--group");
  const name = index === -1 ? undefined : argv[index + 1];
  const group = name ? COVERAGE_GROUPS[name] : undefined;

  if (!group) {
    console.error(
      `validate-requirement-coverage: --group must be one of ${Object.keys(COVERAGE_GROUPS).join(", ")}`,
    );
    return 2;
  }

  const { failures, ids, rows, tasks, suiteIds } = checkGroupCoverage(group);
  if (failures.length > 0) {
    console.error(
      `validate-requirement-coverage [${group.label}]: ${failures.length} coverage failure(s):`,
    );
    for (const f of failures) console.error(`  ${f}`);
    return 2;
  }

  if (name === "ui-compliance") {
    console.log(
      `validate-requirement-coverage [${group.label}]: ${rows.size} requirement rows, ${tasks.length} owning tasks, ${suiteIds.size} test files verified`,
    );
    return 0;
  }

  console.log(
    `validate-requirement-coverage [${group.label}]: ${ids.length} requirement id(s) across ` +
      `${group.documents.length} document(s); ${rows.size} matrix row(s); ` +
      `${tasks.filter((t) => group.implementationPhases.test(t)).length} implementation task(s); ` +
      `${suiteIds.size} test id(s) in the suite — bidirectional coverage holds and every ` +
      `implemented primary test resolves`,
  );
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
