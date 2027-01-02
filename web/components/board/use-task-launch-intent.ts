"use client";

import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";
import type { TaskLaunchDiscovery } from "@/lib/tasks/launch-options";
import type { TaskLaunchConflictReference } from "@/lib/tasks/launch-conflict";
import type { NodeEnforcementRefusal } from "@/lib/flows/enforcement-refusal";
import type { TaskLaunchLifecycle, TaskLaunchV2Receipt } from "@/lib/tasks/launch-v2-receipt";

import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";

import { TASK_LAUNCH_STATES } from "@/lib/tasks/launch-types";
import { taskLaunchConflictReferenceSchema } from "@/lib/tasks/launch-conflict";
import { nodeEnforcementRefusalSchema } from "@/lib/flows/enforcement-refusal";
import {
  TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE, TASK_LAUNCH_V2_MEDIA_TYPE, taskLaunchLifecycleSchema, taskLaunchV2ReceiptSchema,
} from "@/lib/tasks/launch-v2-receipt";

type LaunchAttempt = Readonly<{ endpoint: string; key: string; body: string; mediaType?: typeof TASK_LAUNCH_V2_MEDIA_TYPE }>;
type StoredLaunch = Readonly<{
  attempt: LaunchAttempt | null;
  receipt: TaskLaunchReceipt | null;
  versionedReceipt?: TaskLaunchV2Receipt | null;
  versionedLifecycle?: TaskLaunchLifecycle;
  mutationToken?: string | null;
  conflict?: TaskLaunchConflictReference | null;
}>;
type LaunchClientState = StoredLaunch &
  Readonly<{
    busy: boolean;
    uncertain: boolean;
    errorReason: string | null;
    enforcementRefusal?: NodeEnforcementRefusal | null;
    pendingOwnership?: LaunchAttempt;
  }>;
type TaskLaunchIntentController = LaunchClientState &
  Readonly<{
    submit: (endpoint: string, body: object, mediaType?: typeof TASK_LAUNCH_V2_MEDIA_TYPE) => Promise<void>;
    retryRequest: () => Promise<void>;
    resolveOwnership: (signal: AbortSignal) => Promise<void>;
    refresh: () => Promise<void>;
    observe: (receipt: TaskLaunchReceipt) => void;
    observeLifecycle: (lifecycle: TaskLaunchLifecycle) => void;
    beginDiscovery: () => (result: Omit<TaskLaunchDiscovery, "taskId">) => void;
    clearCompleted: () => void;
    inspectConflict: () => Promise<void>;
  }>;

const INITIAL_STATE: LaunchClientState = {
  attempt: null,
  receipt: null,
  busy: false,
  uncertain: false,
  errorReason: null,
  conflict: null,
};

function responseConflict(value: unknown): TaskLaunchConflictReference | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("details" in value) ||
    !value.details ||
    typeof value.details !== "object" ||
    !("existing" in value.details)
  )
    return null;
  const parsed = taskLaunchConflictReferenceSchema.safeParse(
    value.details.existing,
  );

  return parsed.success ? parsed.data : null;
}

