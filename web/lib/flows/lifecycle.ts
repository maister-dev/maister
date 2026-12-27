import "server-only";

import type { FlowYamlV1 } from "@/lib/config.schema";

import { randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

import { and, eq, ne } from "drizzle-orm";
import pino from "pino";

import { requireReadyDeclaredFlowRunner } from "@/lib/acp-runners/declared-flow-runner";
import {
  parseAgentDefinition,
  type ParsedAgentDefinition,
} from "@/lib/agents/definition";
import {
  enqueueTrustedSetup,
  finishTrustedSetup,
  lockCurrentFlowSetup,
} from "@/lib/project-dependencies/post-trust-store";
import { withSetupAuthority } from "@/lib/project-dependencies/setup";
import { requireParentPackageTrust } from "@/lib/project-dependencies/member-trust";
import { getDb } from "@/lib/db/client";
import { hasCompanyCoordinatorFlowReference } from "@/lib/agents/company-binding-references";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { readProjectFlowSetupOwner } from "@/lib/execution-host/project-setup-owner";
import {
  isEngineCompatible,
  isSchemaVersionSupported,
} from "@/lib/flows/engine-version";
import {
  classifyStoredFlowManifest,
  flowManifestIncompatibilityDetails,
  parseExecutableStoredFlowManifest,
  type FlowManifestIncompatibility,
} from "@/lib/flows/manifest-parser";
import { installRevision, runRevisionSetup } from "@/lib/flows";
import {
  finishFlowLinkPublication,
  queueProjectFlowLinks,
} from "@/lib/project-dependencies/flow-links";
import { lockDependencyProject } from "@/lib/project-dependencies/package-writes";

// FIXME(any): dual drizzle-orm peer-dep variants (see schema.integration.test.ts).
const {
  agentProjectLinks,
  agentSchedules,
  flows,
  flowRevisions,
  runs,
} = schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "flow-lifecycle",
  level: process.env.LOG_LEVEL ?? "info",
});

type Db = any;

type FlowEnablementRow = {
  id: string;
  projectId: string;
  flowRefId: string;
  source: string;
  enabledRevisionId: string | null;
  packageInstallId: string | null;
  enablementState: string;
  trustStatus: string;
};

type RevisionRow = {
  id: string;
  flowRefId: string;
  source: string;
  versionLabel: string;
  resolvedRevision: string;
  installedPath: string;
  manifest: unknown;
  schemaVersion: number;
  engineMin: string | null;
  engineMax: string | null;
  setupStatus: string;
  packageStatus: string;
  execTrust: string;
};

/** Package preinstallation retains absolute paths; attachment uses the equivalent file URL. */
function canonicalInstalledSource(source: string): string {
  return isAbsolute(source) ? pathToFileURL(source).href : source;
}

async function loadFlow(
  db: Db,
  projectId: string,
  flowRefId: string,
): Promise<FlowEnablementRow> {
  const rows = await db
    .select()
    .from(flows)
    .where(and(eq(flows.projectId, projectId), eq(flows.flowRefId, flowRefId)));
  const flow = rows[0];

  if (!flow) {
    throw new MaisterError(
      "PRECONDITION",
      `flow "${flowRefId}" is not configured for project ${projectId}`,
    );
  }

  return flow;
}

// Resolve a revision and bind it to the project's flow. Revisions are globally
// content-addressed by (flowRefId, resolvedRevision), so matching on flowRefId
// alone would let a project enable/rollback to a revision installed by another
// project from a DIFFERENT (possibly untrusted) source under the same flow id.
// `expectedSource` is the project's own declared source for the flow; requiring
// rev.source === expectedSource closes that cross-source trust hole (ADR-021).
async function loadRevisionForFlow(
  db: Db,
  flowRefId: string,
  revisionId: string,
  expectedSource: string,
): Promise<RevisionRow> {
  const rows = await db
    .select()
    .from(flowRevisions)
    .where(eq(flowRevisions.id, revisionId));
  const rev = rows[0];

  if (!rev || rev.flowRefId !== flowRefId) {
    throw new MaisterError(
      "PRECONDITION",
      `revision ${revisionId} not found for flow "${flowRefId}"`,
    );
  }
  if (
    canonicalInstalledSource(rev.source) !==
    canonicalInstalledSource(expectedSource)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `revision ${revisionId} was installed from a different source than this project's "${flowRefId}" flow`,
    );
  }

  return rev;
}

