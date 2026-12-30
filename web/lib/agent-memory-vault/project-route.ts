import "server-only";

import type { NextResponse } from "next/server";
import type { PrepareVaultAccess } from "./store";

import { requireActiveSession } from "@/lib/authz";
import { decodeRouteParam } from "@/lib/route-params";

import { vaultErrorResponse } from "./http";
import {
  prepareExistingProjectVault,
  prepareHumanProjectVault,
} from "./project-access";

export type ProjectVaultRoute = Readonly<{
  params: Promise<{ slug: string; agentId: string }>;
}>;

export async function withProjectVault(
  route: ProjectVaultRoute,
  action: "readRepoFiles" | "editSettings",
  work: (
    prepare: PrepareVaultAccess,
    readExisting: PrepareVaultAccess,
  ) => Promise<NextResponse>,
): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    const { slug, agentId } = await route.params;

    const actor = {
      userId: user.id,
      slug,
      agentId: decodeRouteParam(agentId, "agentId"),
    };

    return await work(
      prepareHumanProjectVault({ ...actor, action }),
      prepareExistingProjectVault(actor),
    );
  } catch (error) {
    return vaultErrorResponse(error, "project agent vault");
  }
}