function readReceipt(value: unknown, taskId: string): TaskLaunchReceipt {
  if (
    !value ||
    typeof value !== "object" ||
    !("schemaVersion" in value) ||
    value.schemaVersion !== 1 ||
    !("intentId" in value) ||
    typeof value.intentId !== "string" ||
    !("taskId" in value) ||
    value.taskId !== taskId ||
    !("stateVersion" in value) ||
    typeof value.stateVersion !== "number" ||
    !("state" in value) ||
    !TASK_LAUNCH_STATES.some((state) => state === value.state) ||
    !("basis" in value) ||
    !["manual", "automatic", "execution_child"].includes(String(value.basis)) ||
    !("taskRevision" in value) ||
    typeof value.taskRevision !== "number" ||
    !("acceptedAt" in value) ||
    typeof value.acceptedAt !== "string" ||
    !Number.isFinite(Date.parse(value.acceptedAt)) ||
    !("snapshot" in value) ||
    !value.snapshot ||
    typeof value.snapshot !== "object" ||
    !("runnerIds" in value.snapshot) ||
    !Array.isArray(value.snapshot.runnerIds) ||
    !value.snapshot.runnerIds.every((id: unknown) => typeof id === "string") ||
    !("targetBranch" in value.snapshot) ||
    typeof value.snapshot.targetBranch !== "string" ||
    !("autoPromote" in value.snapshot) ||
    typeof value.snapshot.autoPromote !== "boolean"
  )
    throw new Error("Task launch response is invalid");
  if (
    "sessions" in value.snapshot &&
    value.snapshot.sessions !== undefined &&
    (!Array.isArray(value.snapshot.sessions) ||
      !value.snapshot.sessions.every(
        (session: unknown) =>
          session !== null &&
          typeof session === "object" &&
          "sessionName" in session &&
          typeof session.sessionName === "string" &&
          "runnerId" in session &&
          typeof session.runnerId === "string" &&
          "model" in session &&
          typeof session.model === "string",
      ))
  )
    throw new Error("Task launch runner identity is invalid");

  return value as TaskLaunchReceipt;
}

// A refused HTTP request may have an empty or proxy-generated body. Successful
// writes still require a valid receipt, otherwise the operation stays uncertain.
async function launchResponse(response: Response): Promise<unknown> {
  if (response.ok) return response.json();

  return response.json().catch(() => null);
}

function responseReason(value: unknown): string {
  if (
    value &&
    typeof value === "object" &&
    "details" in value &&
    value.details &&
    typeof value.details === "object" &&
    "reason" in value.details &&
    typeof value.details.reason === "string"
  )
    return value.details.reason;

  return "launch_technical_precondition";
}

function responseEnforcementRefusal(
  value: unknown,
): NodeEnforcementRefusal | null {
  if (!value || typeof value !== "object" || !("details" in value)) return null;
  const parsed = nodeEnforcementRefusalSchema.safeParse(value.details);

  return parsed.success ? parsed.data : null;
}

