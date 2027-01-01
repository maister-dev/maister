import type { ChildProcess } from "node:child_process";
import type { AcpConnection } from "../acp-connection";

import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Fastify from "fastify";
import pino from "pino";
import { describe, expect, it } from "vitest";

import { steerOnConnection } from "../acp-client";
import { openHostState } from "../host-state";
import { registerRoutes } from "../http-api";
import {
  isPrivateWorkspace,
  PRIVATE_CONVERSATION_PURPOSE,
  workspaceSafeLogFields,
} from "../private-log-fields";
import { SessionRegistry } from "../registry";

function fakeChild(): ChildProcess {
  return Object.assign(new EventEmitter(), {
    pid: 12345,
    exitCode: null,
    signalCode: null,
  }) as unknown as ChildProcess;
}

describe("session inventory privacy, workspace privacy helpers, and steer logger redaction", () => {
  it("excludes private conversation sessions from unscoped GET /sessions while preserving ?runId=<id>", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "maister-sessions-priv-"));
    const logger = pino({ level: "silent" });
    const hostState = openHostState({ stateDir: path.join(dir, "state") });
    const registry = new SessionRegistry(logger);
    const app = Fastify({ logger: false });

    registerRoutes({
      app,
      registry,
      logger,
      runtimeRoot: dir,
      hostState,
      workspaceRoots: [dir],
    });
    await app.ready();

    try {
      registry.register(
        {
          sessionId: "sess-public-1",
          runId: "run-public-1",
          projectSlug: "demo",
          stepId: "build",
          sessionName: "default",
          executionWorkspaceId: `ws_${"1".repeat(32)}`,
          assignmentId: "00000000-0000-4000-8000-000000000001",
          assignmentEpoch: 1,
          createdByCommandId: "00000000-0000-4000-8000-000000000011",
          adapter: "claude",
          status: "live",
          pid: 1001,
          startedAt: new Date().toISOString(),
          logPath: path.join(dir, "public.log"),
          worktreePath: dir,
          monotonicId: 0,
        },
        fakeChild(),
        new EventEmitter(),
      );
      registry.register(
        {
          sessionId: "sess-private-1",
          runId: "run-private-1",
          projectSlug: "demo",
          stepId: "agent",
          sessionName: "default",
          executionWorkspaceId: `ws_${"2".repeat(32)}`,
          assignmentId: "00000000-0000-4000-8000-000000000002",
          assignmentEpoch: 1,
          createdByCommandId: "00000000-0000-4000-8000-000000000022",
          purpose: PRIVATE_CONVERSATION_PURPOSE,
          adapter: "claude",
          status: "live",
          pid: 1002,
          startedAt: new Date().toISOString(),
          logPath: path.join(dir, "private.log"),
          worktreePath: dir,
          monotonicId: 0,
        },
        fakeChild(),
        new EventEmitter(),
      );

      expect(registry.get("sess-public-1")?.record.sessionId).toBe(
        "sess-public-1",
      );
      expect(registry.get("sess-private-1")?.record.sessionId).toBe(
        "sess-private-1",
      );

      // Unscoped GET /sessions must omit private conversation sessions.
      const unscoped = await app.inject({ method: "GET", url: "/sessions" });

      expect(unscoped.statusCode).toBe(200);
      expect(unscoped.json()).toEqual([
        expect.objectContaining({
          sessionId: "sess-public-1",
          runId: "run-public-1",
        }),
      ]);

      // Scoped GET /sessions?runId=<privateRunId> returns the targeted private session.
      const scopedPrivate = await app.inject({
        method: "GET",
        url: "/sessions?runId=run-private-1",
      });

      expect(scopedPrivate.statusCode).toBe(200);
      expect(scopedPrivate.json()).toEqual([
        expect.objectContaining({
          sessionId: "sess-private-1",
          runId: "run-private-1",
        }),
      ]);

      // Scoped GET /sessions?runId=<publicRunId> returns only the public session.
      const scopedPublic = await app.inject({
        method: "GET",
        url: "/sessions?runId=run-public-1",
      });

      expect(scopedPublic.statusCode).toBe(200);
      expect(scopedPublic.json()).toEqual([
        expect.objectContaining({
          sessionId: "sess-public-1",
          runId: "run-public-1",
        }),
      ]);
    } finally {
      await app.close();
      hostState.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("classifies private vs git_worktree workspaces and redacts private workspace fields fail-closed", () => {
    expect(isPrivateWorkspace({ kind: "directory" })).toBe(true);
    expect(isPrivateWorkspace({ preparationMode: "emptyDirectory" })).toBe(true);
    expect(isPrivateWorkspace({ requestMode: "emptyDirectory" })).toBe(true);
    expect(isPrivateWorkspace({ requestMode: "directory" })).toBe(true);
    expect(isPrivateWorkspace({ disposition: "empty_verified" })).toBe(true);
    // Early error paths where workspace kind/mode is not yet known fail closed.
    expect(isPrivateWorkspace({})).toBe(true);
    expect(isPrivateWorkspace({ disposition: "diagnostic_archive" })).toBe(true);

    // Known non-private git worktree modes remain unredacted.
    expect(isPrivateWorkspace({ kind: "git_worktree" })).toBe(false);
    expect(isPrivateWorkspace({ preparationMode: "ownWorktree" })).toBe(false);
    expect(isPrivateWorkspace({ requestMode: "readOnlyCheckout" })).toBe(false);
    expect(isPrivateWorkspace({ disposition: "archive" })).toBe(false);
    expect(isPrivateWorkspace({ disposition: "clean_verified" })).toBe(false);

    const sensitive = {
      runId: "run-secret",
      commandId: "cmd-secret",
      assignmentId: "asgn-secret",
      workspaceHandle: "ws_secret",
      executionWorkspaceId: "ws_exec_secret",
      claimId: "claim-secret",
      fence: 42,
      dispositionId: "disp-secret",
      outcomeSha256: "a".repeat(64),
      projectSlug: "proj-secret",
      phase: "completed",
      status: 200,
    };

    expect(workspaceSafeLogFields(true, sensitive)).toEqual({
      privateWorkspace: true,
      phase: "completed",
      status: 200,
    });
    expect(workspaceSafeLogFields(false, sensitive)).toEqual(sensitive);
  });

  it("redacts steerOnConnection failure logs when purpose is project_agent_conversation", async () => {
    const lines: string[] = [];
    const logger = pino(
      { level: "debug" },
      { write: (line) => lines.push(line) },
    );
    const fakeConn = {
      request: async () => {
        throw new Error("PRIVATE-STEER-ERROR-TOKEN");
      },
    } as unknown as AcpConnection;

    const result = await steerOnConnection(
      fakeConn,
      {
        purpose: PRIVATE_CONVERSATION_PURPOSE,
        adapter: "claude",
        acpSessionId: "acp-private-session-secret",
        contentBlocks: [{ type: "text", text: "steer" }],
      },
      logger,
    );

    expect(result).toEqual({ kind: "refused", adapterOutcome: "error" });
    const output = lines.join("");

    expect(output).toContain("acp steer failed");
    expect(output).toContain(PRIVATE_CONVERSATION_PURPOSE);
    expect(output).not.toContain("acp-private-session-secret");
    expect(output).not.toContain("PRIVATE-STEER-ERROR-TOKEN");
  });
});
