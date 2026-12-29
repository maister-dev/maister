import "server-only";

import type { PackageInstallManifest } from "./attach";
import type { Db } from "@/lib/execution-host/db";
import type { Flow, FlowRevision } from "@/lib/db/schema";

import { and, eq, inArray } from "drizzle-orm";

import { packageFlowAlias } from "../../../runtime/package-names";
import { packageFlowSources } from "./flow-members";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  localFlowId,
  matchesPackageFlowRef,
} from "@/lib/flows/package-flow-ref";

// FIXME(any): dual drizzle-orm peer-dep variants (see catalog.ts).
const { packageInstalls, flowRevisions, tasks } =
  schemaModule as unknown as Record<string, any>;

// The variant/recipe package-pin picker feed — the valid install set for a
// task's flow: Installed + trusted (allow-list) installs shipping a member
// revision with the flow's ref id. Never free-text; the client only ever picks
// from this server-filtered set. Lives here (not lib/experiments) so the
// evaluations pin-options route survives the ADR-150 experiment removal.
export type PinInstallOption = {
  packageInstallId: string;
  packageName: string;
  versionLabel: string;
  kind: "local_cut" | "upstream";
};

/** A bare legacy ref and a local name shaped like another package's alias
 * must both be interpreted in the selected enablement's own namespace. */
async function readFlowPinSource(
  db: Db,
  flowRowId: string,
): Promise<{ name: string; localId: string; ref: string } | null> {
  const { flows, packageInstalls } = schemaModule;
  const [row] = await db
    .select({
      ref: flows.flowRefId,
      manifest: flows.manifest,
      name: packageInstalls.name,
    })
    .from(flows)
    .innerJoin(packageInstalls, eq(packageInstalls.id, flows.packageInstallId))
    .where(eq(flows.id, flowRowId));

  if (!row) return null;
  const localId = localFlowId({
    id: flowRowId,
    packageName: row.name,
    flowRefId: row.ref,
    manifestName: (row.manifest as { name?: string })?.name ?? null,
  });

  return { name: row.name, localId, ref: row.ref };
}

/** An evaluation can explicitly compare a fork with its upstream revision.
 * Resolve the upstream's own trusted material, never a sibling at the same SHA.
 * Normal package pins remain scoped to their requested ref. */
export async function evaluationFlowInstall(
  db: Db,
  flow: Pick<Flow, "id" | "flowRefId">,
  revision: Pick<FlowRevision, "resolvedRevision" | "flowRefId" | "source">,
): Promise<string | null> {
  const owner = await readFlowPinSource(db, flow.id);

  if (!owner || owner.ref !== flow.flowRefId) return null;
  const { localId } = owner;
  const installs = await db
    .select()
    .from(schemaModule.packageInstalls)
    .where(
      and(
        eq(packageInstalls.resolvedRevision, revision.resolvedRevision),
        eq(packageInstalls.packageStatus, "Installed"),
        inArray(packageInstalls.trustStatus, ["trusted", "trusted_by_policy"]),
      ),
    );

  for (const install of installs) {
    const member = (
      install.manifest as PackageInstallManifest
    ).spec?.flows?.find((item) => item.id === localId);

    if (
      member &&
      matchesPackageFlowRef(install.name, localId, revision.flowRefId) &&
      packageFlowSources(install.installedPath, member.path).includes(
        revision.source,
      )
    )
      return install.id;
  }
  return null;
}

