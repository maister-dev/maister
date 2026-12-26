import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";

import { listCompanySpecialists } from "@/lib/agents/company-binding-list";
import {
  getCompanySpecialistBinding,
  getCompanySpecialistBindingRevision,
} from "@/lib/agents/company-bindings";
import { getCompanyFlowBindingRevision } from "@/lib/agents/company-flow-bindings";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { installationCompany } from "@/lib/company/grants";
import { getDb } from "@/lib/db/client";
import { isMaisterError, MaisterError } from "@/lib/errors";

export type CompanySpecialistsSettingsQuery = {
  binding?: string;
  revision?: string;
  kind?: string;
  tab?: string;
  edit?: string;
};

export type CompanyFlowBindingSummary = {
  id: string;
  flow_ref_id: string;
  revision: number;
};

export type InspectionComponentOption = {
  targetId: string;
  componentId: string;
};

export type InspectionScheduleRow = {
  id: string;
  component_id: string;
  cron_expr: string;
  timezone: string;
  revision: number;
};

async function readSelectedBinding(
  db: Db,
  userId: string,
  companyId: string,
  bindingId: string,
) {
  return db.transaction(async (tx) => {
    await authorizeCompanyUserAction(tx, userId, companyId, "specialists:read");
    const {
      rows: [binding],
    } = await tx.execute<{ agent_id: string }>(sql`
      SELECT agent_id FROM company_specialist_bindings WHERE company_id=${companyId} AND id=${bindingId}
    `);

    if (!binding) {
      throw new MaisterError("PRECONDITION", "Specialist binding not found");
    }

    return getCompanySpecialistBinding(tx, userId, binding.agent_id, bindingId);
  });
}

async function readInspectionComponents(
  db: Db,
  userId: string,
  companyId: string,
): Promise<InspectionComponentOption[]> {
  try {
    return await db.transaction(async (tx) => {
      await authorizeCompanyUserAction(tx, userId, companyId, "targets:read");

      return (
        await tx.execute<InspectionComponentOption>(sql`
          SELECT target.id AS "targetId",part.component_id AS "componentId"
          FROM stand_targets target JOIN stand_components part
            ON part.target_id=target.id AND part.config_revision=target.config_revision
          WHERE target.company_id=${companyId} AND target.enabled AND part.config->'actions' ? 'inspect'
          ORDER BY target.id,part.component_id LIMIT 100
        `)
      ).rows;
    });
  } catch (error) {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED") return [];
    throw error;
  }
}

async function readInspectionSchedules(
  db: Db,
  userId: string,
  companyId: string,
): Promise<InspectionScheduleRow[]> {
  try {
    return await db.transaction(async (tx) => {
      await authorizeCompanyUserAction(tx, userId, companyId, "targets:read");

      return (
        await tx.execute<InspectionScheduleRow>(sql`
          SELECT id,stand_inspection->>'componentId' AS component_id,cron_expr,timezone,company_config_revision AS revision
          FROM agent_schedules WHERE company_id=${companyId} AND enabled AND stand_inspection IS NOT NULL
          ORDER BY next_fire_at,id LIMIT 100
        `)
      ).rows;
    });
  } catch (error) {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED") return [];
    throw error;
  }
}

export async function loadCompanySpecialistsSettingsView(
  userId: string,
  query: CompanySpecialistsSettingsQuery,
  db: Db = getDb(),
) {
  const page = await listCompanySpecialists(db, userId, { limit: 50 });
  const { binding, revision, kind } = query;
  const [companyId, flows, canManage] = await db.transaction(async (tx) => {
    const owner = await installationCompany(tx);

    await authorizeCompanyUserAction(tx, userId, owner, "specialists:read");
    const configured = await tx.execute<CompanyFlowBindingSummary>(sql`
      SELECT id,flow_ref_id,revision FROM company_flow_bindings WHERE company_id=${owner}
      ORDER BY flow_ref_id,id LIMIT 50
    `);

    try {
      await authorizeCompanyUserAction(tx, userId, owner, "specialists:manage");

      return [owner, configured.rows, true] as const;
    } catch (error) {
      if (isMaisterError(error) && error.code === "UNAUTHORIZED") {
        return [owner, configured.rows, false] as const;
      }
      throw error;
    }
  });

  const selected =
    binding && kind !== "coordinator"
      ? await readSelectedBinding(db, userId, companyId, binding)
      : undefined;
  const chosen =
    kind === "coordinator" && flows.find(({ id }) => id === binding);
  const snapshot = chosen
    ? await getCompanyFlowBindingRevision(
        db,
        userId,
        chosen.id,
        revision ? Number(revision) : chosen.revision,
      )
    : selected
      ? await getCompanySpecialistBindingRevision(
          db,
          userId,
          selected.id,
          selected.bindingId,
          revision ? Number(revision) : selected.configRevision,
        )
      : null;

  const inspectors = canManage
    ? page.items.filter(
        (item) =>
          item.enabled &&
          !item.installationGrant &&
          item.kind === "operational" &&
          item.targetClasses.includes("stand") &&
          item.grantActions.includes("targets:read") &&
          !item.grantActions.includes("targets:restart") &&
          item.coordinatorFlowRevisionId === null,
      )
    : [];

  const [schedules, components] = await Promise.all([
    canManage ? readInspectionSchedules(db, userId, companyId) : [],
    inspectors.length ? readInspectionComponents(db, userId, companyId) : [],
  ]);

  return {
    page,
    flows,
    snapshot,
    companyId,
    canManage,
    kind,
    selected,
    inspectors,
    schedules,
    components,
  };
}
