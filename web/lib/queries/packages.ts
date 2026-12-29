import "server-only";

import type { PackageInstallRow } from "@/components/settings/package-sources-panel";
import type { PackageSourceRow } from "@/components/settings/package-source-modal";
import type { DiscoveredPackageEntry } from "@/lib/db/schema";
import type { PackageBom } from "@/lib/queries/package-bom";
import type { PackageInstallManifest } from "@/lib/packages/attach";
import type { FlowLayout } from "@/lib/flows/graph/presentation-layout";
import type { GraphTopology } from "@/lib/queries/flow-graph-view";

import { join } from "node:path";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import { readProjectDeclarations } from "@/lib/project-dependencies/read";
import { requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { loadRetainedFlowManifest } from "@/lib/config";
import { compileManifest } from "@/lib/flows/graph/compile";
import { LEGACY_STEPS_REFUSAL_MESSAGE } from "@/lib/flows/manifest-shape";
import {
  classifyStoredFlowManifest,
  getFlowManifestIncompatibility,
  type FlowManifestIncompatibility,
} from "@/lib/flows/manifest-parser";
import { resolveConfinedFlowYaml } from "@/lib/flows/package-content";
import { matchesPackageFlowRef } from "@/lib/flows/package-flow-ref";
import { presentationLayout } from "@/lib/flows/graph/presentation-layout";
import { packageFlowSources } from "@/lib/packages/flow-members";
import {
  classifyVersionTargets,
  readAttachedPackageFlowIds,
  storedPackageFlowIds,
  defaultPackageSourceUrls,
  deriveUpdateAvailable,
  type PackageVersionTarget,
} from "@/lib/packages/catalog";
import { buildGraphTopology } from "@/lib/queries/flow-graph-view";
import {
  buildPackageBom,
  installedPackageSource,
} from "@/lib/queries/package-bom";

// Re-exported for existing importers of `@/lib/queries/packages` (ADR-116 moved
// the canonical definitions to `package-bom.ts`).
export type {
  PackageBom,
  PackageBomAgent,
  PackageBomFlow,
  PackageBomFlowFrontmatter,
  PackageBomFlowGraph,
  PackageBomMcp,
  PackageBomRule,
  PackageBomSkill,
  PackageBomSubagent,
} from "@/lib/queries/package-bom";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { packageInstalls, packageSources, projectPackageAttachments } =
  schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "project-package-compatibility",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function getProjectDependencyDeclarations(projectId: string) {
  const { user } = await requireProjectAction(projectId, "managePackages");

  return readProjectDeclarations(getDb(), projectId, user.role === "admin");
}

export type ProjectPackageVersionTarget = PackageVersionTarget & {
  compatible: boolean;
  incompatibilityReason: string | null;
};

export type ProjectPackageAttachmentView = {
  id: string;
  packageInstallId: string;
  packageName: string;
  sourceLocalPackageName: string | null;
  versionLabel: string;
  resolvedRevision: string;
  trustStatus: string;
  affectedProjectCount?: number;
  attachedAt: string;
  updateAvailable: boolean;
  // The single newest strictly-newer installed version (default one-click
  // upgrade), and all strictly-older installed versions (explicit downgrade
  // path). An older version is NEVER surfaced as an upgrade.
  upgradeTarget: ProjectPackageVersionTarget | null;
  downgradeTargets: ProjectPackageVersionTarget[];
  flows: string[];
};

export type AvailablePackageInstallView = {
  id: string;
  name: string;
  versionLabel: string;
  resolvedRevision: string;
  trustStatus: string;
  flows: string[];
  compatible: boolean;
  incompatibilityReason: string | null;
  // ADR-132 §c: non-null for a Studio fork's cut — the back-edge to the local
  // package. The picker badges these and, on a name collision with an
  // existing attachment, links the rename explainer to the fork's editor.
  sourceLocalPackageId: string | null;
  sourceLocalPackageName: string | null;
};

export type PackageCompatibility = Pick<
  AvailablePackageInstallView,
  "compatible" | "incompatibilityReason"
>;

export const INVALID_PACKAGE_MANIFEST_REMEDIATION =
  "Package flow manifest is invalid. Fix it and install a new package version.";

const UNKNOWN_PACKAGE_COMPATIBILITY: PackageCompatibility = {
  compatible: false,
  incompatibilityReason: "Package flow manifest compatibility is unavailable",
};

export type PackageCompatibilityInstall = {
  id: string;
  installedPath: string;
  manifest: unknown;
  name?: string;
};

export type PackageCompatibilityResolver = (
  install: PackageCompatibilityInstall,
) => Promise<PackageCompatibility>;

function compatibilityReasonFromIncompatibility(
  reason: FlowManifestIncompatibility,
): PackageCompatibility {
  if (reason.kind === "legacy_steps") {
    return {
      compatible: false,
      incompatibilityReason: LEGACY_STEPS_REFUSAL_MESSAGE,
    };
  }

  if (reason.kind === "engine_incompatible") {
    return { compatible: false, incompatibilityReason: reason.message };
  }

  return {
    compatible: false,
    incompatibilityReason: INVALID_PACKAGE_MANIFEST_REMEDIATION,
  };
}

export function packageCompatibilityReasonFromError(
  err: unknown,
): PackageCompatibility {
  const incompatibility = getFlowManifestIncompatibility(err);

  if (incompatibility) {
    return compatibilityReasonFromIncompatibility(incompatibility);
  }

  return {
    compatible: false,
    incompatibilityReason: INVALID_PACKAGE_MANIFEST_REMEDIATION,
  };
}

async function assessPackageCompatibility(
  install: PackageCompatibilityInstall,
): Promise<PackageCompatibility> {
  // `install.manifest` is a jsonb column, so this cast asserts a shape the
  // database does not guarantee: a row whose manifest lacks `spec` arrives as a
  // DEFINED object, and `manifest?.spec.flows` then throws past the optional
  // head. That is why the chains below guard every hop, not just the first —
  // the catch here used to repeat the unsafe form, so the handler that converts
  // a bad manifest into a compatibility reason threw too and took the Studio
  // overview page down with a 500 instead of degrading.
  const manifest = install.manifest as PackageInstallManifest | undefined;

  try {
    for (const flow of manifest?.spec?.flows ?? []) {
      const flowManifest = await loadRetainedFlowManifest(
        join(install.installedPath, flow.path, "flow.yaml"),
        {
          errorCode: "CONFIG",
          surface: "project-package-compatibility",
        },
      );
      const compatibility = classifyStoredFlowManifest(flowManifest);

      if (!compatibility.compatible) {
        log.warn(
          {
            packageInstallId: install.id,
            packageName: install.name,
            flowId: flow.id,
            incompatibilityKind: compatibility.reason.kind,
          },
          "package flow manifest is not executable on this engine",
        );

        return compatibilityReasonFromIncompatibility(compatibility.reason);
      }
    }

    return { compatible: true, incompatibilityReason: null };
  } catch (err) {
    log.warn(
      {
        packageInstallId: install.id,
        packageName: install.name,
        flowIds: storedPackageFlowIds(manifest) ?? [],
        err: err instanceof Error ? err.message : String(err),
      },
      "package flow manifest compatibility check failed",
    );

    return packageCompatibilityReasonFromError(err);
  }
}

// The same install may be reached through many project attachments while a
// Studio request is building its view. Memoize promises, not results, so
// concurrent callers share one disk parse without hiding failures.
export function createPackageCompatibilityResolver(): PackageCompatibilityResolver {
  const cache = new Map<string, Promise<PackageCompatibility>>();

  return (install) => {
    const cached = cache.get(install.id);

    if (cached) return cached;

    const resolution = assessPackageCompatibility(install);

    cache.set(install.id, resolution);

    return resolution;
  };
}

function packageInstallsWithLocalName() {
  const { localPackages, packageInstalls } = schemaModule;

  return getDb()
    .select({
      install: packageInstalls,
      sourceLocalPackageName: localPackages.name,
    })
    .from(packageInstalls)
    .leftJoin(
      localPackages,
      eq(localPackages.id, packageInstalls.sourceLocalPackageId),
    );
}

// DTO projections for the project packages tab (ADR-088). `installed_path`
// never leaves the server.
export async function getProjectPackageAttachments(
  projectId: string,
  args: {
    compatibilityResolver?: PackageCompatibilityResolver;
    includeAffectedProjectCount?: boolean;
  } = {},
): Promise<ProjectPackageAttachmentView[]> {
  const db = getDb() as any;
  const resolveCompatibility =
    args.compatibilityResolver ?? createPackageCompatibilityResolver();
  const attachments = await db
    .select()
    .from(projectPackageAttachments)
    .where(eq(projectPackageAttachments.projectId, projectId));

  if (attachments.length === 0) return [];

  const installs = await packageInstallsWithLocalName().where(
    inArray(
      schemaModule.packageInstalls.id,
      attachments.map((a: any) => a.packageInstallId),
    ),
  );
  const members = await readAttachedPackageFlowIds(
    db,
    projectId,
    installs.map((row) => row.install),
  );
  const attachedInstallIds = attachments.map(
    (attachment: any) => attachment.packageInstallId as string,
  );
  const affectedProjectCountByInstallId = args.includeAffectedProjectCount
    ? new Map<string, number>(
        (
          await db
            .select({
              packageInstallId: projectPackageAttachments.packageInstallId,
              value: sql<number>`count(distinct ${projectPackageAttachments.projectId})`,
            })
            .from(projectPackageAttachments)
            .where(
              inArray(
                projectPackageAttachments.packageInstallId,
                attachedInstallIds,
              ),
            )
            .groupBy(projectPackageAttachments.packageInstallId)
        ).map((row: any) => [
          row.packageInstallId as string,
          Number(row.value),
        ]),
      )
    : null;
  const installById = new Map(installs.map((row) => [row.install.id, row]));
  const sources = await db.select().from(packageSources);
  const discoveredByUrl = new Map<string, DiscoveredPackageEntry[]>(
    sources.map((s: any) => [s.url, s.discovered ?? []]),
  );
  // ADR-132: the update-available carve is by SOURCE KIND — thread it (an
  // install with no source row, e.g. a Studio cut, has no kind).
  const kindByUrl = new Map<string, "git" | "local">(
    sources.map((s: any) => [s.url, (s.kind ?? "git") as "git" | "local"]),
  );

  const attachedNames = [
    ...new Set(attachments.map((a: any) => a.packageName as string)),
  ];
  const siblingInstalls = await db
    .select()
    .from(packageInstalls)
    .where(
      and(
        eq(packageInstalls.packageStatus, "Installed"),
        inArray(packageInstalls.name, attachedNames),
      ),
    );

  const compatibilityByInstallId = new Map<string, PackageCompatibility>(
    await Promise.all(
      siblingInstalls.map(
        async (install: any) =>
          [install.id as string, await resolveCompatibility(install)] as const,
      ),
    ),
  );

  return attachments.map((att: any) => {
    const installed = installById.get(att.packageInstallId);
    const install = installed?.install;
    const sourceKind = install ? kindByUrl.get(install.sourceUrl) : undefined;
    const discoveredEntry = install
      ? (discoveredByUrl.get(install.sourceUrl) ?? []).find(
          (d) => d.name === att.packageName,
        )
      : undefined;
    const { upgrade, downgrade } = classifyVersionTargets({
      currentVersionLabel: install?.versionLabel ?? "",
      candidates: install
        ? siblingInstalls
            .filter(
              (s: any) =>
                s.name === att.packageName &&
                s.sourceUrl === install.sourceUrl &&
                s.id !== install.id,
            )
            .map((s: any) => ({
              installId: s.id as string,
              versionLabel: s.versionLabel as string,
            }))
        : [],
      sourceKind,
      discoveredDigestLabel: discoveredEntry?.digestVersionLabel ?? null,
    });

    return {
      id: att.id,
      packageInstallId: att.packageInstallId,
      packageName: att.packageName,
      sourceLocalPackageName: installed?.sourceLocalPackageName ?? null,
      versionLabel: install?.versionLabel ?? "",
      resolvedRevision: install?.resolvedRevision ?? "",
      trustStatus: install?.trustStatus ?? "untrusted",
      ...(affectedProjectCountByInstallId
        ? {
            affectedProjectCount:
              affectedProjectCountByInstallId.get(att.packageInstallId) ?? 0,
          }
        : {}),
      attachedAt:
        att.attachedAt instanceof Date
          ? att.attachedAt.toISOString()
          : String(att.attachedAt),
      updateAvailable: install
        ? deriveUpdateAvailable({
            packageName: att.packageName,
            versionLabel: install.versionLabel,
            discovered: discoveredByUrl.get(install.sourceUrl) ?? [],
            sourceKind,
          })
        : false,
      upgradeTarget: upgrade
        ? {
            ...upgrade,
            ...(compatibilityByInstallId.get(upgrade.installId) ??
              UNKNOWN_PACKAGE_COMPATIBILITY),
          }
        : null,
      downgradeTargets: downgrade.map((target) => ({
        ...target,
        ...(compatibilityByInstallId.get(target.installId) ??
          UNKNOWN_PACKAGE_COMPATIBILITY),
      })),
      flows: members.get(att.packageInstallId) ?? [],
    };
  });
}

export async function getAvailablePackageInstalls(): Promise<
  AvailablePackageInstallView[]
> {
  const installs = await packageInstallsWithLocalName().where(
    eq(schemaModule.packageInstalls.packageStatus, "Installed"),
  );

  const resolveCompatibility = createPackageCompatibilityResolver();

  return Promise.all(
    installs.map(async ({ install, sourceLocalPackageName }) => {
      const compatibility = await resolveCompatibility(install);

      return {
        id: install.id,
        name: install.name,
        versionLabel: install.versionLabel,
        resolvedRevision: install.resolvedRevision,
        trustStatus: install.trustStatus,
        flows: storedPackageFlowIds(install.manifest) ?? [],
        sourceLocalPackageId: install.sourceLocalPackageId ?? null,
        sourceLocalPackageName,
        ...compatibility,
      };
    }),
  );
}

export async function getStudioInstallForFlowRevision(
  projectId: string,
  flowRefId: string,
  revision: { resolvedRevision: string; versionLabel: string; source?: string },
): Promise<{ id: string; name: string; localId: string } | null> {
  if (!revision.source) return null;

  const { source } = revision;

  const installs = schemaModule.packageInstalls;
  const attachments = schemaModule.projectPackageAttachments;
  const rows = await getDb()
    .select({
      id: installs.id,
      name: installs.name,
      manifest: installs.manifest,
      installedPath: installs.installedPath,
      versionLabel: installs.versionLabel,
      attachmentId: attachments.id,
    })
    .from(installs)
    .leftJoin(
      attachments,
      and(
        eq(attachments.projectId, projectId),
        eq(attachments.packageInstallId, installs.id),
      ),
    )
    .where(
      and(
        eq(installs.packageStatus, "Installed"),
        eq(installs.resolvedRevision, revision.resolvedRevision),
      ),
    );
  const matches = rows.flatMap((row) => {
    // Package attachment normalizes Git tag labels for member Flow revisions.
    if (row.versionLabel.replaceAll("/", "-") !== revision.versionLabel)
      return [];

    const manifest = row.manifest as PackageInstallManifest;

    return (manifest.spec?.flows ?? []).flatMap((flow) =>
      matchesPackageFlowRef(row.name, flow.id, flowRefId) &&
      packageFlowSources(row.installedPath, flow.path).includes(source)
        ? [{ ...row, localId: flow.id }]
        : [],
    );
  });

  const attached = matches.filter((row) => row.attachmentId);
  const match =
    attached.length === 1
      ? attached[0]
      : matches.length === 1
        ? matches[0]
        : null;

  return match && { id: match.id, name: match.name, localId: match.localId };
}

export async function getNamedPackageAttachmentIds(
  name: string,
  projectIds: string[],
): Promise<Map<string, string>> {
  if (!projectIds.length) return new Map();

  const table = schemaModule.projectPackageAttachments;
  const rows = await getDb()
    .select({ projectId: table.projectId, installId: table.packageInstallId })
    .from(table)
    .where(
      and(eq(table.packageName, name), inArray(table.projectId, projectIds)),
    );

  return new Map(rows.map((row) => [row.projectId, row.installId]));
}

// The set of project ids that have the named package attached (any version) —
// powers the Studio "attach to a project" dialog's already-attached markers.
export async function getProjectIdsAttachedToPackage(
  packageName: string,
): Promise<string[]> {
  const db = getDb() as any;
  const rows = await db
    .select({ projectId: projectPackageAttachments.projectId })
    .from(projectPackageAttachments)
    .where(eq(projectPackageAttachments.packageName, packageName));
  const projectIds = rows.map((r: any) => r.projectId as string) as string[];

  return [...new Set(projectIds)];
}

export type StudioPackageInstallView = {
  id: string;
  name: string;
  sourceUrl: string;
  versionLabel: string;
  trustStatus: string;
  compatible: boolean;
  incompatibilityReason: string | null;
  counts: {
    flows: number;
    skills: number;
    platformAgents: number;
    subagents: number;
    mcps: number;
    rules: number;
  };
};

// Studio-scoped projection of installed packages: carries `sourceUrl` (for
// package grouping + the Local badge) and per-kind member counts derived from
// the stored manifest — fields the project-packages-tab DTO does not expose.
export async function getStudioPackageInstalls(
  args: { compatibilityResolver?: PackageCompatibilityResolver } = {},
): Promise<StudioPackageInstallView[]> {
  const db = getDb() as any;
  const installs = await db
    .select()
    .from(packageInstalls)
    .where(eq(packageInstalls.packageStatus, "Installed"));

  const resolveCompatibility =
    args.compatibilityResolver ?? createPackageCompatibilityResolver();

  return Promise.all(
    installs.map(async (install: any) => {
      const manifest = install.manifest as PackageInstallManifest | undefined;
      const compatibility = await resolveCompatibility(install);

      return {
        id: install.id,
        name: install.name,
        sourceUrl: install.sourceUrl,
        versionLabel: install.versionLabel,
        trustStatus: install.trustStatus,
        ...compatibility,
        counts: {
          flows: manifest?.spec?.flows?.length ?? 0,
          skills: manifest?.inventory?.skills?.length ?? 0,
          platformAgents: manifest?.inventory?.platformAgents?.length ?? 0,
          subagents: manifest?.inventory?.agents?.length ?? 0,
          mcps: manifest?.spec?.mcps?.length ?? 0,
          // Rules live inside capability bundles and are not inventoried in the
          // manifest (only skills/agents are); a real count needs Phase C disk reads.
          rules: 0,
        },
      };
    }),
  );
}

// Props for the platform `PackageSourcesPanel`, shared by the admin `/settings`
// page and the Studio Sources surface. Mirrors the `/settings` package slice;
// `installed_path` never leaves the server.
export async function loadPackageSourcesView(): Promise<{
  sources: PackageSourceRow[];
  installs: PackageInstallRow[];
}> {
  const db = getDb() as any;
  const builtInUrls = new Set(defaultPackageSourceUrls());
  const [pkgSources, pkgInstalls] = await Promise.all([
    db.select().from(packageSources),
    db.select().from(packageInstalls),
  ]);

  return {
    sources: pkgSources.map((s: any) => ({
      id: s.id,
      url: s.url,
      kind: (s.kind ?? "git") as "git" | "local",
      baseBranch: s.baseBranch ?? null,
      enabled: s.enabled,
      note: s.note ?? null,
      discovered: s.discovered ?? [],
      lastCheckedAt: s.lastCheckedAt ? s.lastCheckedAt.toISOString() : null,
      builtIn: builtInUrls.has(s.url),
    })),
    installs: pkgInstalls.map((i: any) => ({
      id: i.id,
      sourceUrl: i.sourceUrl,
      name: i.name,
      versionLabel: i.versionLabel,
      resolvedRevision: i.resolvedRevision,
      packageStatus: i.packageStatus,
      trustStatus: i.trustStatus,
      flows: (i.manifest?.spec?.flows ?? []).map((f: any) => f.id),
    })),
  };
}

// Bill-of-materials for one package install (ADR-116: now a thin adapter over the
// shared `buildPackageBom` via an installed `PackageSource` — output is unchanged,
// pinned by a characterization snapshot). `installed_path` never leaves the server.
export async function getStudioPackageBom(
  installId: string,
): Promise<PackageBom | null> {
  const db = getDb() as any;
  const rows = await db
    .select()
    .from(packageInstalls)
    .where(eq(packageInstalls.id, installId));
  const install = rows[0];

  if (!install) return null;

  return buildPackageBom(
    installedPackageSource({
      id: install.id as string,
      installedPath: install.installedPath as string,
      manifest: install.manifest as PackageInstallManifest | undefined,
    }),
  );
}

export type StudioFlowGraph = {
  flowId: string;
  topology: GraphTopology;
  layout: FlowLayout;
};

// Read-only graph per member flow of an installed package, for the Studio package
// preview. Each flow.yaml is read from the package's on-disk install path
// (server-controlled `installedPath` + a validated package-relative `path` — no
// user input, no traversal) and compiled. A flow missing on disk or failing to
// parse/compile is omitted — a best-effort preview that never throws.
export async function getStudioPackageFlowGraphs(
  installId: string,
): Promise<StudioFlowGraph[]> {
  const db = getDb() as any;
  const rows = await db
    .select()
    .from(packageInstalls)
    .where(eq(packageInstalls.id, installId));
  const install = rows[0];

  if (!install) return [];

  const manifest = install.manifest as PackageInstallManifest | undefined;
  const graphs: StudioFlowGraph[] = [];

  for (const flow of manifest?.spec?.flows ?? []) {
    try {
      const real = await resolveConfinedFlowYaml(
        install.installedPath,
        flow.path,
      );

      if (!real) continue;

      const parsed = await loadRetainedFlowManifest(real);

      graphs.push({
        flowId: flow.id,
        topology: buildGraphTopology(compileManifest(parsed)),
        layout: presentationLayout(parsed),
      });
    } catch {
      // Missing/invalid flow.yaml on disk → omit from the preview, never throw.
    }
  }

  return graphs;
}
