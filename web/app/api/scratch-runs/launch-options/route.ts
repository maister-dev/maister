import "server-only";

import type { NextRequest, NextResponse } from "next/server";
import type { CapabilityCatalogRecord } from "@/lib/capabilities/types";
import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, isNull } from "drizzle-orm";
import pino from "pino";

import type { RunnerCatalogEntry } from "@/lib/acp-runners/resolve";
import { privateJson } from "@/lib/api/private-json";
import {
  projectRolesForActions,
  requireActiveSession,
  requireActiveUserById,
} from "@/lib/authz";
import { loadScratchCapabilityCatalog } from "@/lib/capabilities/scratch-catalog";
import { launchBranches } from "@/lib/execution-host/project-repository-view";
import { previewDirectHostIds } from "@/lib/execution-host/project-preference";
import { getDb } from "@/lib/db/client";
import {
  platformRuntimeSettings,
  projectMembers,
  projects,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  loadAddressedRunnerCatalog,
  loadRunnerCatalog,
} from "@/lib/acp-runners/catalog";
import { readyInteractiveProjectRunnerIds } from "@/lib/execution-host/project-placement";

import { deriveScratchBranchName } from "@/lib/scratch-runs/launch";
import {
  resolveScratchLaunchPlacementOptions,
} from "@/lib/scratch-runs/placement";
import {
  taskLaunchPlacementSchema,
  type TaskLaunchPlacementPolicy,
} from "@/lib/tasks/launch-schema";

const log = pino({
  name: "api-scratch-launch-options",
  level: process.env.LOG_LEVEL ?? "info",
});

type ProjectRow = typeof projects.$inferSelect;

const FORWARDED_LAUNCH_OPTION_REASONS = new Set([
  "invalid_placement",
  "host_ineligible",
]);

function httpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "CONFIG":
      return 400;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    default:
      return 500;
  }
}

function errorResponse(err: unknown): NextResponse {
  if (isMaisterError(err)) {
    const reason =
      typeof err.details?.reason === "string" &&
      FORWARDED_LAUNCH_OPTION_REASONS.has(err.details.reason)
        ? err.details.reason
        : undefined;

    return privateJson(
      {
        code: err.code,
        message: err.message,
        ...(reason ? { details: { reason } } : {}),
      },
      httpStatusForCode(err.code),
    );
  }
  const errorType = err instanceof Error ? err.name : typeof err;

  log.error({ errorType }, "GET /api/scratch-runs/launch-options error");

  return privateJson({ code: "CRASH", message: "internal error" }, 500);
}

async function visibleProjects(
  db: Db,
  user: { id: string; role: string },
): Promise<ProjectRow[]> {
  if (user.role === "admin") {
    return db.select().from(projects).where(isNull(projects.archivedAt));
  }

  const allowedRoles = projectRolesForActions(["launchRun"]);
  const membershipRows = await db
    .select({ projectId: projectMembers.projectId, role: projectMembers.role })
    .from(projectMembers)
    .where(
      and(
        eq(projectMembers.userId, user.id),
        inArray(projectMembers.role, allowedRoles),
      ),
    );
  const projectIds = membershipRows
    .filter((row) => allowedRoles.includes(row.role))
    .map((row) => row.projectId);

  if (projectIds.length === 0) return [];

  return db
    .select()
    .from(projects)
    .where(and(inArray(projects.id, projectIds), isNull(projects.archivedAt)));
}

function selectedProject(
  projectRows: readonly ProjectRow[],
  requestedProjectId: string | null,
): ProjectRow | null {
  if (requestedProjectId) {
    const project = projectRows.find((row) => row.id === requestedProjectId);

    if (!project) {
      throw new MaisterError("PRECONDITION", "Project is not available");
    }

    return project;
  }
  if (projectRows.length === 0) return null;

  return projectRows[0];
}

function capabilityOption(record: CapabilityCatalogRecord) {
  return {
    id: record.capabilityRefId,
    recordId: record.id,
    kind: record.kind,
    label: record.label,
    source: record.source,
    enforceability: record.enforceability,
    selectedByDefault: record.selectedByDefault,
    agents: record.agents,
  };
}