function assertEnableable(
  flow: FlowEnablementRow,
  rev: RevisionRow,
): FlowYamlV1 {
  if (rev.packageStatus !== "Installed") {
    throw new MaisterError(
      "PRECONDITION",
      `revision ${rev.id} is ${rev.packageStatus}, not Installed`,
    );
  }
  if (flow.trustStatus === "untrusted") {
    throw new MaisterError(
      "PRECONDITION",
      `flow "${flow.flowRefId}" is untrusted — confirm trust before enabling`,
    );
  }
  // Note: `setupStatus === "pending"` is NOT refused here — enableRevision runs
  // setup.sh now that trust is confirmed. A FAILED setup is reflected as
  // packageStatus='Failed', already caught by the check above.
  if (!isSchemaVersionSupported(rev.schemaVersion)) {
    throw new MaisterError(
      "CONFIG",
      `revision ${rev.id} requires unsupported manifest schemaVersion ${rev.schemaVersion}`,
    );
  }

  const compat = isEngineCompatible(
    rev.engineMin ?? undefined,
    rev.engineMax ?? undefined,
  );

  if (!compat.compatible) {
    throw new MaisterError(
      "CONFIG",
      `revision ${rev.id} is incompatible with this MAIster engine: ${compat.reason}`,
      {
        details: flowManifestIncompatibilityDetails({
          kind: "engine_incompatible",
          message: compat.reason ?? "engine compatibility check failed",
        }),
      },
    );
  }

  return parseExecutableStoredFlowManifest(rev.manifest, {
    code: "CONFIG",
    surface: "flow-lifecycle-enable",
    manifestLabel: `flow revision ${rev.id}`,
    flowRefId: rev.flowRefId,
    revision: rev.resolvedRevision,
  });
}

// Switch a project's enabled revision to `revisionId` and refresh the
// denormalized flows cache from the revision's manifest.
/**
 * M27/T-B4: resolve the effective flow revision to launch, honoring
 * `flows.version_binding` (ADR-069).
 *
 * Stage-1 semantics: BOTH `pinned` and `latest` resolve the M10 per-project
 * `enabled_revision_id`. This is correct AND safe:
 * - Authored flows already auto-follow "latest" because the publish→bridge path
 *   (T-B2) updates `flows.enabled_revision_id` to the newest published revision
 *   on every publish — so the enabled pointer IS the latest authored revision.
 * - `flow_revisions` are GLOBAL (content-addressed by `flow_ref_id`, shared
 *   across projects per M10). A launch-time "newest in the pool" query would
 *   mis-resolve to another project's same-`flow_ref_id` revision, so we trust
 *   the per-project enablement pointer rather than the global pool.
 * - Git multi-revision auto-follow (the `UpdateAvailable` upgrade case) stays
 *   M10-upgrade territory, out of M27 scope.
 *
 * `version_binding` is persisted + toggleable (T-B1) for the future git
 * auto-follow stage; the per-revision launch guards still gate the resolved
 * revision at the call site.
 */
export async function resolveEffectiveFlowRevision(
  _db: Db,
  flow: {
    flowRefId: string;
    enabledRevisionId: string | null;
    versionBinding: string;
  },
): Promise<string | null> {
  return flow.enabledRevisionId;
}

