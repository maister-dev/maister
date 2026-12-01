import "server-only";

import type { TokenActor } from "@/lib/tokens/verify";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";
import type { Db } from "@/lib/execution-host/db";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { artifactInstances, runs } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  assertRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { contentDigest } from "@/lib/evaluations/digest";
import { lockProjectRepositoryReadGrant } from "@/lib/project-action-authority";
import { isReviewSchema } from "@/lib/flows/hitl-validate";
import {
  listRunEvidenceWorkspaces,
  readExternalWorktree,
} from "@/lib/runs/external-worktree";
import { isSpecialPlanReview } from "@/lib/services/personal-hitl-review";
import { projectStructuredAskDefaults } from "@/lib/services/structured-ask-options";
import { projectStructuredAskReferences } from "@/lib/services/structured-ask-references";
import {
  structuredAskDeclaration,
  structuredAskSchema,
} from "@/lib/structured-ask";
import { admitCompanyHitlRun, personalHitlReader } from "./personal-hitl-reader";
import { tokenHasScope } from "@/lib/tokens/scopes";

const pageSize = 256 * 1024;
const queryShape = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).optional(),
  cursor: z.string().min(1).max(2048).optional(),
  includeCompany: z.enum(["true", "false"]).optional(),
});
const cursorShape = z.tuple([
  z.string().length(64),
  z.number().int(),
  z.string().datetime(),
  z.string().min(1).max(192),
]);
const priority = { critical: 0, high: 1, medium: 2, low: 3 } as const;

type Order = readonly [number, string, string];
type Candidate = {
  runId: string;
  hitlRequestId: string;
  createdAt: string;
  criticality?: keyof typeof priority | null;
};

export function readExternalHitlQuery(request: Request, company: boolean) {
  const values = new URL(request.url).searchParams;
  const query = queryShape.safeParse(Object.fromEntries(values));

  if (
    !query.success ||
    (!company && query.success && query.data.includeCompany !== undefined) ||
    new Set(values.keys()).size !== [...values.keys()].length
  )
    throw new MaisterError("CONFIG", "Invalid HITL page parameters");

  return {
    ...query.data,
    includeCompany: query.data.includeCompany === "true",
  };
}

function compare(left: Order, right: Order): number {
  return (
    left[0] - right[0] ||
    (left[1] === right[1] ? 0 : left[1] < right[1] ? -1 : 1) ||
    (left[2] === right[2] ? 0 : left[2] < right[2] ? -1 : 1)
  );
}

