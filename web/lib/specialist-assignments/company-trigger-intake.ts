import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { SqlTransaction } from "@/lib/db/sql-types";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { CompanyTriggerReservation } from "@/lib/agents/company-trigger-reservation";
import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type { ScheduledAgentRequestSnapshot } from "@/lib/agents/scheduled-request";
import type { CompanyAssignmentRequest } from "./company-intake";
import type { SpecialistIntakeReceipt } from "./intake-types";
import type { AssignmentOrigin } from "./types";

import pino from "pino";

import { prepareCompanySpecialistAssignment } from "./company-intake";
import { reserveCompanyAssignmentRunInTransaction } from "./company-reservation";
import {
  inspectSpecialistIntakeReplayInTransaction,
  intakeSpecialistAssignmentInTransaction,
} from "./intake";
import { getSpecialistAssignmentInTransaction } from "./store";

import {
  resolveCompanyBindingPlacementDemand,
  resolveCompanyExecutionHost,
} from "@/lib/agents/company-remote-workspace";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import {
  resolveInstallationAppointment,
  type InstallationAppointment,
} from "@/lib/agents/installation-appointment";
import { redactQueryError, queryErrorDiagnostics } from "@/lib/db/pg-error";
import { MaisterError } from "@/lib/errors";

export type CompanyTriggerInvocation = Readonly<{
  userId: string;
  companyId: string;
  outcome: string | null;
  request: CompanyAssignmentRequest;
  origin: AssignmentOrigin;
  scheduledRequest: ScheduledAgentRequestSnapshot | null;
  sourceRestrictions: readonly KnowledgeAccessRestriction[];
  triggerSource: "cron" | "domain_event";
}>;
type LoadCompanyTriggerInvocation = (
  tx: SqlTransaction,
  reservation: CompanyTriggerReservation,
  appointment: InstallationAppointment | null,
) => Promise<CompanyTriggerInvocation>;
const log = pino({
  name: "company-trigger-intake",
  level: process.env.LOG_LEVEL ?? "info",
});

/** Source adapters validate identity and disclosure; one shared transaction owns canonical intake and native Run reservation. */
export async function reserveCompanyTriggerAssignment(
  db: Db,
  invocation: CompanyTriggerReservation,
  loadInvocation: LoadCompanyTriggerInvocation,
  hosts: ExecutionHosts,
): Promise<SpecialistIntakeReceipt> {
  try {
    const retained = await db.transaction(async (tx) => {
      const appointment = await resolveInstallationAppointment(tx, invocation);
      const source = await loadInvocation(tx, invocation, appointment);

      if (!appointment)
        for (const action of [
          "assignments:read",
          "assignments:submit",
        ] as const)
          await authorizeCompanyUserAction(
            tx,
            source.userId,
            source.companyId,
            action,
          );
      const replay = await inspectSpecialistIntakeReplayInTransaction(
        tx,
        appointment ?? source.userId,
        source.origin,
        source.request,
      );

      return { source, replay, hasAppointment: appointment !== null };
    });

    if (retained.replay) return retained.replay;
    if (retained.source.outcome !== null)
      throw new MaisterError(
        "CONFLICT",
        "A settled company invocation cannot be dispatched again",
        {
          details: { reason: "company_trigger_already_settled" },
        },
      );
    const demand = await resolveCompanyBindingPlacementDemand(db, {
      companyId: retained.source.companyId,
      bindingId: retained.source.request.specialistBindingId,
    });
    const { host, preflight } = await resolveCompanyExecutionHost(db, {
      companyId: retained.source.companyId,
      runnerIds: demand.runnerIds,
      standaloneRunnerId: demand.standaloneRunnerId,
      platformMcp: demand.platformMcp,
      hasInstallationGrant:
        retained.hasAppointment || demand.hasInstallationGrant,
      allowOptionalCapture: true,
      requireSessionResume: demand.requireSessionResume,
      transport: hosts.transport,
    });

    return await db.transaction(async (tx) => {
      const appointment = await resolveInstallationAppointment(tx, invocation);
      const source = await loadInvocation(tx, invocation, appointment);
      const principal = appointment ?? source.userId;
      const receipt = await intakeSpecialistAssignmentInTransaction(
        tx,
        principal,
        source.origin,
        source.request,
        async (sourceTx) => {
          const prepared = await prepareCompanySpecialistAssignment(
            sourceTx,
            principal,
            source.request,
            {
              origin: source.origin,
              scheduledRequest: source.scheduledRequest,
              destination: { kind: "inbox", userId: source.userId },
            },
          );

          return { ...prepared, sourceRestrictions: source.sourceRestrictions };
        },
      );

      if (receipt.duplicate) return receipt;
      await reserveCompanyAssignmentRunInTransaction(
        tx,
        principal,
        receipt,
        source.triggerSource,
        hosts,
        host,
        invocation,
        preflight,
      );

      return {
        ...receipt,
        assignment: await getSpecialistAssignmentInTransaction(
          tx,
          principal,
          receipt.assignment.id,
        ),
      };
    });
  } catch (error) {
    log.warn(
      {
        attemptId: invocation.attemptId,
        runId: invocation.runId,
        code: error instanceof MaisterError ? error.code : null,
        ...queryErrorDiagnostics(error),
      },
      "company source reservation refused",
    );
    throw redactQueryError(error);
  }
}