export async function enableRevision(args: {
  projectId: string;
  flowRefId: string;
  revisionId: string;
  db?: Db;
  /** HTTP callers authorize executable trust or deferred setup at this revision. */
  authorizeExecution?: () => Promise<{ id: string }>;
}): Promise<void> {
  const db = args.db ?? getDb();
  const flow = await loadFlow(db, args.projectId, args.flowRefId);
  const rev = await loadRevisionForFlow(
    db,
    args.flowRefId,
    args.revisionId,
    flow.source,
  );

  const manifest = assertEnableable(flow, rev);

  await requireParentPackageTrust(db, flow.packageInstallId);

  const actor =
    rev.execTrust !== "trusted" || rev.setupStatus === "pending"
      ? await args.authorizeExecution?.()
      : undefined;

  // Trust is now confirmed (flow.trustStatus != untrusted via assertEnableable).
  // Run the deferred setup.sh for an untrusted-then-trusted revision before
  // enabling. A setup failure marks the revision Failed and refuses enable.
  if (rev.setupStatus === "pending") await requireReadyDeclaredFlowRunner(db, flow.id);
  if (rev.setupStatus === "pending" && (await readProjectFlowSetupOwner(db, args.projectId)) === "manager") {
    const authorizeSetup = async (tx: Db) => {
      await lockCurrentFlowSetup(tx, flow, actor?.id);
      await requireReadyDeclaredFlowRunner(tx, flow.id);
    };
    let queued: string[] = [];
    if (actor && flow.enabledRevisionId === rev.id) {
      queued = await db.transaction(async (tx: Db) => {
        await authorizeSetup(tx);
        const attempts = await enqueueTrustedSetup(
          tx,
          actor.id,
          { kind: "flow", id: rev.id },
          args.projectId,
        );

        if (attempts.length)
          await tx
            .update(flowRevisions)
            .set({ execTrust: "trusted" })
            .where(eq(flowRevisions.id, rev.id));

        return attempts;
      });

      await finishTrustedSetup(db, queued);
    }
    const setupStatus = queued.length
      ? "done"
      : await withSetupAuthority(db, authorizeSetup, () =>
          runRevisionSetup({
            db,
            projectId: args.projectId,
            revisionId: rev.id,
            installedPath: rev.installedPath,
            signal: undefined,
          }),
        );

    if (setupStatus === "failed") {
      throw new MaisterError(
        "PRECONDITION",
        `revision ${rev.id} setup.sh failed — package marked Failed`,
      );
    }
  }

  // Atomic switch (Codex finding #2): lock the revision row and re-verify it is
  // still Installed under the lock, so a concurrent removeRevision (which also
  // locks the row) cannot leave the project enabled to a Removed revision.
  const intent = randomUUID();
  await db.transaction(async (tx: Db) => {
    const root = await lockDependencyProject(tx, args.projectId);
    await lockCurrentFlowSetup(tx, flow, actor?.id);
    const locked = await tx
      .select({ packageStatus: flowRevisions.packageStatus })
      .from(flowRevisions)
      .where(eq(flowRevisions.id, rev.id))
      .for("update");
    const current = locked[0]?.packageStatus;

    if (current !== "Installed") {
      throw new MaisterError(
        "CONFLICT",
        `revision ${rev.id} is ${current ?? "missing"}, cannot enable`,
      );
    }

    await requireReadyDeclaredFlowRunner(tx, flow.id);
    await tx
      .update(flows)
      .set({
        enabledRevisionId: rev.id,
        enablementState: "Enabled",
        source: rev.source,
        version: rev.versionLabel,
        revision: rev.resolvedRevision,
        installedPath: rev.installedPath,
        manifest,
        schemaVersion: rev.schemaVersion,
        updatedAt: new Date(),
      })
      .where(eq(flows.id, flow.id));

    // Enabling a revision confirms trust — flip exec_trust so any subsequent
    // setup.sh run (e.g. from the trust-executable endpoint) is permitted.
    await tx
      .update(flowRevisions)
      .set({ execTrust: "trusted" })
      .where(eq(flowRevisions.id, rev.id));
    await queueProjectFlowLinks(tx, intent, args.projectId, root, [
      args.flowRefId,
    ]);
  });
  await finishFlowLinkPublication(db, intent);

  log.info(
    {
      projectId: args.projectId,
      flowRefId: args.flowRefId,
      from: flow.enabledRevisionId,
      to: rev.id,
    },
    "flow revision enabled",
  );
}

