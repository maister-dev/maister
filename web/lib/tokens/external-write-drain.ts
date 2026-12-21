import "server-only";

const families = [
  "tasks",
  "agents",
  "schedules",
  "signals",
  "hitl",
  "scratch",
  "spaces",
  "initiatives",
  "decisions",
  "memory",
  "knowledge",
  "assignments",
  "targets",
] as const;

type Family = (typeof families)[number];

export function externalFamilyPaused(family: Family): boolean {
  const setting = process.env.MAISTER_EXTERNAL_WRITE_DRAIN?.trim();

  if (!setting) return false;
  const paused = setting.split(",").map((value) => value.trim());

  if (paused.includes("all")) return true;

  // A misspelled family must never silently enable admission.
  return paused.some(
    (value) => value === family || !families.some((name) => value === name),
  );
}

function externalAllOrUnknownPaused(): boolean {
  const setting = process.env.MAISTER_EXTERNAL_WRITE_DRAIN?.trim();

  if (!setting) return false;
  const paused = setting.split(",").map((value) => value.trim());

  return (
    paused.includes("all") ||
    paused.some((value) => !families.some((name) => value === name))
  );
}

// Classify only server-owned audit labels, never request URLs, headers or JSON fields.
function writeFamily(scope: string): Family | undefined {
  if (scope === "spaces:release:observe") return "signals";
  switch (scope.split(":", 1)[0]) {
    case "relations":
    case "comments":
    case "tasks":
      return "tasks";
    case "runs":
      return scope === "runs:recover" ? "agents" : "tasks";
    case "agents":
      return "agents";
    case "schedules":
      return "schedules";
    case "waits":
    case "gates":
    case "notifications":
      return "signals";
    case "hitl":
      return "hitl";
    case "scratch":
      return "scratch";
    case "spaces":
      return "spaces";
    case "initiatives":
      return "initiatives";
    case "decisions":
      return "decisions";
    case "memory":
    case "agent_memory":
      return "memory";
    case "knowledge":
      return "knowledge";
    case "assignments":
      return "assignments";
    case "targets":
      return "targets";
  }
}

const reads = new Set([
  "POST /api/v1/ext/operations/lookup",
  "POST /api/v1/ext/event-references/resolve",
  "POST /api/v1/ext/notification-subscriptions/preview",
  "POST /api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/answer/retry-delivery",
  "POST /api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/review-feedback-preview",
  "POST /api/v1/ext/projects/[slug]/tasks/creation-preview",
  "POST /api/v1/ext/projects/[slug]/agents/[agentId]/preflight",
  "POST /api/v1/ext/projects/[slug]/agents/[agentId]/binding/preview",
  "POST /api/v1/ext/projects/[slug]/agents/[agentId]/schedules/preview",
  "POST /api/v1/ext/projects/[slug]/scheduled-launches/preview",
  "POST /api/v1/ext/projects/[slug]/schedules/preview",
  "POST /api/v1/ext/projects/[slug]/automations/preview",
  "POST /api/v1/ext/projects/[slug]/scratch-runs/[runId]/handoff/preview",
  "externalInitiativeProposalDiff",
  "externalInitiativeConfirmPreview",
  "externalInitiativeAmendPreview",
  "externalSpaceImpact",
  "externalSpaceDiscussionBindPreview",
]);

export function isExternalReadOnlyEndpoint(endpoint: string): boolean {
  return reads.has(endpoint);
}

export function externalWritePaused({
  method,
  endpoint,
  scopeLabel,
}: {
  method: string;
  endpoint: string;
  scopeLabel: string;
}): boolean {
  if (method === "GET" || method === "HEAD") return false;
  if (reads.has(endpoint)) return false;
  // Shared Run routes can target more than one owner before resource resolution.
  if (["runs:message", "runs:cancel", "runs:recover"].includes(scopeLabel))
    return (
      externalFamilyPaused("tasks") ||
      externalFamilyPaused("agents") ||
      externalFamilyPaused("scratch")
    );
  // Event owners check after looking up a previous delivery under their native lock.
  if (scopeLabel === "agents:trigger") return false;
  const family = writeFamily(scopeLabel);

  return family !== undefined
    ? externalFamilyPaused(family)
    : externalAllOrUnknownPaused();
}
