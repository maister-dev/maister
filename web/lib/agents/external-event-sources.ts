import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";
import type { TokenActor } from "@/lib/tokens/verify";
import type { Owner } from "@/lib/company/types";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { loadAgentContext } from "./launch-runtime";
import { prepareCompanySpecialistRole } from "./company-agent-context";

import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { companyWebhookAssignmentSchema } from "@/lib/specialist-assignments/company-webhook-types";
import { projectWebhookAssignmentSchema } from "@/lib/specialist-assignments/project-webhook-types";
import { requirePersonalAssignmentUser } from "@/lib/specialist-assignments/external";
import { resolveProjectIntakeTarget } from "@/lib/specialist-assignments/project-request-intake";
import {
  loadCompanyAssignmentCoordinator,
  loadCompanyAssignmentSpecialist,
} from "@/lib/specialist-assignments/company-intake";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { postgresTextSchema } from "@/lib/text-schema";

const target = { agentId: postgresTextSchema.min(1).max(256) };
const project = { ...target, projectId: postgresTextSchema.min(1).max(256) };

export const eventSourceQuery = z.discriminatedUnion("variant", [
  z.strictObject({ ...project, variant: z.literal("legacy_project_webhook") }),
  z.strictObject({ ...project, variant: z.literal("project_assignment") }),
  z.strictObject({ ...target, variant: z.literal("company_assignment") }),
]);

type EventSource = Readonly<{
  owner: Owner;
  sourceId: string;
  inputSchema: object;
}>;

function assignmentSource(owner: Owner, sourceId: string): EventSource {
  const schema =
    owner.kind === "company"
      ? companyWebhookAssignmentSchema
      : projectWebhookAssignmentSchema;
  const inputSchema = z.toJSONSchema(schema, {
    target: "draft-7",
    io: "input",
  });

  if (Buffer.byteLength(JSON.stringify(inputSchema)) > 16384)
    throw new MaisterError(
      "CRASH",
      "Assignment webhook schema exceeds the public bound",
    );

  return { owner, sourceId, inputSchema };
}

async function companySources(
  tx: SqlTransaction,
  userId: string,
  agentId: string,
): Promise<EventSource[]> {
  const rows =
    await tx.execute(sql`SELECT b.id,b.company_id,b.revision FROM company_specialist_bindings b
    WHERE b.agent_id=${agentId} AND b.enabled AND b.detached_at IS NULL AND
    (SELECT count(DISTINCT action) FROM company_grants g WHERE g.company_id=b.company_id
      AND g.principal_type='user' AND g.principal_id=${userId} AND g.revoked_at IS NULL
      AND g.action IN ('assignments:read','assignments:submit','assignments:update'))=3
    ORDER BY b.id LIMIT 100 FOR SHARE`);
  const sources: EventSource[] = [];

  for (const row of rows.rows) {
    const {
      id: bindingId,
      company_id: companyId,
      revision: bindingRevision,
    } = z
      .object({
        id: z.string(),
        company_id: z.string(),
        revision: z.number(),
      })
      .parse(row);
    const owner = { kind: "company" as const, companyId };

    for (const action of [
      "assignments:read",
      "assignments:submit",
      "assignments:update",
    ] as const)
      await authorizeCompanyUserAction(tx, userId, companyId, action);
    const { effective } = await prepareCompanySpecialistRole(tx, {
      companyId,
      bindingId,
      bindingRevision,
    });

    if (!effective.parsed.triggers.includes("webhook")) continue;
    if (effective.parsed.flow) {
      const specialist = await loadCompanyAssignmentSpecialist(tx, {
        owner,
        specialistBindingId: bindingId,
      });

      await loadCompanyAssignmentCoordinator(tx, companyId, specialist);
    }
    sources.push(assignmentSource(owner, bindingId));
  }

  return sources;
}

export async function discoverEventSources(
  tx: SqlTransaction,
  actor: TokenActor,
  query: z.infer<typeof eventSourceQuery>,
): Promise<EventSource[]> {
  const { agentId } = query;
  const trigger = { source: "webhook" as const };

  if (query.variant === "legacy_project_webhook") {
    const { projectId } = query;

    if (actor.projectId !== projectId) return [];
    const { link, effective } = await loadAgentContext(tx, {
      projectId,
      agentId,
      trigger,
    });
    const inputSchema =
      effective.parsed.workspaceRef === "trigger"
        ? {
            type: "object",
            properties: {
              branch: { type: "string", minLength: 1 },
              ref: { type: "string", minLength: 1 },
            },
            anyOf: [{ required: ["branch"] }, { required: ["ref"] }],
          }
        : { type: "object" };

    return [
      {
        sourceId: z.string().parse(link.id),
        owner: { kind: "project", projectId },
        inputSchema,
      },
    ];
  }
  const userId = requirePersonalAssignmentUser(actor);

  if (query.variant === "company_assignment")
    return companySources(tx, userId, agentId);
  const owner = { kind: "project" as const, projectId: query.projectId };
  const link = (
    await tx.execute(sql`SELECT id FROM agent_project_links
    WHERE project_id=${query.projectId} AND agent_id=${agentId} FOR SHARE`)
  ).rows[0];

  if (typeof link?.id !== "string") return [];
  await resolveProjectIntakeTarget(
    tx,
    userId,
    { owner, specialistBindingId: link.id },
    { trigger, addressedAgentId: agentId },
  );

  return [assignmentSource(owner, link.id)];
}

export function concealedSource(error: unknown): boolean {
  return (
    isMaisterError(error) &&
    [
      "PRECONDITION",
      "CONFIG",
      "UNAUTHORIZED",
      "NOT_FOUND",
      "CONFLICT",
    ].includes(error.code)
  );
}
