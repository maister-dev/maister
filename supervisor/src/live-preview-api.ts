import type { FastifyInstance, FastifyRequest } from "fastify";
import type { LivePreviewProfile } from "../../runtime/live-preview-profile";
import type { HostState } from "./host-state";
import type { WorkspaceRegistry } from "./workspace-registry";

import { timingSafeEqual } from "node:crypto";
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { EXECUTION_HOST_KEY_HEADER } from "../../runtime/execution-host-address";
import { isLivePreviewProfile, LIVE_PREVIEW_MAX_DURATION_MS, LIVE_PREVIEW_MAX_REQUEST_BYTES } from "../../runtime/live-preview-profile";
import { livePreviewExecutorReady, livePreviewHttpResponse, readLivePreviewContainerLogs, retireDueLivePreviewContainers,
  startLivePreviewContainer, stopLivePreviewContainer } from "./live-preview-container";
import { createLivePreviewSockets } from "./live-preview-sockets";
import { grantLinuxPreviewReadAccess } from "./prepare-owned-workspace";
import { SupervisorError } from "./types";
import { verifyWorkspaceFileRoot } from "./workspace-file-root";

const startSchema = z.strictObject({
  runId: z.string().min(1).max(128),
  assignmentId: z.string().min(1).max(128),
  epoch: z.number().int().min(1),
  workspaceId: z.string().min(1).max(256),
  expiresAt: z.number().int().positive(),
  profile: z.custom<LivePreviewProfile>(isLivePreviewProfile),
});

function refusal(message: string) {
  return new SupervisorError("PRECONDITION", message);
}

