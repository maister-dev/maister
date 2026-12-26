import type { ResolvedRoute } from "./types";

import { encodePathSegment } from "../path-segment";

export function resolveRunsArtifactsRoute(
  name: string,
  args: Record<string, unknown>,
): ResolvedRoute | null {
  switch (name) {
    case "run_launch": {
      const {
        taskId,
        expectedTaskRevision,
        expectedSettingsToken,
        runnerId,
        executorOverrideId,
        baseBranch,
        targetBranch,
      } = args as {
        taskId: string;
        expectedTaskRevision?: number;
        expectedSettingsToken?: string;
        runnerId?: string;
        executorOverrideId?: string;
        baseBranch?: string;
        targetBranch?: string;
      };
      const body: Record<string, unknown> = { taskId };

      if (expectedTaskRevision !== undefined)
        body.expectedTaskRevision = expectedTaskRevision;
      if (expectedSettingsToken !== undefined)
        body.expectedSettingsToken = expectedSettingsToken;
      if (runnerId !== undefined) body.runnerId = runnerId;
      if (executorOverrideId !== undefined)
        body.executorOverrideId = executorOverrideId;
      if (baseBranch !== undefined) body.baseBranch = baseBranch;
      if (targetBranch !== undefined) body.targetBranch = targetBranch;

      return { method: "POST", path: `/api/v1/ext/runs`, body };
    }
    case "run_get": {
      const { runId } = args as { runId: string };

      return {
        method: "GET",
        path: `/api/v1/ext/runs/${encodePathSegment(runId, "runId")}`,
      };
    }
    case "activity_pulse": {
      const { since, salience } = args as {
        since?: string;
        salience?: string;
      };
      const sp = new URLSearchParams();

      if (since !== undefined) sp.set("since", since);
      if (salience !== undefined) sp.set("salience", salience);

      const suffix = sp.size > 0 ? `?${sp.toString()}` : "";

      return { method: "GET", path: `/api/v1/ext/activity${suffix}` };
    }
    case "run_diff":
    case "run_changes":
    case "run_changed_file":
    case "run_artifacts":
    case "run_artifact_text": {
      const runId = encodePathSegment(args.runId, "runId");
      const resource =
        name === "run_diff"
          ? "diff"
          : name === "run_artifacts"
            ? "artifacts"
            : name === "run_artifact_text"
              ? "artifacts/" + encodePathSegment(args.artifactId, "artifactId")
              : "changes";
      const params = new URLSearchParams();

      for (const key of [
        "workspaceId",
        "sourceWitness",
        "path",
        "cursor",
        "limit",
      ]) {
        if (args[key] !== undefined) params.set(key, String(args[key]));
      }
      if (name === "run_changes" && args.includeIndexWitness !== undefined)
        params.set("includeIndexWitness", String(args.includeIndexWitness));
      const pathname = "/api/v1/ext/runs/" + runId + "/" + resource;

      return {
        method: "GET",
        path: params.size ? pathname + "?" + params : pathname,
      };
    }
    case "run_media_list":
    case "run_media_get": {
      const base =
        "/api/v1/ext/runs/" +
        encodePathSegment(args.runId, "runId") +
        "/attachments";
      const suffix =
        name === "run_media_get"
          ? "/" + encodePathSegment(args.attachmentId, "attachmentId")
          : typeof args.after === "string"
            ? "?" + new URLSearchParams({ after: args.after })
            : "";

      return { method: "GET", path: base + suffix };
    }
    case "run_activity": {
      const { runId, sinceId, limit, salience } = args as {
        runId: string;
        sinceId?: string;
        limit?: number;
        salience?: string;
      };
      const sp = new URLSearchParams();

      if (sinceId !== undefined) sp.set("sinceId", sinceId);
      if (limit !== undefined) sp.set("limit", String(limit));
      if (salience !== undefined) sp.set("salience", salience);

      const suffix = sp.size > 0 ? `?${sp.toString()}` : "";

      return {
        method: "GET",
        path: `/api/v1/ext/runs/${encodePathSegment(runId, "runId")}/activity${suffix}`,
      };
    }
    case "run_delegate": {
      const {
        target,
        mode,
        prompt,
        title,
        workspace,
        workspaceMode,
        persistent,
        addressableKey,
        runnerOverride,
        resultProfile,
        assignmentWork,
      } = args as {
        target: { agentId?: string; flowId?: string };
        mode: string;
        prompt: string;
        title?: string;
        workspace?: string;
        workspaceMode?: string;
        persistent?: boolean;
        addressableKey?: string;
        runnerOverride?: string;
        resultProfile?: string;
        assignmentWork?: Record<string, unknown>;
      };
      const body: Record<string, unknown> = { target, mode, prompt };

      if (title !== undefined) body.title = title;
      if (workspace !== undefined) body.workspace = workspace;
      if (workspaceMode !== undefined) body.workspaceMode = workspaceMode;
      if (persistent !== undefined) body.persistent = persistent;
      if (addressableKey !== undefined) body.addressableKey = addressableKey;
      if (runnerOverride !== undefined) body.runnerOverride = runnerOverride;
      if (resultProfile !== undefined) body.resultProfile = resultProfile;
      if (assignmentWork !== undefined) body.assignmentWork = assignmentWork;

      return { method: "POST", path: `/api/v1/ext/runs/delegate`, body };
    }
    case "run_plan": {
      const { tasks } = args as { tasks: unknown };

      return {
        method: "POST",
        path: `/api/v1/ext/runs/plan`,
        body: { tasks },
      };
    }
    case "product_artifact_publish": {
      const { runId, ...input } = args as { runId: string } & Record<
        string,
        unknown
      >;

      return {
        method: "POST",
        path: `/api/v1/ext/runs/${encodePathSegment(runId, "runId")}/product-artifacts`,
        body: { ...input, version: 1, turnId: "current" },
      };
    }
    case "run_attachment_publish": {
      const { runId, ...input } = args as { runId: string } & Record<
        string,
        unknown
      >;

      return {
        method: "POST",
        path: `/api/v1/ext/runs/${encodePathSegment(runId, "runId")}/attachments`,
        body: input,
      };
    }
    case "run_attachment_sources":
      return {
        method: "GET",
        path: `/api/v1/ext/runs/${encodePathSegment(args.runId, "runId")}/attachments/sources`,
      };
    case "run_attachment_status":
      return {
        method: "GET",
        path: `/api/v1/ext/runs/${encodePathSegment(args.runId, "runId")}/attachments/intents/${encodePathSegment(args.intentKey, "intentKey")}`,
      };
    case "run_collect": {
      const { childRunId, all } = args as {
        childRunId?: string;
        all?: boolean;
      };
      const body: Record<string, unknown> = {};

      if (childRunId !== undefined) body.childRunId = childRunId;
      if (all !== undefined) body.all = all;

      return { method: "POST", path: `/api/v1/ext/runs/collect`, body };
    }
    case "run_cancel": {
      const { childRunId } = args as { childRunId: string };

      return {
        method: "POST",
        path: `/api/v1/ext/runs/cancel`,
        body: { childRunId },
      };
    }
    case "run_stop": {
      const { runId } = args as { runId: string };

      return {
        method: "POST",
        path: `/api/v1/ext/runs/${encodePathSegment(runId, "runId")}/stop`,
        body: {},
      };
    }
    case "run_operator_message": {
      const { runId, message } = args as { runId: string; message: string };

      return {
        method: "POST",
        path: `/api/v1/ext/runs/${encodePathSegment(runId, "runId")}/operator-message`,
        body: { message },
      };
    }
    case "run_message": {
      const { addressableKey, childRunId, prompt, requestKey, mode } = args as {
        addressableKey?: string;
        childRunId?: string;
        prompt: string;
        requestKey?: string;
        mode?: "steer" | "queue";
      };
      const body: Record<string, unknown> = { prompt };

      if (addressableKey !== undefined) body.addressableKey = addressableKey;
      if (childRunId !== undefined) body.childRunId = childRunId;
      if (requestKey !== undefined) body.requestKey = requestKey;
      if (mode !== undefined) body.mode = mode;

      return { method: "POST", path: `/api/v1/ext/runs/message`, body };
    }
    case "run_promote": {
      const { childRunId } = args as { childRunId: string };

      return {
        method: "POST",
        path: `/api/v1/ext/runs/promote`,
        body: { childRunId },
      };
    }
    case "run_rework": {
      const { childRunId, prompt, assignmentWork } = args as {
        childRunId: string;
        prompt: string;
        assignmentWork?: Record<string, unknown>;
      };

      return {
        method: "POST",
        path: `/api/v1/ext/runs/rework`,
        body: {
          childRunId,
          prompt,
          ...(assignmentWork ? { assignmentWork } : {}),
        },
      };
    }
    case "specialist_assignment_work_decide": {
      const { assignmentId, workId, ...body } = args as {
        assignmentId: string;
        workId: string;
        decision: "accept" | "reject";
        expectedRevision: number;
        workRevision: number;
        inputRevision: number;
        resultRevision: number;
        reason: string;
        idempotencyKey: string;
      };

      return {
        method: "POST",
        path: `/api/v1/ext/specialist-assignments/${encodePathSegment(assignmentId, "assignmentId")}/work/${encodePathSegment(workId, "workId")}/decisions`,
        body,
      };
    }
    case "run_sync": {
      const { runId, strategy, agent, push, runnerId } = args as {
        runId: string;
        strategy?: string;
        agent?: boolean;
        push?: boolean;
        runnerId?: string;
      };
      const body: Record<string, unknown> = { runId };

      if (strategy !== undefined) body.strategy = strategy;
      if (agent !== undefined) body.agent = agent;
      if (push !== undefined) body.push = push;
      if (runnerId !== undefined) body.runnerId = runnerId;

      return { method: "POST", path: `/api/v1/ext/runs/sync`, body };
    }
    case "run_reopen": {
      const { runId } = args as { runId: string };

      return {
        method: "POST",
        path: `/api/v1/ext/runs/reopen`,
        body: { runId },
      };
    }
    case "run_recover": {
      const { runId } = args as { runId: string };

      return {
        method: "POST",
        path: `/api/v1/ext/runs/${encodePathSegment(runId, "runId")}/recover`,
      };
    }
    case "run_discard": {
      const { runId } = args as { runId: string };

      return {
        method: "POST",
        path: `/api/v1/ext/runs/${encodePathSegment(runId, "runId")}/discard`,
      };
    }
    case "readiness_get": {
      const { runId } = args as { runId: string };

      return {
        method: "GET",
        path: `/api/v1/ext/runs/${encodePathSegment(runId, "runId")}/readiness`,
      };
    }
    case "gate_report": {
      const {
        runId,
        gateId,
        status,
        externalRunUrl,
        commitSha,
        summary,
        payload,
      } = args as {
        runId: string;
        gateId: string;
        status: string;
        externalRunUrl?: string;
        commitSha?: string;
        summary?: string;
        payload?: unknown;
      };
      const body: Record<string, unknown> = { status };

      if (externalRunUrl !== undefined) body.externalRunUrl = externalRunUrl;
      if (commitSha !== undefined) body.commitSha = commitSha;
      if (summary !== undefined) body.summary = summary;
      if (payload !== undefined) body.payload = payload;

      return {
        method: "POST",
        path: `/api/v1/ext/runs/${encodePathSegment(runId, "runId")}/gates/${encodePathSegment(gateId, "gateId")}/report`,
        body,
      };
    }
    default:
      return null;
  }
}
