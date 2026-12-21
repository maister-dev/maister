import "server-only";

import type { Db } from "./db";
import type { SqlTransaction } from "@/lib/db/sql-types";

import { and, eq, isNull } from "drizzle-orm";
import pino from "pino";

import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { authorizeCompanyAdministrator } from "@/lib/company/grants";
import { companies, executionHosts } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { isHostGrantedToCompany } from "./company-grants";

const log = pino({
  name: "company.host-grants",
  level: process.env.LOG_LEVEL ?? "info",
});

export type CompanyHostPreferencesDto = Readonly<{
  companyId: string;
  defaultExecutionHostId: string | null;
  executionHostPreferenceRevision: number;
  executionHostAutoPlacement: boolean;
}>;

export type UpdateCompanyHostPreferencesInput = Readonly<{
  companyId: string;
  actorId: string;
  expectedRevision: number;
  defaultExecutionHostId?: string | null;
  executionHostAutoPlacement?: boolean;
}>;

function preferenceConflict(currentRevision: number): MaisterError {
  return new MaisterError(
    "CONFLICT",
    "Refresh company execution host preferences before saving",
    {
      details: {
        reason: "settings_revision_mismatch",
        currentRevision,
      },
    },
  );
}

function toDto(
  row: Readonly<{
    id: string;
    defaultExecutionHostId: string | null;
    executionHostPreferenceRevision: number;
    executionHostAutoPlacement: boolean;
  }>,
): CompanyHostPreferencesDto {
  return {
    companyId: row.id,
    defaultExecutionHostId: row.defaultExecutionHostId,
    executionHostPreferenceRevision: row.executionHostPreferenceRevision,
    executionHostAutoPlacement: row.executionHostAutoPlacement,
  };
}

export async function readCompanyHostPreferences(
  db: Db,
  args: Readonly<{ companyId: string; actorId: string }>,
): Promise<CompanyHostPreferencesDto> {
  return db.transaction(async (tx) => {
    await authorizeCompanyUserAction(
      tx as unknown as SqlTransaction,
      args.actorId,
      args.companyId,
      "hosts:manage",
    );
    const [row] = await tx
      .select({
        id: companies.id,
        defaultExecutionHostId: companies.defaultExecutionHostId,
        executionHostPreferenceRevision:
          companies.executionHostPreferenceRevision,
        executionHostAutoPlacement: companies.executionHostAutoPlacement,
      })
      .from(companies)
      .where(eq(companies.id, args.companyId))
      .limit(1);
    if (!row) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Company identity is unavailable",
        { details: { reason: "company_host_grant_required" } },
      );
    }
    return toDto(row);
  });
}

export async function updateCompanyHostPreferences(
  db: Db,
  input: UpdateCompanyHostPreferencesInput,
): Promise<CompanyHostPreferencesDto> {
  const result = await db.transaction(async (tx) => {
    const { takeSchedulerLock } = await import("@/lib/scheduler");
    await takeSchedulerLock(tx);
    await authorizeCompanyAdministrator(
      tx as unknown as SqlTransaction,
      input.actorId,
    );
    await authorizeCompanyUserAction(
      tx as unknown as SqlTransaction,
      input.actorId,
      input.companyId,
      "hosts:manage",
    );

    const [current] = await tx
      .select({
        id: companies.id,
        defaultExecutionHostId: companies.defaultExecutionHostId,
        executionHostPreferenceRevision:
          companies.executionHostPreferenceRevision,
        executionHostAutoPlacement: companies.executionHostAutoPlacement,
      })
      .from(companies)
      .where(eq(companies.id, input.companyId))
      .for("update");
    if (!current) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Company identity is unavailable",
        { details: { reason: "company_host_grant_required" } },
      );
    }

    if (current.executionHostPreferenceRevision !== input.expectedRevision) {
      log.warn(
        {
          companyId: input.companyId,
          actorId: input.actorId,
          expectedRevision: input.expectedRevision,
          currentRevision: current.executionHostPreferenceRevision,
          reason: "settings_revision_mismatch",
        },
        "company host preference CAS conflict",
      );
      throw preferenceConflict(current.executionHostPreferenceRevision);
    }

    let nextDefaultHostId =
      input.defaultExecutionHostId !== undefined
        ? input.defaultExecutionHostId
        : current.defaultExecutionHostId;
    let nextAutoPlacement =
      input.executionHostAutoPlacement !== undefined
        ? input.executionHostAutoPlacement
        : current.executionHostAutoPlacement;

    if (nextAutoPlacement && nextDefaultHostId !== null) {
      if (
        input.executionHostAutoPlacement === true &&
        input.defaultExecutionHostId !== undefined &&
        input.defaultExecutionHostId !== null
      ) {
        throw new MaisterError(
          "CONFIG",
          "Company execution host auto-placement cannot be enabled alongside an explicit default execution host",
          { details: { reason: "invalid_request" } },
        );
      }
      if (input.executionHostAutoPlacement === true) {
        nextDefaultHostId = null;
      } else {
        nextAutoPlacement = false;
      }
    }

    if (nextDefaultHostId !== null) {
      const [hostRow] = await tx
        .select({
          id: executionHosts.id,
          kind: executionHosts.kind,
          retiredAt: executionHosts.retiredAt,
        })
        .from(executionHosts)
        .where(
          and(
            eq(executionHosts.id, nextDefaultHostId),
            isNull(executionHosts.retiredAt),
          ),
        )
        .limit(1);
      if (!hostRow) {
        throw new MaisterError(
          "UNAUTHORIZED",
          "The selected execution host is not authorized for this company",
          { details: { reason: "company_host_grant_required" } },
        );
      }
      if (hostRow.kind === "outbound") {
        const granted = await isHostGrantedToCompany(
          tx as unknown as Db,
          input.companyId,
          hostRow.id,
        );
        if (!granted) {
          log.warn(
            {
              companyId: input.companyId,
              hostId: hostRow.id,
              actorId: input.actorId,
              reason: "company_host_grant_required",
            },
            "company host preference refused: host lacks company grant",
          );
          throw new MaisterError(
            "UNAUTHORIZED",
            "The selected execution host does not have an active grant for this company",
            { details: { reason: "company_host_grant_required" } },
          );
        }
      }
    }

    const nextRevision = current.executionHostPreferenceRevision + 1;
    const [updated] = await tx
      .update(companies)
      .set({
        defaultExecutionHostId: nextDefaultHostId,
        executionHostAutoPlacement: nextAutoPlacement,
        executionHostPreferenceRevision: nextRevision,
      })
      .where(
        and(
          eq(companies.id, input.companyId),
          eq(companies.executionHostPreferenceRevision, input.expectedRevision),
        ),
      )
      .returning({
        id: companies.id,
        defaultExecutionHostId: companies.defaultExecutionHostId,
        executionHostPreferenceRevision:
          companies.executionHostPreferenceRevision,
        executionHostAutoPlacement: companies.executionHostAutoPlacement,
      });

    if (!updated) {
      throw preferenceConflict(current.executionHostPreferenceRevision);
    }
    return toDto(updated);
  });

  log.info(
    {
      companyId: result.companyId,
      hostId: result.defaultExecutionHostId,
      revision: result.executionHostPreferenceRevision,
      autoPlacement: result.executionHostAutoPlacement,
      actorId: input.actorId,
      action: "preferences_updated",
    },
    "company execution host preferences updated",
  );
  return result;
}