// Roll the project's enabled revision back to an older installed revision.
// Identical mechanics to enableRevision; kept separate for an explicit audit log.
export async function rollbackFlow(args: {
  projectId: string;
  flowRefId: string;
  revisionId: string;
  db?: Db;
  /** HTTP callers authorize executable trust or deferred setup at this revision. */
  authorizeExecution?: () => Promise<{ id: string }>;
}): Promise<void> {
  log.info(
    {
      projectId: args.projectId,
      flowRefId: args.flowRefId,
      to: args.revisionId,
    },
    "flow rollback requested",
  );

  await enableRevision(args);
}

export async function disableFlow(args: {
  projectId: string;
  flowRefId: string;
  db?: Db;
}): Promise<void> {
  const db = args.db ?? getDb();
  const flow = await loadFlow(db, args.projectId, args.flowRefId);

  const intent = randomUUID();
  await db.transaction(async (tx: Db) => {
    const root = await lockDependencyProject(tx, args.projectId);
    await tx
      .update(flows)
      .set({ enablementState: "Disabled", updatedAt: new Date() })
      .where(eq(flows.id, flow.id));
    if (root === null)
      await queueProjectFlowLinks(tx, intent, args.projectId, root, [
        args.flowRefId,
      ]);
  });
  await finishFlowLinkPublication(db, intent);

  log.info(
    {
      projectId: args.projectId,
      flowRefId: args.flowRefId,
      from: flow.enablementState,
    },
    "flow disabled (in-flight runs keep their pinned revision)",
  );
}

// Install a NEW immutable revision beside the current one and mark the project
// as UpdateAvailable. Does NOT auto-enable — enablement is an explicit action.
export async function upgradeFlow(args: {
  projectId: string;
  flowRefId: string;
  source: string;
  version: string;
  db?: Db;
}): Promise<{ revisionId: string }> {
  const db = args.db ?? getDb();
  const flow = await loadFlow(db, args.projectId, args.flowRefId);

  // Upgrade installs a new revision of the SAME flow from the SAME source.
  // Re-sourcing a flow id (different upstream) is install/re-install, not
  // upgrade — and would bypass the source-scoped enable boundary, so reject it.
  if (args.source !== flow.source) {
    throw new MaisterError(
      "PRECONDITION",
      `upgrade source "${args.source}" differs from the project's "${args.flowRefId}" flow source "${flow.source}" — re-install to change source`,
    );
  }

  const rev = await installRevision({
    source: args.source,
    version: args.version,
    flowId: args.flowRefId,
    manifestErrorCode: "CONFIG",
    db,
  });

  if (flow.enabledRevisionId && flow.enabledRevisionId !== rev.revisionId) {
    await db
      .update(flows)
      .set({ enablementState: "UpdateAvailable", updatedAt: new Date() })
      .where(eq(flows.id, flow.id));
  }

  log.info(
    {
      projectId: args.projectId,
      flowRefId: args.flowRefId,
      candidate: rev.revisionId,
      enabled: flow.enabledRevisionId,
    },
    "flow upgrade candidate installed",
  );

  return { revisionId: rev.revisionId };
}

export async function setTrust(args: {
  projectId: string;
  flowRefId: string;
  trusted: boolean;
  db?: Db;
}): Promise<void> {
  const db = args.db ?? getDb();
  const flow = await loadFlow(db, args.projectId, args.flowRefId);

  if (args.trusted) await requireParentPackageTrust(db, flow.packageInstallId);
  const next = args.trusted ? "trusted" : "untrusted";

  if (flow.trustStatus === "trusted_by_policy" && !args.trusted) {
    log.warn(
      { projectId: args.projectId, flowRefId: args.flowRefId },
      "operator override: downgrading trusted_by_policy to untrusted",
    );
  }

  await db
    .update(flows)
    .set({ trustStatus: next, updatedAt: new Date() })
    .where(eq(flows.id, flow.id));

  log.info(
    { projectId: args.projectId, flowRefId: args.flowRefId, trustStatus: next },
    "flow trust updated",
  );
}

