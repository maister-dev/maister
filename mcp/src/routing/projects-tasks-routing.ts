import type { ResolvedRoute } from "./types";

import { encodePathSegment } from "../path-segment";

export function resolveProjectsTasksRoute(
  name: string,
  args: Record<string, unknown>,
): ResolvedRoute | null {
  switch (name) {
    case "project_list":
      return { method: "GET", path: `/api/v1/ext/projects` };
    case "project_get": {
      const { slug } = args as { slug: string };

      return {
        method: "GET",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/directory`,
      };
    }
    case "task_search": {
      const { q, cursor } = args as { q: string; cursor?: string };
      const sp = new URLSearchParams({ q });

      if (cursor !== undefined) sp.set("cursor", cursor);

      return {
        method: "GET",
        path: `/api/v1/ext/tasks/search?${sp.toString()}`,
      };
    }
    case "work_list":
      return { method: "GET", path: `/api/v1/ext/work` };
    case "decisions_list": {
      const { operationalGrouping = "agent" } = args as {
        operationalGrouping?: string;
      };
      const search = new URLSearchParams({ operationalGrouping });

      return {
        method: "GET",
        path: `/api/v1/ext/decisions?${search.toString()}`,
      };
    }
    case "activity_feed": {
      const sp = new URLSearchParams();

      for (const k of [
        "projectId",
        "kind",
        "limit",
        "pagination",
        "cursor",
        "resumeCursor",
        "waitMs",
      ])
        if (args[k] !== undefined) sp.set(k, String(args[k]));
      const suffix = sp.size > 0 ? `?${sp.toString()}` : "";

      return { method: "GET", path: `/api/v1/ext/activity/feed${suffix}` };
    }
    case "task_creation_preview":
    case "task_create": {
      const { slug, title, prompt, statement, flowId, executionTarget, source } =
        args as {
          slug: string;
          title: string;
          prompt?: string;
          statement?: Record<string, unknown>;
          flowId?: string;
          executionTarget?: Record<string, unknown>;
          source?: Record<string, unknown>;
        };
      const body: Record<string, unknown> = { title };

      if (prompt !== undefined) body.prompt = prompt;
      if (statement !== undefined) body.statement = statement;
      if (flowId !== undefined) body.flowId = flowId;
      if (executionTarget !== undefined) body.executionTarget = executionTarget;
      if (source !== undefined) body.source = source;
      if (args.selection !== undefined) body.selection = args.selection;

      return {
        method: "POST",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks${name === "task_creation_preview" ? "/creation-preview" : ""}`,
        body,
      };
    }
    case "task_statement_accept": {
      const { slug, taskId, statement, expectedRevision } = args as {
        slug: string;
        taskId: string;
        statement: Record<string, unknown>;
        expectedRevision: number;
      };

      return {
        method: "POST",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/statement`,
        body: { statement, expectedRevision },
      };
    }
    case "task_send_to_triage": {
      const { slug, taskId, launchIntent } = args as {
        slug: string;
        taskId: string;
        launchIntent: "triage_only" | "triage_then_launch";
      };

      return {
        method: "POST",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/send-to-triage`,
        body: { launchIntent },
      };
    }
    case "task_publish_excerpt": {
      const { slug, taskId, excerpt } = args as {
        slug: string;
        taskId: string;
        excerpt: string;
      };

      return {
        method: "POST",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/publish-excerpt`,
        body: { excerpt },
      };
    }
    case "clarification_request": {
      const {
        slug,
        taskId,
        recipientUserId,
        question,
        reason,
        answerFormat,
        blocking,
      } = args as {
        slug: string;
        taskId: string;
        recipientUserId: string;
        question: string;
        reason: string;
        answerFormat: "text" | "choice" | "yes_no";
        blocking: boolean;
      };

      return {
        method: "POST",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/clarifications`,
        body: { recipientUserId, question, reason, answerFormat, blocking },
      };
    }
    case "clarification_cancel": {
      const { slug, taskId, clarificationId } = args as {
        slug: string;
        taskId: string;
        clarificationId: string;
      };

      return {
        method: "DELETE",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/clarifications/${encodePathSegment(clarificationId, "clarificationId")}`,
      };
    }
    case "clarification_answer": {
      const { slug, taskId, clarificationId, answer, additionalNote } = args;

      return {
        method: "POST",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/clarifications/${encodePathSegment(clarificationId, "clarificationId")}/answer`,
        body: {
          answer,
          ...(additionalNote !== undefined && { additionalNote }),
        },
      };
    }
    case "clarification_list": {
      const { slug, taskId } = args as { slug: string; taskId: string };

      return {
        method: "GET",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/clarifications`,
      };
    }
    case "project_members_list": {
      const { slug } = args as { slug: string };

      return {
        method: "GET",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/members`,
      };
    }
    case "task_list": {
      const { slug } = args as { slug: string };
      const params = new URLSearchParams();

      for (const k of ["pagination", "cursor", "limit", "status"])
        if (args[k] !== undefined) params.set(k, String(args[k]));

      return {
        method: "GET",
        path:
          `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks` +
          (params.size ? "?" + params : ""),
      };
    }
    case "task_find_by_source": {
      const { slug, kind, instance, externalId } = args as {
        slug: string;
        kind: string;
        instance: string;
        externalId: string;
      };
      const sp = new URLSearchParams({ kind, instance, externalId });

      return {
        method: "GET",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/by-source?${sp.toString()}`,
      };
    }
    case "task_source_bind": {
      const { slug, taskId, ...rest } = args as {
        slug: string;
        taskId: string;
      } & Record<string, unknown>;
      const body: Record<string, unknown> = {};

      for (const key of [
        "kind",
        "instance",
        "scope",
        "externalId",
        "externalKey",
        "url",
        "expectedRevision",
      ]) {
        if (rest[key] !== undefined) body[key] = rest[key];
      }

      return {
        method: "PUT",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/source`,
        body,
      };
    }
    case "task_get": {
      const { slug, taskId } = args as { slug: string; taskId: string };

      return {
        method: "GET",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}`,
      };
    }
    case "task_update": {
      const {
        slug,
        taskId,
        title,
        prompt,
        executionTarget,
        expectedRevision,
        expectedTargetRevision,
      } = args as {
        slug: string;
        taskId: string;
        title?: string;
        prompt?: string;
        executionTarget?: Record<string, unknown>;
        expectedRevision?: number;
        expectedTargetRevision?: number;
      };
      const body: Record<string, unknown> = {};

      if (title !== undefined) body.title = title;
      if (prompt !== undefined) body.prompt = prompt;
      if (executionTarget !== undefined) body.executionTarget = executionTarget;
      if (expectedRevision !== undefined)
        body.expectedRevision = expectedRevision;
      if (expectedTargetRevision !== undefined)
        body.expectedTargetRevision = expectedTargetRevision;
      if (args.selection !== undefined) body.selection = args.selection;

      return {
        method: "PATCH",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}`,
        body,
      };
    }
    case "task_complete": {
      const { slug, taskId, expectedRevision } = args as {
        slug: string;
        taskId: string;
        expectedRevision?: number;
      };
      const body: Record<string, unknown> = {};

      if (expectedRevision !== undefined)
        body.expectedRevision = expectedRevision;

      return {
        method: "POST",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/complete`,
        body,
      };
    }
    case "comment_list": {
      const { slug, taskId, limit, offset } = args as {
        slug: string;
        taskId: string;
        limit?: number;
        offset?: number;
      };
      const query = new URLSearchParams();

      if (limit !== undefined) query.set("limit", String(limit));
      if (offset !== undefined) query.set("offset", String(offset));

      const suffix = query.size > 0 ? `?${query.toString()}` : "";

      return {
        method: "GET",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/comments${suffix}`,
      };
    }
    case "comment_create": {
      const { slug, taskId, body } = args as {
        slug: string;
        taskId: string;
        body: string;
      };

      return {
        method: "POST",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/comments`,
        body: { body },
      };
    }
    case "triage_set": {
      const {
        slug,
        taskId,
        flowId,
        runnerId,
        baseBranch,
        targetBranch,
        promotionMode,
        flag,
        enqueue,
        priority,
        confidence,
        qualification,
        routing,
        requestKey,
        expectedInputRevision,
        expectedQualificationRevision,
        expectedTargetRevision,
      } = args as {
        slug: string;
        taskId: string;
        flowId?: string;
        runnerId?: string;
        baseBranch?: string;
        targetBranch?: string;
        promotionMode?: string;
        flag?: boolean;
        enqueue?: boolean;
        // null is a legitimate wire value: explicit clear (≠ undefined/omit).
        priority?: string | null;
        confidence?: number | null;
        qualification?: unknown;
        routing?: unknown;
        requestKey?: string;
        expectedInputRevision?: number;
        expectedQualificationRevision?: number | null;
        expectedTargetRevision?: number;
      };
      const body: Record<string, unknown> = {};

      if (flowId !== undefined) body.flowId = flowId;
      if (runnerId !== undefined) body.runnerId = runnerId;
      if (baseBranch !== undefined) body.baseBranch = baseBranch;
      if (targetBranch !== undefined) body.targetBranch = targetBranch;
      if (promotionMode !== undefined) body.promotionMode = promotionMode;
      if (flag !== undefined) body.flag = flag;
      if (enqueue !== undefined) body.enqueue = enqueue;
      if (priority !== undefined) body.priority = priority;
      if (confidence !== undefined) body.confidence = confidence;
      if (qualification !== undefined) body.qualification = qualification;
      if (routing !== undefined) body.routing = routing;
      if (requestKey !== undefined) body.requestKey = requestKey;
      if (expectedInputRevision !== undefined)
        body.expectedInputRevision = expectedInputRevision;
      if (expectedQualificationRevision !== undefined)
        body.expectedQualificationRevision = expectedQualificationRevision;
      if (expectedTargetRevision !== undefined)
        body.expectedTargetRevision = expectedTargetRevision;

      return {
        method: "POST",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/triage`,
        body,
      };
    }
    case "relation_list": {
      const { slug, taskId } = args as { slug: string; taskId: string };

      return {
        method: "GET",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/relations`,
      };
    }
    case "relation_add":
    case "relation_remove": {
      const { slug, taskId, kind, toNumber, toTaskKey } = args as {
        slug: string;
        taskId: string;
        kind: string;
        toNumber?: number;
        toTaskKey?: string;
      };

      // Sparse body: the route refuses both-or-neither, so forward exactly what
      // the caller sent rather than materializing an undefined key.
      const body: Record<string, unknown> = { kind };

      // `!= null` not `!== undefined`: models routinely emit an explicit null
      // for an unused optional, and the route's XOR refine treats a present
      // null as "supplied" — forwarding it would 422 a valid call.
      if (toNumber != null) body.toNumber = toNumber;
      if (toTaskKey != null) body.toTaskKey = toTaskKey;

      return {
        method: name === "relation_add" ? "POST" : "DELETE",
        path: `/api/v1/ext/projects/${encodePathSegment(slug, "slug")}/tasks/${encodePathSegment(taskId, "taskId")}/relations`,
        body,
      };
    }
    default:
      return null;
  }
}
