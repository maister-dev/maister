import { requireLocalProjectPath } from "@/lib/project-source";
import "server-only";

import type { DiscoveredPackageEntry } from "@/lib/db/schema";

import { eq, inArray } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { authorizeManagePackages } from "../flow-packages/_lib";

import * as schemaModule from "@/lib/db/schema";
import { attachPackage } from "@/lib/packages/attach";
import {
  deriveUpdateAvailable,
  readAttachedPackageFlowIds,
} from "@/lib/packages/catalog";
import { readProjectDeclarations } from "@/lib/project-dependencies/read";
import { notFound, packageErrorResponse } from "@/lib/packages/http";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { packageInstalls, packageSources, projectPackageAttachments } =
  schemaModule as unknown as Record<string, any>;

// (ADR-088) Project package attachments. Identifiers: `slug` = url-param →
// project row (authorizeManagePackages); `packageInstallId` = body id
// resolved to a server row (404 on miss). No body field ever names a
// filesystem path.
const attachBodySchema = z
  .object({ packageInstallId: z.string().min(1) })
  .strict();

export async function GET(
  _req: NextRequest,
  ctx: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await ctx.params;

  try {
    const { project, db, user } = await authorizeManagePackages(slug);
    const declarations = await readProjectDeclarations(
      db,
      project.id,
      user.role === "admin",
    );
    const attachments = await db
      .select()
      .from(projectPackageAttachments)
      .where(eq(projectPackageAttachments.projectId, project.id));

    if (attachments.length === 0) {
      return NextResponse.json({ attachments: [], declarations });
    }

    const installs = await db
      .select()
      .from(packageInstalls)
      .where(
        inArray(
          packageInstalls.id,
          attachments.map((a: any) => a.packageInstallId),
        ),
      );
    const members = await readAttachedPackageFlowIds(db, project.id, installs);
    const installById = new Map(installs.map((i: any) => [i.id, i]));
    const sources = await db.select().from(packageSources);
    const discoveredByUrl = new Map<string, DiscoveredPackageEntry[]>(
      sources.map((s: any) => [s.url, s.discovered ?? []]),
    );
    // ADR-132: update-available carve is by SOURCE KIND.
    const kindByUrl = new Map<string, "git" | "local">(
      sources.map((s: any) => [s.url, (s.kind ?? "git") as "git" | "local"]),
    );

    const dto = attachments.map((att: any) => {
      const install = installById.get(att.packageInstallId) as any;

      return {
        id: att.id,
        packageInstallId: att.packageInstallId,
        packageName: att.packageName,
        versionLabel: install?.versionLabel ?? "",
        attachedAt: att.attachedAt,
        updateAvailable: install
          ? deriveUpdateAvailable({
              packageName: att.packageName,
              versionLabel: install.versionLabel,
              discovered: discoveredByUrl.get(install.sourceUrl) ?? [],
              sourceKind: kindByUrl.get(install.sourceUrl),
            })
          : false,
        flows: members.get(att.packageInstallId) ?? [],
      };
    });

    return NextResponse.json({ attachments: dto, declarations });
  } catch (err) {
    return packageErrorResponse(err, `projects/${slug}/packages GET`);
  }
}

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await ctx.params;

  try {
    const { project, db, user } = await authorizeManagePackages(slug);
    const parsed = attachBodySchema.safeParse(await req.json());

    if (!parsed.success) {
      return NextResponse.json(
        {
          code: "CONFIG",
          message: parsed.error.issues[0]?.message ?? "bad body",
        },
        { status: 422 },
      );
    }

    const result = await attachPackage({
      projectId: project.id,
      projectSlug: project.slug,
      packageInstallId: parsed.data.packageInstallId,
      actorGrant: { userId: user.id, action: "managePackages" },
      workspaceRoot: requireLocalProjectPath(project.repoPath, "projects/[slug]/packages/route"),
      db,
    });

    if (result === null) {
      return notFound(
        `package install not found: ${parsed.data.packageInstallId}`,
      );
    }

    return NextResponse.json(
      { ok: true, attachmentId: result.attachmentId },
      { status: 201 },
    );
  } catch (err) {
    return packageErrorResponse(err, `projects/${slug}/packages POST`);
  }
}