function runnerLabel(row: RunnerCatalogEntry): string {
  return `${row.id} · ${row.model}`;
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    const db = getDb();
    const url = new URL(req.url);
    const requestedProjectId = url.searchParams.get("projectId");
    const placementKindParam = url.searchParams.get("placementKind");
    const executionHostIdParam = url.searchParams.get("executionHostId");
    let requestedPlacement: TaskLaunchPlacementPolicy | undefined;

    if (placementKindParam || executionHostIdParam) {
      const candidatePlacement =
        !placementKindParam && executionHostIdParam
          ? { kind: "pinned", executionHostId: executionHostIdParam }
          : placementKindParam === "pinned"
            ? { kind: "pinned", executionHostId: executionHostIdParam ?? "" }
            : placementKindParam === "anyEligible" && !executionHostIdParam
              ? { kind: "anyEligible" }
              : {
                  kind: placementKindParam,
                  executionHostId: executionHostIdParam,
                };
      const parsed = taskLaunchPlacementSchema.safeParse(candidatePlacement);

      if (!parsed.success) {
        throw new MaisterError("CONFIG", "Invalid Scratch placement selector", {
          details: { reason: "invalid_placement" },
        });
      }
      requestedPlacement = parsed.data;
    }
    const authorizedSnapshot = await db.transaction(
      async (tx) => {
        const activeUser = await requireActiveUserById(user.id, tx);
        const rows = await visibleProjects(tx, activeUser);
        const selected = selectedProject(rows, requestedProjectId);
        if (!selected) {
          return { projectRows: rows, project: null, placementOptions: null };
        }
        const resolvedPlacement = await resolveScratchLaunchPlacementOptions(
          tx,
          selected,
          activeUser.id,
          requestedPlacement,
          previewDirectHostIds,
        );
        if (
          requestedPlacement?.kind === "pinned" &&
          !resolvedPlacement.choices.some(
            ({ id }) => id === requestedPlacement.executionHostId,
          )
        ) {
          log.warn(
            { projectId: selected.id },
            "Scratch launch options refused an ineligible host",
          );
          throw new MaisterError(
            "PRECONDITION",
            "The selected execution host is not eligible for this project",
            { details: { reason: "host_ineligible" } },
          );
        }
        return {
          projectRows: rows,
          project: selected,
          placementOptions: resolvedPlacement,
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    const { projectRows, project, placementOptions } = authorizedSnapshot;

    if (!project || !placementOptions) {
      return privateJson({
        machine: {
          id: "local",
          label: "Local machine",
          readOnly: true,
        },
        projects: [],
        selectedProjectId: null,
        defaultBaseBranch: null,
        defaultScratchBranch: null,
        defaultRunnerId: null,
        branches: [],
        runners: [],
        workModes: [
          { id: "auto", label: "Auto", selectedByDefault: true },
          { id: "plan_first", label: "Plan first", selectedByDefault: false },
          {
            id: "manual_approval",
            label: "Manual approval",
            selectedByDefault: false,
          },
        ],
        reasoningEfforts: [
          { id: "low", label: "Low", selectedByDefault: false },
          { id: "high", label: "High", selectedByDefault: true },
          { id: "extra", label: "Extra", selectedByDefault: false },
          { id: "ultra", label: "Ultra", selectedByDefault: false },
        ],
        capabilities: {
          mcps: [],
          skills: [],
          rules: [],
          agentDefinitions: [],
          restrictions: [],
          defaultSelectedMcpIds: [],
        },
      });
    }

    const loadRunners = async (): Promise<RunnerCatalogEntry[]> => {
      const catalog = placementOptions.usesAddressedCatalog
        ? await loadAddressedRunnerCatalog(db)
        : await loadRunnerCatalog(db);

      if (!placementOptions.usesAddressedCatalog) return catalog;
      const enabled = catalog.filter((runner) => runner.enabled);
      const ready = await readyInteractiveProjectRunnerIds(
        db,
        project.id,
        placementOptions.runnerHostIds,
        enabled.map(({ id }) => id),
        placementOptions.effectivePolicy,
      );

      return enabled.map((runner) => ({
        ...runner,
        ready: ready.has(runner.id),
      }));
    };


    const [branchRows, runnerCatalog, runtimeRows, { catalog: capabilities }] =
      await Promise.all([
        launchBranches(db, {
          projectId: project.id,
          actorId: user.id,
          repoPath: project.repoPath,
          hostId: placementOptions.branchHostId ?? undefined,
          addressed: placementOptions.usesAddressedCatalog,
        }),
        loadRunners(),
        db
          .select()
          .from(platformRuntimeSettings)
          .where(eq(platformRuntimeSettings.id, "singleton")),
        loadScratchCapabilityCatalog(project.id, db),
      ]);
    const defaultScratchBranch = deriveScratchBranchName({
      branchPrefix: project.branchPrefix,
      projectSlug: project.slug,
      requestedName: "scratch",
      runId: randomUUID(),
    });
    const mcps = capabilities.filter((record) => record.kind === "mcp");
    const platformRuntime = runtimeRows[0];

    if (!platformRuntime) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "platform default ACP runner is not configured",
      );
    }

    const configuredDefault =
      project.defaultRunnerId ?? platformRuntime.defaultRunnerId;
    const defaultRunnerId = runnerCatalog.find(
      (runner) =>
        runner.id === configuredDefault && runner.enabled && runner.ready,
    )?.id ?? null;

    const pinnedHostId =
      placementOptions.effectivePolicy?.kind === "pinned"
        ? placementOptions.effectivePolicy.executionHostId
        : placementOptions.effectivePolicy === null
          ? placementOptions.branchHostId
          : null;
    const selectedHostChoice = pinnedHostId
      ? placementOptions.choices.find((c) => c.id === pinnedHostId)
      : undefined;

    return privateJson({
      machine: selectedHostChoice
        ? {
            id: selectedHostChoice.id,
            label: selectedHostChoice.displayName,
            readOnly: false,
          }
        : {
            id:
              placementOptions.effectivePolicy?.kind === "anyEligible"
                ? "auto"
                : "local",
            label:
              placementOptions.effectivePolicy?.kind === "anyEligible"
                ? "Auto"
                : "Local machine",
            readOnly:
              placementOptions.choices.length === 0 &&
              !project.executionHostAutoPlacement,
          },
      placementOptions: {
        projectDefault: placementOptions.projectDefault,
        defaultExecutionHostId: project.defaultExecutionHostId ?? null,
        candidates: placementOptions.candidates,
      },
      placement: {
        policy: placementOptions.effectivePolicy,
        inherited: placementOptions.inherited,
        autoPlacementEnabled: Boolean(project.executionHostAutoPlacement),
        defaultExecutionHostId: project.defaultExecutionHostId ?? null,
        choices: placementOptions.choices,
      },
      projects: projectRows.map((row) => ({
        id: row.id,
        slug: row.slug,
        name: row.name,
        mainBranch: row.mainBranch,
        branchPrefix: row.branchPrefix,
        defaultRunnerId: row.defaultRunnerId ?? null,
      })),
      selectedProjectId: project.id,
      defaultBaseBranch: branchRows.branches.includes(project.mainBranch)
        ? project.mainBranch
        : null,
      defaultScratchBranch,
      defaultRunnerId,
      ...branchRows,
      runners: runnerCatalog.map((row: RunnerCatalogEntry) => ({
        id: row.id,
        displayLabel: runnerLabel(row),
        adapter: row.adapter,
        capabilityAgent: row.capabilityAgent,
        model: row.model,
        providerKind: row.providerKind,
        permissionPolicy: row.permissionPolicy,
        enabled: row.enabled,
        ready: row.ready,
      })),
      workModes: [
        { id: "auto", label: "Auto", selectedByDefault: true },
        { id: "plan_first", label: "Plan first", selectedByDefault: false },
        {
          id: "manual_approval",
          label: "Manual approval",
          selectedByDefault: false,
        },
      ],
      reasoningEfforts: [
        { id: "low", label: "Low", selectedByDefault: false },
        { id: "high", label: "High", selectedByDefault: true },
        { id: "extra", label: "Extra", selectedByDefault: false },
        { id: "ultra", label: "Ultra", selectedByDefault: false },
      ],
      capabilities: {
        mcps: mcps.map(capabilityOption),
        skills: capabilities
          .filter((record) => record.kind === "skill")
          .map(capabilityOption),
        rules: capabilities
          .filter((record) => record.kind === "rule")
          .map(capabilityOption),
        agentDefinitions: capabilities
          .filter((record) => record.kind === "agent_definition")
          .map(capabilityOption),
        restrictions: capabilities
          .filter((record) => record.kind === "restriction")
          .map(capabilityOption),
        defaultSelectedMcpIds: [
          ...new Set(
            mcps
              .filter((record) => record.selectedByDefault)
              .map((record) => record.capabilityRefId),
          ),
        ],
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