function isStoredLaunchEndpoint(endpoint: string): boolean {
  if (/^\/api\/task-launch-intents(?:\/concurrent|\/[^/?#]+\/(?:cancel|replace))?$/.test(endpoint))
    return true;
  const helper = /^\/api\/projects\/([^/?#]+)\/agents\/([^/?#]+)\/launch$/.exec(endpoint);

  if (!helper) return false;
  // Accept exactly the encoded path built by TaskAgentLaunchControl. Reject
  // dot segments and non-canonical paths before restoring a POST on reload.
  return helper.slice(1).every((segment) =>
    segment !== "." && segment !== ".." &&
    encodeURIComponent(decodeURIComponent(segment)) === segment,
  );
}

function statusMutationId(endpoint: string): string | undefined {
  return /^\/api\/task-launch-intents\/([^/?#]+)\/(?:cancel|replace)$/.exec(endpoint)?.[1];
}

// A pending helper from an older tab must retain its idempotency key and
// exact request body when the primary and auxiliary controls get separate lanes.
function movePendingHelper(taskId: string): void {
  const primary = `maister.task-launch:${taskId}:ordinary`;
  const helper = `maister.task-launch:${taskId}:auxiliary`;
  const raw = sessionStorage.getItem(primary);

  if (!raw || sessionStorage.getItem(helper) !== null) return;
  const attempt = storedLaunchState(taskId, primary).attempt;

  if (!attempt || statusMutationId(attempt.endpoint)) return;
  if (!attempt.endpoint.startsWith("/api/projects/")) {
    // Before assignment, explicit agent launches used the ordinary endpoint.
    // Primary requests from the assignment form always include a target revision.
    const body: unknown = JSON.parse(attempt.body);

    if (!body || typeof body !== "object" || !("agentId" in body) ||
        typeof body.agentId !== "string" || "expectedTargetRevision" in body) return;
  }
  sessionStorage.setItem(helper, raw);
  sessionStorage.removeItem(primary);
}

function storedLaunchState(
  taskId: string,
  storageKey: string,
): LaunchClientState {
  try {
    const saved = sessionStorage.getItem(storageKey);

    if (!saved) return INITIAL_STATE;
    const stored = JSON.parse(saved) as StoredLaunch;
    const receipt = stored.receipt ? readReceipt(stored.receipt, taskId) : null;
    const versionedReceipt = stored.versionedReceipt ? taskLaunchV2ReceiptSchema.parse(stored.versionedReceipt) : null;
    const lifecycle = stored.versionedLifecycle ? taskLaunchLifecycleSchema.parse(stored.versionedLifecycle) : undefined;
    const attempt = stored.attempt;

    if (
      attempt &&
      (typeof attempt.endpoint !== "string" ||
        !isStoredLaunchEndpoint(attempt.endpoint) ||
        typeof attempt.key !== "string" ||
        typeof attempt.body !== "string" ||
        (attempt.mediaType !== undefined && attempt.mediaType !== TASK_LAUNCH_V2_MEDIA_TYPE))
    )
      throw new Error("Stored task launch request is invalid");

    const conflict = stored.conflict
      ? taskLaunchConflictReferenceSchema.parse(stored.conflict)
      : null;

    return {
      ...INITIAL_STATE,
      attempt,
      receipt,
      versionedReceipt,
      ...(lifecycle?.receipt.requestId === versionedReceipt?.requestId ? { versionedLifecycle: lifecycle } : {}),
      conflict,
      uncertain: attempt !== null,
    };
  } catch {
    return { ...INITIAL_STATE, errorReason: "launch_storage_unavailable" };
  }
}

type LaunchClientStore = Readonly<{
  getSnapshot: () => LaunchClientState;
  subscribe: (listener: () => void) => () => void;
  update: (next: LaunchClientState) => void;
  beginMutation: (next: LaunchClientState) => string | null;
  publishMutation: (token: string, next: LaunchClientState) => void;
  isMutationCurrent: (token: string | null) => boolean;
  mutationToken: () => string | null;
  resolveOwnership: (signal: AbortSignal) => Promise<void>;
}>;

function storedMutationToken(storageKey: string): string | null {
  const raw = sessionStorage.getItem(storageKey);

  if (!raw) return null;
  const saved = JSON.parse(raw) as StoredLaunch;

  if (
    saved.mutationToken !== undefined &&
    saved.mutationToken !== null &&
    typeof saved.mutationToken !== "string"
  )
    throw new Error("Stored task launch mutation is invalid");

  return saved.mutationToken ?? null;
}

/** Every asynchronous writer is fenced by a persisted mutation token across component lifetimes. */
function createLaunchClientStore(
  taskId: string,
  storageKey: string,
): LaunchClientStore {
  let snapshot: LaunchClientState | null = null;
  let mutationToken: string | null = null;
  const ordinaryKey = `maister.task-launch:${taskId}:ordinary`;
  const helperKey = `maister.task-launch:${taskId}:auxiliary`;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  const reload = (): void => {
    try {
      if (!storageKey.endsWith(":concurrent")) movePendingHelper(taskId);
      snapshot = storedLaunchState(taskId, storageKey);
      mutationToken = storedMutationToken(storageKey);
      // Older clients shared the ordinary slot. A generic status POST names
      // only its predecessor, which may have settled before the reload.
      if (storageKey === ordinaryKey || (storageKey === helperKey && !snapshot.attempt)) {
        const attempt = storageKey === ordinaryKey
          ? snapshot.attempt
          : storedLaunchState(taskId, ordinaryKey).attempt;
        if (attempt && statusMutationId(attempt.endpoint)) snapshot = { ...snapshot, pendingOwnership: attempt };
      }
    } catch {
      snapshot = {
        ...(snapshot ?? INITIAL_STATE),
        busy: false,
        errorReason: "launch_storage_unavailable",
      };
    }
  };
  const sync = (): void => {
    reload();
    notify();
  };
  const resolveOwnership = async (signal: AbortSignal): Promise<void> => {
    const pending = snapshot?.pendingOwnership;
    if (!pending) return;
    const original = sessionStorage.getItem(ordinaryKey);
    const attempt = storedLaunchState(taskId, ordinaryKey).attempt;
    if (!original || !attempt || attempt.key !== pending.key || attempt.endpoint !== pending.endpoint) {
      sync();
      return;
    }
    const requestId = statusMutationId(attempt.endpoint);
    if (!requestId) throw new Error("Missing launch request identity");
    const query = new URLSearchParams({ roleForTaskId: taskId });
    const response = await fetch(`/api/task-launch-intents/${requestId}?${query}`, {
      signal,
      cache: "no-store",
      headers: attempt.mediaType ? { Accept: TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE } : undefined,
    });
    const role = response.headers.get("X-Maister-Launch-Role");
    if (!response.ok || (role !== "primary" && role !== "auxiliary"))
      throw new Error("Cannot confirm the launch owner");
    const payload: unknown = await response.json();
    const observedId = attempt.mediaType
      ? taskLaunchLifecycleSchema.parse(payload).receipt.requestId
      : readReceipt(payload, taskId).intentId;
    if (encodeURIComponent(observedId) !== requestId) throw new Error("Launch request identity changed");
    if (signal.aborted || !snapshot || snapshot.pendingOwnership !== pending) return;
    if (sessionStorage.getItem(ordinaryKey) !== original) {
      sync();
      return;
    }
    if (role === "auxiliary") {
      const helper = storedLaunchState(taskId, helperKey);
      if (helper.errorReason) throw new Error("Cannot verify the stored helper operation");
      if (helper.attempt && helper.attempt.key !== attempt.key)
        throw new Error("A different helper operation is still pending");
      sessionStorage.setItem(helperKey, original);
      sessionStorage.removeItem(ordinaryKey);
      sync();
      return;
    }
    snapshot = { ...snapshot, pendingOwnership: undefined };
    notify();
  };
  const current = (token: string | null): boolean => {
    try {
      if (mutationToken === token && storedMutationToken(storageKey) === token)
        return true;
      sync();
    } catch {
      snapshot = {
        ...(snapshot ?? INITIAL_STATE),
        busy: false,
        errorReason: "launch_storage_unavailable",
      };
      notify();
    }

    return false;
  };
  const publish = (next: LaunchClientState, token: string | null): boolean => {
    try {
      sessionStorage.setItem(
        storageKey,
        JSON.stringify({
          attempt: next.attempt,
          receipt: next.receipt,
          versionedReceipt: next.versionedReceipt,
          versionedLifecycle: next.versionedLifecycle,
          mutationToken: token,
          conflict: next.conflict,
        } satisfies StoredLaunch),
      );
      snapshot = next;
      mutationToken = token;
      notify();

      return true;
    } catch {
      snapshot = {
        ...next,
        busy: false,
        errorReason: "launch_storage_unavailable",
      };
      notify();

      return false;
    }
  };

  return {
    getSnapshot: () => {
      if (typeof window === "undefined") return INITIAL_STATE;
      if (snapshot === null) reload();

      return snapshot ?? INITIAL_STATE;
    },
    subscribe: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    mutationToken: () => mutationToken,
    resolveOwnership,
    isMutationCurrent: current,
    beginMutation: (next) => {
      if (!current(mutationToken)) return null;
      const token = crypto.randomUUID();

      return publish(next, token) ? token : null;
    },
    publishMutation: (token, next) => {
      if (current(token)) publish(next, token);
    },
    update: (next) => {
      if (!current(mutationToken)) return;
      const stored = storedLaunchState(taskId, storageKey);
      const prior = stored.receipt;

      if (
        prior &&
        next.receipt &&
        (prior.intentId !== next.receipt.intentId ||
          prior.stateVersion > next.receipt.stateVersion)
      ) {
        sync();

        return;
      }
      publish(next, mutationToken);
    },
  };
}

/** One browser request keeps its key and serialized settings until the server gives a definitive outcome. */
export function useTaskLaunchIntent(
  taskId: string,
  lane: "ordinary" | "concurrent" | "auxiliary",
): TaskLaunchIntentController {
  const storageKey = `maister.task-launch:${taskId}:${lane}`;
  const store = useMemo(
    () => createLaunchClientStore(taskId, storageKey),
    [taskId, storageKey],
  );
  const state = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    () => INITIAL_STATE,
  );
  const inFlight = useRef(false);
  const refreshGeneration = useRef(0);
  const update = store.update;

  // Only a fresh, purpose-filtered discovery may change the tracked request.
  // Fence it against a POST (including an uncertain one) started during the read.
  const beginDiscovery = useCallback(() => {
    const token = store.mutationToken();

    return (result: Omit<TaskLaunchDiscovery, "taskId">): void => {
      const prior = store.getSnapshot();

      if (prior.pendingOwnership || prior.attempt || prior.busy || !store.isMutationCurrent(token)) return;
      if (result.competingLaunch) {
        if (prior.receipt || prior.versionedReceipt) store.beginMutation(INITIAL_STATE);
        return;
      }
      const requestId = result.activeVersionedLaunch?.receipt.requestId ?? result.activeLaunch?.intentId;
      const conflict = prior.conflict?.intentId === requestId ? prior.conflict : null;

      if (result.activeVersionedLaunch) {
        const current = taskLaunchLifecycleSchema.parse(result.activeVersionedLaunch);

        if (prior.versionedReceipt?.requestId === current.receipt.requestId &&
            prior.versionedReceipt.stateVersion >= current.receipt.stateVersion) return;
        store.beginMutation({ ...INITIAL_STATE, conflict, versionedReceipt: current.receipt, versionedLifecycle: current });
      } else if (result.activeLaunch) {
        const receipt = readReceipt(result.activeLaunch, taskId);

        if (prior.receipt?.intentId === receipt.intentId && prior.receipt.stateVersion >= receipt.stateVersion) return;
        store.beginMutation({ ...INITIAL_STATE, conflict, receipt });
      }
    };
  }, [store, taskId]);

  const observe = useCallback(
    (receipt: TaskLaunchReceipt): void => {
      const old = store.getSnapshot().receipt;

      if (store.getSnapshot().versionedReceipt) return;

      if (
        old &&
        (old.intentId !== receipt.intentId ||
          old.stateVersion > receipt.stateVersion)
      )
        return;
      if (store.getSnapshot().attempt || store.getSnapshot().busy) return;
      update({ ...store.getSnapshot(), receipt, errorReason: null });
    },
    [store, update],
  );
  const observeLifecycle = useCallback((incoming: TaskLaunchLifecycle): void => {
    const snapshot = store.getSnapshot();
    if (snapshot.attempt || snapshot.busy) return;
    const previous = snapshot.versionedReceipt;
    if (previous && (previous.requestId !== incoming.receipt.requestId || previous.stateVersion > incoming.receipt.stateVersion))
      return;
    update({ ...snapshot, receipt: null, versionedReceipt: incoming.receipt, versionedLifecycle: incoming, errorReason: null });
  }, [store, update]);

  const perform = useCallback(
    async (attempt: LaunchAttempt): Promise<void> => {
      if (
        inFlight.current ||
        store.getSnapshot().pendingOwnership ||
        store.getSnapshot().errorReason === "launch_storage_unavailable"
      )
        return;
      inFlight.current = true;
      const token = store.beginMutation({
        ...store.getSnapshot(),
        attempt,
        busy: true,
        uncertain: false,
        errorReason: null,
        conflict: null,
      });

      if (!token) {
        inFlight.current = false;

        return;
      }
      let uncertainReason = "launch_response_unknown";

      try {
        const response = await fetch(attempt.endpoint, {
          method: "POST",
          headers: {
            "content-type": attempt.mediaType ?? "application/json",
            ...(attempt.mediaType ? { Accept: attempt.mediaType } : {}),
            "Idempotency-Key": attempt.key,
          },
          body: attempt.body,
        });
        const payload = await launchResponse(response);

        if (!response.ok) {
          const reason = responseReason(payload);

          if (response.status >= 500) {
            // A typed 503 gives the user context while the original attempt stays pending.
            if (
              response.status === 503 &&
              reason === "launch_isolation_executor_unavailable" &&
              payload !== null &&
              typeof payload === "object" &&
              "code" in payload &&
              payload.code === "EXECUTOR_UNAVAILABLE"
            ) {
              uncertainReason = reason;
            }

            throw new Error("Task launch outcome is unknown");
          }
          store.publishMutation(token, {
            ...store.getSnapshot(),
            attempt: null,
            busy: false,
            uncertain: false,
            errorReason: reason,
            enforcementRefusal: responseEnforcementRefusal(payload),
            conflict: responseConflict(payload),
          });

          return;
        }
        const receipt = attempt.mediaType ? null : readReceipt(payload, taskId);
        const versionedReceipt = attempt.mediaType ? taskLaunchV2ReceiptSchema.parse(payload) : null;

        store.publishMutation(token, {
          attempt: null,
          receipt,
          versionedReceipt,
          busy: false,
          uncertain: false,
          errorReason: null,
          conflict: null,
        });
      } catch {
        store.publishMutation(token, {
          ...store.getSnapshot(),
          attempt,
          busy: false,
          uncertain: true,
          errorReason: uncertainReason,
        });
      } finally {
        inFlight.current = false;
      }
    },
    [store, taskId, update],
  );

  const submit = useCallback(
    async (endpoint: string, body: object, mediaType?: typeof TASK_LAUNCH_V2_MEDIA_TYPE): Promise<void> => {
      if (store.getSnapshot().attempt || inFlight.current) return;
      await perform({
        endpoint,
        key: crypto.randomUUID(),
        body: JSON.stringify(body),
        ...(mediaType ? { mediaType } : {}),
      });
    },
    [perform, store],
  );
  const retryRequest = useCallback(async (): Promise<void> => {
    const attempt = store.getSnapshot().attempt;

    if (attempt) await perform(attempt);
  }, [perform, store]);
  const refresh = useCallback(async (): Promise<void> => {
    const { receipt, versionedReceipt } = store.getSnapshot();
    const requestId = versionedReceipt?.requestId ?? receipt?.intentId;
    if (!requestId || inFlight.current) return;
    const token = store.mutationToken();
    // Two source observations may legitimately share the same mutation version.
    const generation = ++refreshGeneration.current;
    const stillCurrent = (): boolean =>
      generation === refreshGeneration.current && store.isMutationCurrent(token) &&
      (store.getSnapshot().versionedReceipt?.requestId ?? store.getSnapshot().receipt?.intentId) === requestId;

    try {
      const response = await fetch(
        `/api/task-launch-intents/${encodeURIComponent(requestId)}`,
        { cache: "no-store", headers: versionedReceipt ? { Accept: TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE } : undefined },
      );
      const payload = await launchResponse(response);

      if (!stillCurrent()) return;
      if (!response.ok) {
        const denied = [401, 403, 404].includes(response.status);
        update({
          ...store.getSnapshot(),
          ...(denied && versionedReceipt ? { versionedReceipt: null, versionedLifecycle: undefined, conflict: null } : {}),
          errorReason: responseReason(payload),
        });

        return;
      }
      if (versionedReceipt) {
        let lifecycle = taskLaunchLifecycleSchema.parse(payload);
        const history = new Set([requestId]);
        while (lifecycle.receipt.kind === "replaced" && lifecycle.receipt.successorRequestId &&
          !history.has(lifecycle.receipt.successorRequestId) && history.size < 8) {
          const successorId = lifecycle.receipt.successorRequestId;
          const successor = await fetch(`/api/task-launch-intents/${encodeURIComponent(successorId)}`,
            { cache: "no-store", headers: { Accept: TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE } });
          if (!stillCurrent()) return;
          if (!successor.ok) break;
          const next = taskLaunchLifecycleSchema.parse(await successor.json());
          if (next.receipt.requestId !== successorId) throw new Error("The successor receipt has the wrong request identity");
          history.add(successorId);
          lifecycle = next;
        }
        if (!stillCurrent()) return;
        const current = lifecycle.receipt;
        const prior = store.getSnapshot().versionedReceipt;
        if (history.has(current.requestId) &&
          (current.requestId !== requestId || current.stateVersion >= (prior?.stateVersion ?? 0)))
          update({ ...store.getSnapshot(), versionedReceipt: current, versionedLifecycle: lifecycle, errorReason: null });
      } else observe(readReceipt(payload, taskId));
    } catch {
      if (stillCurrent())
        update({
          ...store.getSnapshot(),
          errorReason: "launch_status_unavailable",
        });
    }
  }, [observe, store, taskId, update]);
  const clearCompleted = useCallback((): void => {
    if (store.getSnapshot().attempt || store.getSnapshot().busy) return;
    const receipt = store.getSnapshot().receipt;
    const versioned = store.getSnapshot().versionedReceipt;

    if (receipt && !["cancelled", "failed", "settled"].includes(receipt.state))
      return;
    if (versioned && !store.getSnapshot().versionedLifecycle?.settlement &&
      !["cancelled", "failed", "expired", "replaced"].includes(versioned.kind)) return;
    store.beginMutation(INITIAL_STATE);
  }, [store, update]);

  const inspectConflict = useCallback(async (): Promise<void> => {
    const conflict = store.getSnapshot().conflict;
    const token = store.mutationToken();

    if (!conflict?.intentId || inFlight.current) return;
    try {
      const response = await fetch(
        `/api/runs/launch-options?taskId=${encodeURIComponent(taskId)}`,
        { cache: "no-store" },
      );
      const payload = await launchResponse(response);

      if (!store.isMutationCurrent(token)) return;
      if (!response.ok) {
        update({
          ...store.getSnapshot(),
          errorReason: responseReason(payload),
        });

        return;
      }
      // A losing primary click can conflict with a helper. Resolve purpose
      // through the same discovery path as a fresh dialog before offering actions.
      if (payload && typeof payload === "object" && "activeVersionedLaunch" in payload) {
        const lifecycle = taskLaunchLifecycleSchema.parse(payload.activeVersionedLaunch);

        if (lifecycle.receipt.requestId === conflict.intentId) observeLifecycle(lifecycle);
      } else if (payload && typeof payload === "object" && "activeLaunch" in payload && payload.activeLaunch) {
        const receipt = readReceipt(payload.activeLaunch, taskId);

        if (receipt.intentId === conflict.intentId) observe(receipt);
      } else {
        update({ ...store.getSnapshot(), errorReason: "launch_status_unavailable" });
      }
    } catch {
      if (store.isMutationCurrent(token))
        update({
          ...store.getSnapshot(),
          errorReason: "launch_status_unavailable",
        });
    }
  }, [observe, observeLifecycle, store, taskId, update]);

  return {
    ...state,
    submit,
    retryRequest,
    resolveOwnership: store.resolveOwnership,
    beginDiscovery,
    refresh,
    observe,
    observeLifecycle,
    clearCompleted,
    inspectConflict,
  };
}