export async function listEligiblePinInstalls(args: {
  db: any;
  taskId: string;
}): Promise<PinInstallOption[]> {
  const taskRows = await args.db
    .select()
    .from(tasks)
    .where(eq(tasks.id, args.taskId));
  const task = taskRows[0];

  if (!task?.flowId) return [];

  const owner = await readFlowPinSource(args.db, task.flowId);

  if (!owner) return [];

  const { localId } = owner;
  const refs = [localId, packageFlowAlias(owner.name, localId)];
  const rows = await args.db
    .select({
      packageInstallId: packageInstalls.id,
      packageName: packageInstalls.name,
      versionLabel: packageInstalls.versionLabel,
      sourceLocalPackageId: packageInstalls.sourceLocalPackageId,
      installedPath: packageInstalls.installedPath,
      manifest: packageInstalls.manifest,
      source: flowRevisions.source,
    })
    .from(packageInstalls)
    .innerJoin(
      flowRevisions,
      and(
        eq(flowRevisions.resolvedRevision, packageInstalls.resolvedRevision),
        inArray(flowRevisions.flowRefId, refs),
      ),
    )
    .where(
      and(
        eq(packageInstalls.packageStatus, "Installed"),
        eq(packageInstalls.name, owner.name),
        inArray(packageInstalls.trustStatus, ["trusted", "trusted_by_policy"]),
      ),
    );

  // One install may have both a legacy and a namespaced revision.
  const eligible = new Map<string, PinInstallOption>();

  for (const row of rows) {
    const member = (row.manifest as PackageInstallManifest).spec?.flows?.find(
      (flow) => flow.id === localId,
    );

    if (
      !member ||
      !packageFlowSources(row.installedPath, member.path).includes(row.source)
    )
      continue;
    eligible.set(row.packageInstallId, {
      packageInstallId: row.packageInstallId,
      packageName: row.packageName,
      versionLabel: row.versionLabel,
      kind: row.sourceLocalPackageId ? "local_cut" : "upstream",
    });
  }

  return [...eligible.values()];
}

// ADR-132 §a: the ephemeral-pin allow-list matrix — resolve the flow revision
// an explicitly named `package_installs` row ships for a flow ref id.
// Refusals: unknown install → CONFIG; not Installed / untrusted →
// PRECONDITION; no member revision with the flow's ref id → CONFIG naming
// both ids. Shared by the launch pin (`launchRunStaged`), the try_once
// translation, and the evaluation controlled-launch batch validation — one
// matrix, every entry point.
export async function resolvePinnedFlowRevisionForRefId(
  db: any,
  args: { flowRowId: string; flowRefId: string; packageInstallId: string },
): Promise<Record<string, any>> {
  const pinInstallRows = await db
    .select()
    .from(packageInstalls)
    .where(eq(packageInstalls.id, args.packageInstallId));
  const pinInstall = pinInstallRows[0];

  if (!pinInstall) {
    throw new MaisterError(
      "CONFIG",
      `packagePin install not found: ${args.packageInstallId}`,
    );
  }
  if (pinInstall.packageStatus !== "Installed") {
    throw new MaisterError(
      "PRECONDITION",
      `packagePin install ${pinInstall.id} is ${pinInstall.packageStatus}, not Installed`,
    );
  }
  if (
    pinInstall.trustStatus !== "trusted" &&
    pinInstall.trustStatus !== "trusted_by_policy"
  ) {
    // Allow-list, not a `=== "untrusted"` deny-list: a future trust status
    // (e.g. `pending`) must fail closed, never silently pin.
    throw new MaisterError(
      "PRECONDITION",
      `packagePin install ${pinInstall.id} is not trusted (${pinInstall.trustStatus}) — confirm trust before pinning a run to it`,
    );
  }

  const owner = await readFlowPinSource(db, args.flowRowId);
  const members = (pinInstall.manifest as PackageInstallManifest).spec?.flows;
  const member =
    owner && owner.ref === args.flowRefId && owner.name === pinInstall.name
      ? members?.find((flow) => flow.id === owner.localId)
      : undefined;
  const pinRevisionRows = member
    ? await db
        .select()
        .from(flowRevisions)
        .where(
          and(
            inArray(flowRevisions.flowRefId, [
              packageFlowAlias(pinInstall.name, member.id),
              member.id,
            ]),
            eq(flowRevisions.resolvedRevision, pinInstall.resolvedRevision),
            inArray(
              flowRevisions.source,
              packageFlowSources(pinInstall.installedPath, member.path),
            ),
          ),
        )
    : [];
  const pinnedRevision =
    pinRevisionRows.find(
      (row: typeof schemaModule.flowRevisions.$inferSelect) =>
        row.flowRefId === args.flowRefId,
    ) ?? pinRevisionRows[0];

  if (!pinnedRevision) {
    throw new MaisterError(
      "CONFIG",
      `packagePin install ${pinInstall.id} does not ship a revision of flow "${args.flowRefId}"`,
    );
  }

  return pinnedRevision;
}