// Remove a revision. Refused while any run references it OR it is any project's
// enabled revision (CONFLICT). Automatic GC of unreferenced revisions is M19.
export async function removeRevision(args: {
  flowRefId: string;
  revisionId: string;
  // The requesting project's declared source for the flow — a project may only
  // remove revisions installed from its own source (ADR-021 trust boundary).
  expectedSource: string;
  db?: Db;
}): Promise<void> {
  const db = args.db ?? getDb();
  // Validate source-scope + flow binding and capture the cache path up front.
  const rev = await loadRevisionForFlow(
    db,
    args.flowRefId,
    args.revisionId,
    args.expectedSource,
  );

  // Atomic remove (Codex finding #2): lock the revision row, re-check the
  // referencing-run and enabled-anywhere guards UNDER the lock, then CAS the
  // status to Removed. enableRevision locks the same row, so the two are
  // mutually exclusive — a concurrent enable cannot read the revision as
  // Installed and then race the deletion.
  await db.transaction(async (tx: Db) => {
    const locked = await tx
      .select({ packageStatus: flowRevisions.packageStatus })
      .from(flowRevisions)
      .where(eq(flowRevisions.id, args.revisionId))
      .for("update");

    if ((locked[0]?.packageStatus ?? "Removed") === "Removed") {
      throw new MaisterError(
        "CONFLICT",
        `revision ${args.revisionId} is already removed`,
      );
    }

    const refRuns = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.flowRevisionId, args.revisionId))
      .limit(1);

    if (refRuns.length > 0) {
      throw new MaisterError(
        "CONFLICT",
        `revision ${args.revisionId} is still referenced by at least one run`,
      );
    }

    const enabledBy = await tx
      .select({ id: flows.id })
      .from(flows)
      .where(eq(flows.enabledRevisionId, args.revisionId))
      .limit(1);

    if (enabledBy.length > 0) {
      throw new MaisterError(
        "CONFLICT",
        `revision ${args.revisionId} is the enabled revision of a project`,
      );
    }

    if (await hasCompanyCoordinatorFlowReference(tx, args.revisionId))
      throw new MaisterError(
        "CONFLICT",
        "The Flow revision is pinned by a current company specialist binding; detach or replace that binding first",
      );

    const updated = await tx
      .update(flowRevisions)
      .set({ packageStatus: "Removed" })
      .where(
        and(
          eq(flowRevisions.id, args.revisionId),
          ne(flowRevisions.packageStatus, "Removed"),
        ),
      )
      .returning({ id: flowRevisions.id });

    if (updated.length === 0) {
      throw new MaisterError(
        "CONFLICT",
        `revision ${args.revisionId} could not be removed (concurrent change)`,
      );
    }
  });

  // Cache deletion AFTER the row is committed Removed — safe because the
  // referencing/enabled guards held under the lock.
  await rm(rev.installedPath, { recursive: true, force: true }).catch((err) =>
    log.warn(
      { installedPath: rev.installedPath, err: (err as Error).message },
      "cache rm failed (revision marked Removed in DB)",
    ),
  );

  log.info(
    { flowRefId: args.flowRefId, revisionId: args.revisionId },
    "flow revision removed",
  );
}

export type ContractDiff = { added: string[]; removed: string[] };

// ADR-089 rework (RD4, owner decision 7): agent break-impact for the upgrade
// preview — removed/changed agents joined against the requesting project's
// LIVE attachments and trigger bindings, so "what stops working" is explicit
// before enable.
export type AgentUpgradeImpact = {
  added: string[];
  removed: Array<{ id: string; attachedHere: boolean; scheduleCount: number }>;
  changed: Array<{
    id: string;
    changes: string[];
    droppedTriggers: string[];
    attachedHere: boolean;
    scheduleCount: number;
  }>;
};

export type UpgradePreview = {
  compatible: boolean;
  incompatibility: FlowManifestIncompatibility | null;
  fromRevisionId: string | null;
  toRevisionId: string;
  schemaVersionChanged: boolean;
  setupChanged: boolean;
  nodes: ContractDiff;
  gates: ContractDiff;
  artifacts: ContractDiff;
  capabilities: ContractDiff;
  externalOps: ContractDiff;
  agents: AgentUpgradeImpact;
};

function diff(
  from: string[] | undefined,
  to: string[] | undefined,
): ContractDiff {
  const a = new Set(from ?? []);
  const b = new Set(to ?? []);

  return {
    added: [...b].filter((x) => !a.has(x)),
    removed: [...a].filter((x) => !b.has(x)),
  };
}

