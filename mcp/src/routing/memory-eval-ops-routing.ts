import type { ResolvedRoute } from "./types";

import { encodePathSegment } from "../path-segment";
import { compiledInputValidator } from "../specs";

const vaultIndexRoutes = {
  memory_search: "search",
  memory_backlinks: "backlinks",
  memory_tags: "tags",
} as const;

export function resolveMemoryEvalOpsRoute(
  name: string,
  args: Record<string, unknown>,
): ResolvedRoute | null {
  switch (name) {
    case "operation_get":
      return typeof args.operationId === "string"
        ? {
            method: "GET",
            path: `/api/v1/ext/operations/${encodePathSegment(args.operationId, "operationId")}`,
          }
        : { method: "POST", path: "/api/v1/ext/operations/lookup", body: args };
    case "observatory_summary": {
      const selection = compiledInputValidator("observatory_summary").parse(
        args,
      );
      const params = new URLSearchParams();

      for (const [key, value] of Object.entries(
        selection as Record<string, unknown>,
      ))
        if (value !== undefined) params.set(key, String(value));

      return {
        method: "GET",
        path: `/api/v1/ext/observatory/summary?${params.toString()}`,
      };
    }
    case "stand_operation_get":
    case "stand_operation_logs":
    case "stand_operation_observe":
    case "stand_operation_dispatch":
    case "stand_operation_verify": {
      const id = encodePathSegment(args.operationId, "operationId");
      const path = `/api/v1/ext/stand-operations/${id}`;

      if (name === "stand_operation_get") return { method: "GET", path };
      const action =
        name === "stand_operation_verify"
          ? "verification"
          : name.slice("stand_operation_".length);

      return { method: "POST", path: `${path}/${action}` };
    }
    case "stand_operation_create": {
      const { assignmentId, ...body } = args as {
        assignmentId: string;
      } & Record<string, unknown>;

      return {
        method: "POST",
        path: `/api/v1/ext/specialist-assignments/${encodePathSegment(assignmentId, "assignmentId")}/operations`,
        body,
      };
    }
    case "task_target_list": {
      const { slug } = args as { slug: string };

      return {
        method: "GET",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/task-targets`,
      };
    }
    case "flow_list": {
      const { slug } = args as { slug: string };

      return {
        method: "GET",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/flows`,
      };
    }
    case "runner_list": {
      const { slug } = args as { slug: string };

      return {
        method: "GET",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/runners`,
      };
    }
    case "evaluation_context_get":
      return { method: "GET", path: `/api/v1/ext/evaluations/context` };
    case "evaluation_evidence_list": {
      const { cursor, limit } = args as { cursor?: string; limit?: number };
      const sp = new URLSearchParams();

      if (cursor !== undefined) sp.set("cursor", cursor);
      if (limit !== undefined) sp.set("limit", String(limit));

      const suffix = sp.size > 0 ? `?${sp.toString()}` : "";

      return {
        method: "GET",
        path: `/api/v1/ext/evaluations/evidence${suffix}`,
      };
    }
    case "evaluation_evidence_read": {
      const { itemId, offset, length } = args as {
        itemId: string;
        offset?: number;
        length?: number;
      };
      const sp = new URLSearchParams();

      if (offset !== undefined) sp.set("offset", String(offset));
      if (length !== undefined) sp.set("length", String(length));

      const suffix = sp.size > 0 ? `?${sp.toString()}` : "";

      return {
        method: "GET",
        path: `/api/v1/ext/evaluations/evidence/${encodePathSegment(itemId, "itemId")}${suffix}`,
      };
    }
    case "evaluation_objective_results":
      return {
        method: "GET",
        path: `/api/v1/ext/evaluations/objective-results`,
      };
    case "evaluation_result_submit": {
      const { criteria, winner } = args as {
        criteria: unknown;
        winner?: unknown;
      };

      return {
        method: "POST",
        path: `/api/v1/ext/evaluations/result`,
        body: winner === undefined ? { criteria } : { criteria, winner },
      };
    }
    case "memory_recall": {
      const { slug, q, limit, kinds, minConfidence } = args as {
        slug: string;
        q: string;
        limit?: number;
        kinds?: string[];
        minConfidence?: number;
      };
      const sp = new URLSearchParams();

      sp.set("q", q);
      if (limit !== undefined) sp.set("limit", String(limit));
      if (minConfidence !== undefined)
        sp.set("minConfidence", String(minConfidence));
      for (const k of kinds ?? []) sp.append("kinds", k);

      return {
        method: "GET",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/memory?${sp.toString()}`,
      };
    }
    case "memory_clusters": {
      const { slug, kinds, minRecurrence, limit } = args as {
        slug: string;
        kinds?: string[];
        minRecurrence?: number;
        limit?: number;
      };
      const sp = new URLSearchParams();

      for (const k of kinds ?? []) sp.append("kinds", k);
      if (minRecurrence !== undefined)
        sp.set("minRecurrence", String(minRecurrence));
      if (limit !== undefined) sp.set("limit", String(limit));

      const suffix = sp.size > 0 ? `?${sp.toString()}` : "";

      return {
        method: "GET",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/memory/clusters${suffix}`,
      };
    }
    case "memory_propose": {
      const {
        slug,
        kind,
        evidenceItemIds,
        draft,
        blastRadius,
        clusterHash,
        rationale,
      } = args as {
        slug: string;
        kind: string;
        evidenceItemIds?: string[];
        draft: Record<string, unknown>;
        blastRadius?: string;
        clusterHash?: string | null;
        rationale?: string;
      };
      const body: Record<string, unknown> = { kind, draft };

      if (evidenceItemIds !== undefined) body.evidenceItemIds = evidenceItemIds;
      if (blastRadius !== undefined) body.blastRadius = blastRadius;
      if (clusterHash !== undefined) body.clusterHash = clusterHash;
      if (rationale !== undefined) body.rationale = rationale;

      return {
        method: "POST",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/memory/proposals`,
        body,
      };
    }
    case "memory_retain": {
      const { slug, content, kind, title, tags } = args as {
        slug: string;
        content: string;
        kind: string;
        title?: string;
        tags?: string[];
      };
      const body: Record<string, unknown> = { content, kind };

      if (title !== undefined) body.title = title;
      if (tags !== undefined) body.tags = tags;

      return {
        method: "POST",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/memory`,
        body,
      };
    }
    case "memory":
      return {
        method: "POST",
        path: "/api/v1/ext/agent/memory/commands",
        body: args,
      };
    case "memory_promote":
      return {
        method: "POST",
        path: "/api/v1/ext/agent/memory/promote",
        body: args,
      };
    case "memory_search":
    case "memory_backlinks":
    case "memory_tags": {
      const query = new URLSearchParams();

      for (const [key, value] of Object.entries(args)) {
        if (typeof value === "string" || typeof value === "number")
          query.set(key, String(value));
      }

      return {
        method: "GET",
        path: `/api/v1/ext/agent/memory/${vaultIndexRoutes[name]}${query.size ? `?${query}` : ""}`,
      };
    }
    case "agent_memory_write": {
      // No `slug`: the project and agent are derived server-side from the
      // run-bound token (ADR-152 D15).
      const { content, ifHash } = args as {
        content: string;
        ifHash?: string | null;
      };

      return {
        method: "POST",
        path: "/api/v1/ext/agent/memory",
        body: { content, ifHash: ifHash ?? null },
      };
    }
    case "librarian_memory_remember": {
      const { kind, content, scope, projectSlug, validUntil } = args as {
        kind: string;
        content: string;
        scope: string;
        projectSlug?: string;
        validUntil?: string;
      };

      return {
        method: "POST",
        path: "/api/v1/ext/librarian/memory",
        body: {
          kind,
          content,
          scope,
          ...(projectSlug ? { projectSlug } : {}),
          ...(validUntil ? { validUntil } : {}),
        },
      };
    }
    case "librarian_history_search": {
      const { q } = args as { q: string };

      return {
        method: "GET",
        path: `/api/v1/ext/librarian/history/search?q=${encodeURIComponent(q)}`,
      };
    }
    case "librarian_card_propose": {
      if (args.action === "task_files")
        return {
          method: "POST",
          path: "/api/v1/ext/librarian/cards",
          body: args,
        };
      const {
        action,
        taskId,
        expectedRevision,
        statement,
        runId,
        hitlRequestId,
        response,
        mode,
        reviewedTargetCommit,
        memory,
      } = args as {
        action:
          | "statement_accept"
          | "hitl_respond"
          | "run_promote"
          | "run_discard"
          | "memory_suggest";
        taskId?: string;
        expectedRevision?: number;
        statement?: Record<string, unknown>;
        runId?: string;
        hitlRequestId?: string;
        response?: Record<string, unknown>;
        mode?: string;
        reviewedTargetCommit?: string;
        memory?: Record<string, unknown>;
      };
      const body =
        action === "statement_accept"
          ? { action, taskId, expectedRevision, statement }
          : action === "hitl_respond"
            ? { action, runId, hitlRequestId, response }
            : action === "run_promote"
              ? { action, runId, mode, reviewedTargetCommit }
              : action === "memory_suggest"
                ? { action, memory }
                : { action, runId };

      return { method: "POST", path: "/api/v1/ext/librarian/cards", body };
    }
    default:
      return null;
  }
}