export async function pageExternalHitl<Source extends Candidate, Item extends object>(input: {
  items: readonly Source[];
  query: ReturnType<typeof readExternalHitlQuery>;
  tokenId: string;
  scope: string;
  project: (item: Source) => Promise<Item>;
}): Promise<{ items: Item[]; count: number; nextCursor: string | null }> {
  const { items, query, tokenId, scope, project } = input;
  const witness = contentDigest({
    scope,
    tokenId,
    includeCompany: query.includeCompany,
  });
  let previous: Order | null = null;

  if (query.cursor) {
    let raw: unknown;

    try {
      raw = JSON.parse(Buffer.from(query.cursor, "base64url").toString("utf8"));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const cursor = cursorShape.safeParse(raw);

    if (!cursor.success || cursor.data[0] !== witness)
      throw new MaisterError(
        "CONFIG",
        "HITL cursor does not match the request",
      );
    previous = [cursor.data[1], cursor.data[2], cursor.data[3]];
  }

  const ordered = [
    ...new Map(items.map((item) => [item.hitlRequestId, item])).values(),
  ]
    .map((candidate) => ({
      candidate,
      key: [
        candidate.criticality ? priority[candidate.criticality] : 4,
        candidate.createdAt,
        candidate.hitlRequestId,
      ] as const,
    }))
    .filter(({ key }) => !previous || compare(key, previous) > 0)
    .sort((left, right) => compare(left.key, right.key));
  const page: Item[] = [];
  let last: Order | null = null;
  let used = 1024;

  for (const { candidate, key } of ordered) {
    if (page.length === (query.limit ?? 20)) break;
    let projected = await project(candidate);
    let size = Buffer.byteLength(JSON.stringify(projected), "utf8") + 1;

    if (size + used > pageSize) {
      if (last) break;
      const legacy = projected as Record<string, unknown>;
      if (legacy.structuredAsk !== undefined)
        throw new MaisterError("PRECONDITION", "Structured Ask exceeds the bounded page limit");
      projected = {
        ...projected,
        ...("schema" in projected ? { schema: null } : {}),
        ...("storedResponse" in projected ? { storedResponse: null } : {}),
        ...("options" in projected ? { options: [] } : {}),
        ...("prompt" in projected && typeof projected.prompt === "string" ? { prompt: projected.prompt.slice(0, 4_096) } : {}),
        ...("title" in projected && typeof projected.title === "string" ? { title: projected.title.slice(0, 4_096) } : {}),
        schemaTruncated: "legacy_schema_too_large",
        links: {
          ...(legacy.links && typeof legacy.links === "object" ? legacy.links : {}),
          detail: "/runs/" + encodeURIComponent(candidate.runId) + "?inspector=open",
        },
      };
      size = Buffer.byteLength(JSON.stringify(projected), "utf8") + 1;
      if (size + used > pageSize)
        throw new MaisterError("PRECONDITION", "Legacy HITL summary exceeds the bounded page limit");
    }
    used += size;
    page.push(projected);
    last = key;
  }

  return {
    items: page,
    count: page.length,
    nextCursor:
      last && ordered.length > page.length
        ? Buffer.from(JSON.stringify([witness, ...last])).toString("base64url")
        : null,
  };
}

export async function externalHitlDetails(
  db: Db,
  actor: TokenActor,
  row: {
    runId: string;
    hitlRequestId: string;
    projectId: string | null;
    schema: unknown;
    attribution?: HumanAnswerAttribution | null;
    additionalNote?: string;
  },
) {
  if (!personalHitlReader(actor)) return {};
  const parsed = structuredAskSchema.safeParse(
    structuredAskDeclaration(row.schema),
  );
  const run = "/api/v1/ext/runs/" + encodeURIComponent(row.runId);
  const hitl = run + "/hitl/" + encodeURIComponent(row.hitlRequestId);
  const links: Record<string, string> = {};
  const principal = { kind: "token" as const, tokenId: actor.tokenId };

  if (!row.projectId && tokenHasScope(actor.scopes, "runs:artifacts:read") &&
      await admitCompanyHitlRun(row.runId)({ db, actor }))
    links.artifacts = run + "/artifacts";
  let selectors: { workspaceId: string; diff: string; changes: string }[] = [];
  let worktreeReferenceAuthority: Parameters<
    typeof projectStructuredAskReferences
  >[2]["allowWorktree"];

  if (
    parsed.success &&
    tokenHasScope(actor.scopes, "hitl:read") &&
    row.projectId
  )
    links.lookupOptions = hitl + "/lookup/{questionId}";
  if (
    row.projectId &&
    isReviewSchema(row.schema) &&
    !isSpecialPlanReview(row.schema) &&
    tokenHasScope(actor.scopes, "hitl:respond:human")
  )
    links.reviewPreview = hitl + "/review-feedback-preview";

  if (
    row.projectId &&
    (tokenHasScope(actor.scopes, "runs:changes:read") ||
      tokenHasScope(actor.scopes, "runs:artifacts:read"))
  ) {
    const projectId = row.projectId;
    const canRead = () =>
      db.transaction((tx) =>
        lockProjectRepositoryReadGrant(tx, projectId, actor.ownerUserId),
      );
    const mayRead = await canRead();

    if (mayRead && tokenHasScope(actor.scopes, "runs:changes:read")) {
      const [source] = await db
        .select()
        .from(runs)
        .where(and(eq(runs.id, row.runId), eq(runs.projectId, projectId)));

      if (source) {
        for (const workspace of await listRunEvidenceWorkspaces(db, source)) {
          if (workspace.removedAt || !workspace.baseCommit) continue;
          if (workspace.runId !== source.id) {
            try {
              await assertRunKnowledgeDisclosure(
                db,
                principal,
                workspace.runId,
              );
            } catch (error) {
              if (isRunKnowledgeUnavailable(error)) continue;
              throw error;
            }
          }
          const query = new URLSearchParams({ workspaceId: workspace.id });

          selectors.push({
            workspaceId: workspace.id,
            diff: run + "/diff?" + query,
            changes: run + "/changes?" + query,
          });
        }
        if (selectors.length === 1) {
          links.diff = selectors[0]!.diff;
          links.changes = selectors[0]!.changes;
          const workspaceId = selectors[0]!.workspaceId;
          const patches = new Map<string, string | null>();

          worktreeReferenceAuthority = async (ref) => {
            if (!patches.has(ref.path)) {
              try {
                const preview = await readExternalWorktree({
                  db,
                  run: source,
                  principal,
                  resource: "diff",
                  params: new URLSearchParams({ workspaceId, path: ref.path }),
                  signal: AbortSignal.timeout(5_000),
                });

                patches.set(
                  ref.path,
                  "preview" in preview && (await canRead())
                    ? preview.preview.text
                    : null,
                );
              } catch (error) {
                if (
                  !isMaisterError(error) ||
                  ![
                    "PRECONDITION",
                    "CONFLICT",
                    "EXECUTOR_UNAVAILABLE",
                    "UNAUTHORIZED",
                  ].includes(error.code)
                )
                  throw error;
                patches.set(ref.path, null);
              }
            }
            const patch = patches.get(ref.path);

            if (typeof patch !== "string") return false;
            if (ref.kind === "file") return true;

            return [
              ...patch.matchAll(/^@@ [^\n]+ \+(\d+)(?:,(\d+))? @@/gm),
            ].some((match) => {
              const start = Number(match[1]);
              const size = Number(match[2] ?? 1);

              return (
                size > 0 && ref.startLine >= start && ref.endLine < start + size
              );
            });
          };
        }
      }
    }
    if (mayRead && tokenHasScope(actor.scopes, "runs:artifacts:read")) {
      const [artifact] = await db
        .select({ id: artifactInstances.id })
        .from(artifactInstances)
        .where(
          and(
            eq(artifactInstances.runId, row.runId),
            eq(artifactInstances.visibility, "shared"),
          ),
        )
        .limit(1);

      if (artifact) links.artifacts = run + "/artifacts";
    }
  }

  const definition = parsed.success ? await projectStructuredAskReferences(db, parsed.data, {
    userId: actor.ownerUserId,
    principal,
    projectIds: row.projectId ? [row.projectId] : [],
    allowTasks: tokenHasScope(actor.scopes, "tasks:read"),
    allowBrain: tokenHasScope(actor.scopes, "knowledge:read"),
    allowWorktree: worktreeReferenceAuthority,
  }) : null;
  const disclosed = definition && parsed.success ? await projectStructuredAskDefaults(db, {
    version: 1, answeredVia: "personal_token", ownerUserId: actor.ownerUserId,
    tokenId: actor.tokenId, tokenLabel: actor.actorLabel,
  }, { id: row.runId, projectId: row.projectId }, parsed.data, definition) : null;
  return {
    ...(disclosed ? { structuredAsk: disclosed } : {}),
    ...(row.attribution ? { attribution: row.attribution } : {}),
    ...(row.additionalNote ? { additionalNote: row.additionalNote } : {}),
    ...(Object.keys(links).length ? { links } : {}),
    ...(selectors.length > 1 ? { workspaces: selectors } : {}),
  };
}