function nodeIds(m: FlowYamlV1 | undefined): string[] {
  return (m?.nodes ?? []).map((node) => node.id);
}

type RevisionAgentScan = Map<
  string,
  { parsed: ParsedAgentDefinition } | { invalid: string }
>;

async function scanRevisionAgents(
  flowRefId: string,
  installedPath: string | undefined,
): Promise<RevisionAgentScan> {
  const out: RevisionAgentScan = new Map();

  if (!installedPath) return out;

  let entries;

  try {
    // (M39 A4) Platform agents live at the package-root `maister-agents/`
    // (canonical) — not root `agents/` (capability subagents use
    // `capability/<id>/agents/`).
    entries = await readdir(
      join(/* turbopackIgnore: true */ installedPath, "maister-agents"),
      {
        withFileTypes: true,
      },
    );
  } catch {
    return out; // no maister-agents/ dir
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const stem = entry.name.slice(0, -3);

    try {
      const content = await readFile(
        join(
          /* turbopackIgnore: true */ installedPath,
          "maister-agents",
          entry.name,
        ),
        "utf8",
      );

      out.set(stem, {
        parsed: parseAgentDefinition(`${flowRefId}:${stem}`, content),
      });
    } catch (err) {
      out.set(stem, {
        invalid: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return out;
}

function agentFieldChanges(
  from: ParsedAgentDefinition,
  to: ParsedAgentDefinition,
): { changes: string[]; droppedTriggers: string[] } {
  const changes: string[] = [];
  const fields: Array<[string, unknown, unknown]> = [
    ["workspace", from.workspace, to.workspace],
    ["workspace_ref", from.workspaceRef, to.workspaceRef],
    ["mode", from.mode, to.mode],
    ["risk_tier", from.riskTier, to.riskTier],
    ["runner", from.runner, to.runner],
  ];

  for (const [name, a, b] of fields) {
    if (a !== b) changes.push(`${name}: ${a ?? "—"} → ${b ?? "—"}`);
  }

  const droppedTriggers = from.triggers.filter(
    (t: string) => !to.triggers.includes(t as (typeof to.triggers)[number]),
  );

  return { changes, droppedTriggers };
}

// Break-impact joins (RD4): a removed/changed agent only "stops working" in
// THIS project if it has a live attachment or trigger bindings here.
async function agentProjectImpact(
  db: Db,
  agentId: string,
  projectId: string | undefined,
): Promise<{ attachedHere: boolean; scheduleCount: number }> {
  if (!projectId) return { attachedHere: false, scheduleCount: 0 };

  const linkRows = await db
    .select({ id: agentProjectLinks.id })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.agentId, agentId),
        eq(agentProjectLinks.projectId, projectId),
      ),
    );
  const scheduleRows = await db
    .select({ id: agentSchedules.id })
    .from(agentSchedules)
    .where(
      and(
        eq(agentSchedules.agentId, agentId),
        eq(agentSchedules.projectId, projectId),
      ),
    );

  return {
    attachedHere: linkRows.length > 0,
    scheduleCount: scheduleRows.length,
  };
}

async function agentUpgradeImpact(
  db: Db,
  args: {
    flowRefId: string;
    fromInstalledPath: string | undefined;
    toInstalledPath: string;
    projectId: string | undefined;
  },
): Promise<AgentUpgradeImpact> {
  const from = await scanRevisionAgents(args.flowRefId, args.fromInstalledPath);
  const to = await scanRevisionAgents(args.flowRefId, args.toInstalledPath);

  const added = [...to.keys()]
    .filter((stem) => !from.has(stem))
    .map((stem) => `${args.flowRefId}:${stem}`);
  const removed: AgentUpgradeImpact["removed"] = [];
  const changed: AgentUpgradeImpact["changed"] = [];

  for (const [stem, fromEntry] of from) {
    const id = `${args.flowRefId}:${stem}`;
    const toEntry = to.get(stem);

    if (!toEntry) {
      removed.push({
        id,
        ...(await agentProjectImpact(db, id, args.projectId)),
      });
      continue;
    }

    if ("invalid" in toEntry) {
      changed.push({
        id,
        changes: [`definition invalid in candidate: ${toEntry.invalid}`],
        droppedTriggers: "parsed" in fromEntry ? fromEntry.parsed.triggers : [],
        ...(await agentProjectImpact(db, id, args.projectId)),
      });
      continue;
    }

    if ("invalid" in fromEntry) continue; // was broken, now parseable — not a break

    const delta = agentFieldChanges(fromEntry.parsed, toEntry.parsed);

    if (delta.changes.length > 0 || delta.droppedTriggers.length > 0) {
      changed.push({
        id,
        changes: delta.changes,
        droppedTriggers: delta.droppedTriggers,
        ...(await agentProjectImpact(db, id, args.projectId)),
      });
    }
  }

  return { added, removed, changed };
}

// Structured contract diff of the enabled revision vs a candidate revision.
export async function upgradePreview(args: {
  flowRefId: string;
  enabledRevisionId: string | null;
  candidateRevisionId: string;
  // The requesting project's declared source for the flow (source-scope bound).
  expectedSource: string;
  // When present, the agents section joins removed/changed agents against
  // this project's live attachments/bindings (break-impact, RD4).
  projectId?: string;
  db?: Db;
}): Promise<UpgradePreview> {
  const db = args.db ?? getDb();
  const cand = await loadRevisionForFlow(
    db,
    args.flowRefId,
    args.candidateRevisionId,
    args.expectedSource,
  );
  const candidateCompatibility = classifyStoredFlowManifest(cand.manifest);

  if (!candidateCompatibility.compatible) {
    return {
      compatible: false,
      incompatibility: candidateCompatibility.reason,
      fromRevisionId: args.enabledRevisionId,
      toRevisionId: cand.id,
      schemaVersionChanged: false,
      setupChanged: false,
      nodes: { added: [], removed: [] },
      gates: { added: [], removed: [] },
      artifacts: { added: [], removed: [] },
      capabilities: { added: [], removed: [] },
      externalOps: { added: [], removed: [] },
      agents: await agentUpgradeImpact(db, {
        flowRefId: args.flowRefId,
        fromInstalledPath: undefined,
        toInstalledPath: cand.installedPath,
        projectId: args.projectId,
      }),
    };
  }

  let fromManifest: FlowYamlV1 | undefined;
  let fromSchema: number | undefined;
  let fromSetup = false;
  let fromInstalledPath: string | undefined;

  if (args.enabledRevisionId) {
    const fromRows = await db
      .select()
      .from(flowRevisions)
      .where(eq(flowRevisions.id, args.enabledRevisionId));
    const from = fromRows[0] as RevisionRow | undefined;

    const fromCompatibility = from
      ? classifyStoredFlowManifest(from.manifest)
      : null;

    fromManifest = fromCompatibility?.compatible
      ? fromCompatibility.manifest
      : undefined;
    fromSchema = from?.schemaVersion;
    fromSetup = fromManifest?.setup !== undefined;
    fromInstalledPath = from?.installedPath;
  }

  const toManifest = candidateCompatibility.manifest;

  return {
    compatible: true,
    incompatibility: null,
    fromRevisionId: args.enabledRevisionId,
    toRevisionId: cand.id,
    schemaVersionChanged:
      fromSchema !== undefined && fromSchema !== cand.schemaVersion,
    setupChanged: fromSetup !== (toManifest.setup !== undefined),
    nodes: diff(nodeIds(fromManifest), nodeIds(toManifest)),
    gates: diff(fromManifest?.gates, toManifest.gates),
    artifacts: diff(fromManifest?.artifacts, toManifest.artifacts),
    capabilities: diff(fromManifest?.capabilities, toManifest.capabilities),
    externalOps: diff(fromManifest?.external_ops, toManifest.external_ops),
    agents: await agentUpgradeImpact(db, {
      flowRefId: args.flowRefId,
      fromInstalledPath,
      toInstalledPath: cand.installedPath,
      projectId: args.projectId,
    }),
  };
}