export function registerLivePreviewApi(app: FastifyInstance, state: HostState, workspaces: WorkspaceRegistry): void {
  const sockets = createLivePreviewSockets();
  const controlKey = process.env.MAISTER_LIVE_PREVIEW_CONTROL_KEY;
  const ready = !!controlKey && /^[A-Za-z0-9_-]{43,128}$/u.test(controlKey) &&
    !!state.stateDirReal && process.env.MAISTER_LIVE_PREVIEW_DOCKER_NETWORK === "none";
  const stops = state.stateDirReal && join(state.stateDirReal, "live-preview-stops");
  const failedLogs = state.stateDirReal && join(state.stateDirReal, "live-preview-failed-logs");
  const logRetentionMs = 24 * 60 * 60_000;
  const leaseEffects = new Map<string, Promise<void>>();

  async function serializeLeaseEffect<Result>(leaseId: string, effect: () => Promise<Result>): Promise<Result> {
    const result = Promise.resolve(leaseEffects.get(leaseId)).then(effect);
    const settled = result.then(() => undefined, () => undefined);
    leaseEffects.set(leaseId, settled);
    try {
      return await result;
    } finally {
      if (leaseEffects.get(leaseId) === settled) leaseEffects.delete(leaseId);
    }
  }
  function authorized(request: FastifyRequest): boolean {
    if (!ready || request.headers[EXECUTION_HOST_KEY_HEADER] !== state.hostKey) return false;
    const supplied = Buffer.from(request.headers.authorization ?? "");
    const expected = Buffer.from(`Bearer ${controlKey}`);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }
  function bind(request: FastifyRequest) {
    if (!authorized(request))
      throw refusal("Live preview is unavailable on the selected supervisor");
    return z.guid().parse((request.params as { leaseId?: string }).leaseId);
  }
  async function wasStopped(leaseId: string): Promise<boolean> {
    if (!stops) throw refusal("Live preview state storage is unavailable");
    try {
      return (await stat(join(stops, leaseId))).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  async function recordStop(leaseId: string): Promise<void> {
    if (!stops) throw refusal("Live preview state storage is unavailable");
    await mkdir(stops, { recursive: true, mode: 0o700 });
    const marker = await open(join(stops, leaseId), "a", 0o600);
    try { await marker.sync(); } finally { await marker.close(); }
    const directory = await open(stops, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
  async function revokeLease(leaseId: string): Promise<void> {
    try {
      await recordStop(leaseId);
    } finally {
      sockets.closeLease(leaseId);
    }
  }
  async function requireOpenLease(leaseId: string): Promise<void> {
    if (await wasStopped(leaseId)) {
      sockets.closeLease(leaseId);
      throw refusal("Live preview lease was stopped");
    }
  }
  async function retireFailedLogs(): Promise<void> {
    if (!failedLogs) return;
    try {
      for (const name of await readdir(failedLogs)) {
        if (!z.guid().safeParse(name).success) continue;
        const path = join(failedLogs, name);
        if ((await stat(path)).mtimeMs + logRetentionMs <= Date.now()) await rm(path, { force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  app.get("/runtime-live-preview-capability", async (request) => {
    if (!authorized(request)) return { available: false };
    return { available: await livePreviewExecutorReady() };
  });

  app.post("/runtime-live-previews/:leaseId", { bodyLimit: 32 * 1024 }, async (request, reply) => {
    const leaseId = bind(request);
    const input = startSchema.parse(request.body);
    const abort = new AbortController();
    const cancel = () => abort.abort();
    reply.raw.once("close", cancel);
    try {
      return await serializeLeaseEffect(leaseId, async () => {
        async function authorizeStart(): Promise<void> {
          abort.signal.throwIfAborted();
          await requireOpenLease(leaseId);
          const fence = state.getFence(input.runId);
          if (fence?.assignmentId !== input.assignmentId || fence.epoch !== input.epoch ||
              input.expiresAt <= Date.now() || input.expiresAt - Date.now() > LIVE_PREVIEW_MAX_DURATION_MS)
            throw refusal("Live preview no longer owns the selected workspace assignment");
        }
        await authorizeStart();
        const resolved = workspaces.resolveForSession(input.workspaceId, { stepId: "live-preview" });
        const workspace = state.getWorkspaceExecutionState(input.workspaceId);
        const workspaceRow = state.getWorkspace(input.workspaceId);
        if (resolved.runId !== input.runId || !workspace?.materializationDigest || !workspaceRow)
          throw refusal("Live preview no longer owns the selected workspace");
        if (workspaceRow.fileRoots?.workspace) {
          await verifyWorkspaceFileRoot(workspaceRow.fileRoots.workspace);
        }
        const worktreePath = workspaceRow.realPath || resolved.cwd;
        try {
          if (
            process.platform === "linux" &&
            workspaceRow.kind === "git_worktree" &&
            (workspace.preparationMode === "ownWorktree" ||
              workspace.preparationMode === "readOnlyCheckout" ||
              workspace.preparationMode === "sharedWorktree")
          ) {
            const grant = await grantLinuxPreviewReadAccess(worktreePath, {
              expectedRoot: workspaceRow.fileRoots?.workspace,
            });
            if (!grant.granted || grant.truncated) {
              request.log.warn(
                {
                  leaseId,
                  runId: input.runId,
                  workspaceId: input.workspaceId,
                  granted: grant.granted,
                  truncated: grant.truncated,
                  rejectedReason: grant.rejectedReason ?? null,
                },
                "[FIX] live-preview-permission-grant-refused",
              );
              throw refusal(
                grant.truncated
                  ? "Live preview workspace exceeded the permission normalization depth or entry limit"
                  : grant.rejectedReason === "multiply_linked_file"
                    ? "Live preview workspace contains a multiply linked file"
                    : "Live preview workspace failed permission confinement checks",
              );
            }
          }
        } catch (error) {
          // Permission refusal must not contact Docker. DELETE or the sweeper
          // retires any container left by an earlier start of the same lease.
          await revokeLease(leaseId);
          throw error;
        }
        try {
          const receipt = await startLivePreviewContainer({
            leaseId, worktree: worktreePath, profile: input.profile, expiresAt: input.expiresAt,
            signal: abort.signal, authorizeStart,
          });
          await authorizeStart();
          request.log.info({ leaseId, runId: input.runId, epoch: input.epoch }, "live-preview-container-ready");
          return receipt;
        } catch (error) {
          if (failedLogs) {
            try {
              if (!await wasStopped(leaseId)) {
                const text = await readLivePreviewContainerLogs(leaseId);
                await mkdir(failedLogs, { recursive: true, mode: 0o700 });
                await writeFile(join(failedLogs, leaseId), text, { mode: 0o600 });
              }
            } catch (logError) {
              request.log.warn({ leaseId, errorKind: logError instanceof Error ? logError.name : null },
                "live-preview-failed-log-capture-unavailable");
            }
          }
          try {
            await revokeLease(leaseId);
            await stopLivePreviewContainer(leaseId);
          } catch (cleanupError) {
            request.log.warn({ leaseId, errorKind: cleanupError instanceof Error ? cleanupError.name : null },
              "live-preview-retirement-deferred");
          }
          throw error;
        }
      });
    } finally {
      reply.raw.removeListener("close", cancel);
    }
  });

  app.delete("/runtime-live-previews/:leaseId", async (request) => {
    const leaseId = bind(request);
    const { containerId } = z.object({ containerId: z.string().regex(/^[a-f0-9]{64}$/u).optional() })
      .parse(request.query);
    await revokeLease(leaseId);
    const outcome = await serializeLeaseEffect(leaseId, () => stopLivePreviewContainer(leaseId, containerId));
    request.log.info({ leaseId, retired: outcome.state === "stopped" }, "live-preview-container-retired");
    return outcome;
  });

  app.get("/runtime-live-previews/:leaseId/logs", async (request) => {
    const leaseId = bind(request);
    const { containerId } = z.object({ containerId: z.string().regex(/^[a-f0-9]{64}$/u).optional() }).parse(request.query);
    if (containerId) return { text: await readLivePreviewContainerLogs(leaseId, containerId) };
    if (!failedLogs) throw refusal("Live preview logs are unavailable");
    const logFile = join(failedLogs, leaseId);
    try {
      const row = await stat(logFile);
      if (!row.isFile() || row.size > 128_000 || row.mtimeMs + logRetentionMs <= Date.now())
        throw refusal("Live preview logs are unavailable");
      return { text: await readFile(logFile, "utf8") };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw refusal("Live preview logs are unavailable");
      throw error;
    }
  });

  app.post("/runtime-live-previews/:leaseId/socket", { bodyLimit: 8192 }, async (request) => {
    const leaseId = bind(request);
    await requireOpenLease(leaseId);
    const data = z.strictObject({
      containerId: z.string().regex(/^[a-f0-9]{64}$/u), port: z.number().int().min(1).max(65535),
      path: z.string().min(1).max(4096), protocols: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/u)).max(4),
    }).parse(request.body);
    const socketId = await sockets.connect({ ...data, leaseId }, AbortSignal.timeout(6000));
    await requireOpenLease(leaseId);
    return { socketId };
  });

  app.get("/runtime-live-previews/:leaseId/socket/:socketId", async (request) => {
    const leaseId = bind(request);
    const { socketId } = z.object({ socketId: z.guid() }).parse(request.params);
    const { after } = z.object({ after: z.coerce.number().int().min(0) }).parse(request.query);
    return sockets.receive(leaseId, socketId, after, AbortSignal.timeout(2000));
  });

  app.post("/runtime-live-previews/:leaseId/socket/:socketId", { bodyLimit: 66000 }, async (request, reply) => {
    const leaseId = bind(request);
    const { socketId } = z.object({ socketId: z.guid() }).parse(request.params);
    const frame = z.strictObject({ type: z.enum(["text", "binary"]), value: z.string().max(65536) }).parse(request.body);
    sockets.send(leaseId, socketId, frame);
    return reply.status(204).send();
  });

  app.delete("/runtime-live-previews/:leaseId/socket/:socketId", async (request, reply) => {
    const leaseId = bind(request);
    const { socketId } = z.object({ socketId: z.guid() }).parse(request.params);
    sockets.close(leaseId, socketId);
    return reply.status(204).send();
  });

  app.post("/runtime-live-previews/:leaseId/http", { bodyLimit: 2 * LIVE_PREVIEW_MAX_REQUEST_BYTES }, async (request, reply) => {
    const leaseId = bind(request);
    await requireOpenLease(leaseId);
    const data = z.strictObject({
      containerId: z.string().regex(/^[a-f0-9]{64}$/u), port: z.number().int().min(1).max(65535),
      path: z.string().min(1).max(4096), method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
      contentType: z.string().max(180).optional(), body: z.string().optional(),
    }).parse(request.body);
    const body = data.body ? new Uint8Array(Buffer.from(data.body, "base64")) : undefined;
    if (body && body.length > LIVE_PREVIEW_MAX_REQUEST_BYTES) throw refusal("Live preview request is too large");
    const abort = new AbortController();
    const cancel = () => abort.abort();
    reply.raw.once("close", cancel);
    try {
      const result = await livePreviewHttpResponse({
        ...data, body, leaseId, signal: abort.signal,
        headers: new Headers(data.contentType ? { "Content-Type": data.contentType } : {}),
      });
      return {
        status: result.status, type: result.headers.get("content-type"), location: result.headers.get("location"),
        bytes: Buffer.from(await result.arrayBuffer()).toString("base64"),
      };
    } finally {
      reply.raw.removeListener("close", cancel);
    }
  });

  if (!ready) return;
  let scanning = false;
  const timer = setInterval(() => {
    sockets.sweep();
    if (scanning) return;
    scanning = true;
    const retireDue = async (leaseId: string, containerId: string, expiresAt: number): Promise<boolean> => {
      if (expiresAt > Date.now() && !await wasStopped(leaseId)) return false;
      await revokeLease(leaseId);
      await serializeLeaseEffect(leaseId, () => stopLivePreviewContainer(leaseId, containerId));
      return true;
    };
    void Promise.all([retireDueLivePreviewContainers(retireDue), retireFailedLogs()]).then(([retired]) => {
      if (retired) app.log.info({ retired }, "expired-live-preview-containers-retired");
    }).catch((error: unknown) => {
      app.log.warn({ errorKind: error instanceof Error ? error.name : "unknown" }, "live-preview-container-sweep-failed");
    }).finally(() => { scanning = false; });
  }, 15000);
  timer.unref();
  app.addHook("onClose", async () => { clearInterval(timer); sockets.shutdown(); });
}
