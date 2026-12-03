import "server-only";

import type { Notification } from "pg";

import { setTimeout as delay } from "node:timers/promises";

import pino from "pino";
import { z } from "zod";

import {
  createDbNotificationClient,
  registerDbShutdown,
} from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";

const channel = "maister_attention_wake";
const activityChannel = "maister_attention_activity_scope";
const log = pino({ name: "attention.stream-wake" });
const notification = z.union([
  z.strictObject({
    kind: z.literal("activity"),
    projectId: z.string().min(1),
    runId: z.string().min(1).optional(),
  }),
  z.strictObject({
    kind: z.enum(["project", "conversation"]),
    projectId: z.string().min(1),
  }),
  z.strictObject({
    kind: z.enum(["owner", "authority"]),
    userId: z.string().min(1),
  }),
  z.strictObject({ kind: z.literal("company"), companyId: z.string().min(1) }),
  z.strictObject({ kind: z.enum(["policy", "reauth"]) }),
]);

const projectId = z.string().min(1);
const activityNotification = z.union([
  z.strictObject({ kind: z.enum(["project_activity", "activity"]), projectId }),
  z.strictObject({
    kind: z.literal("relation"),
    projectId,
    relatedProjectId: projectId,
  }),
  z.strictObject({
    kind: z.literal("run_relation"),
    projectId,
    relatedProjectId: projectId,
    parentRunId: projectId,
    runId: projectId,
  }),
]);

export type AttentionWake =
  z.infer<typeof notification> | z.infer<typeof activityNotification>;
export interface AttentionSubscription {
  scopeVersion(): number;
  setProjects(projectIds: Iterable<string>, version: number): void;
  release(): Promise<void>;
}
type Subscriber = {
  wake: (hint: AttentionWake) => void;
  lost: () => void;
  projects: Set<string>;
  version: number;
};
type Index = Map<string, Set<Subscriber>>;

function add(index: Index, id: string, subscriber: Subscriber): void {
  const members = index.get(id) ?? new Set<Subscriber>();

  members.add(subscriber);
  index.set(id, members);
}

function remove(index: Index, id: string, subscriber: Subscriber): void {
  const members = index.get(id);

  members?.delete(subscriber);
  if (members?.size === 0) index.delete(id);
}

function unavailable(cause?: unknown): MaisterError {
  return new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "Attention change listener disconnected",
    { cause },
  );
}

type Listener = {
  ready: Promise<void>;
  closing: Promise<void> | null;
  register(
    userId: string,
    wake: Subscriber["wake"],
    lost: Subscriber["lost"],
    signal?: AbortSignal,
  ): AttentionSubscription;
};

function openListener(): Listener {
  const client = createDbNotificationClient("maister-attention-stream", 5_000);
  const owners: Index = new Map();
  const projects: Index = new Map();
  // New grants may commit while a subscriber is reading its project scope.
  const unscoped = new Set<Subscriber>();
  const stopped = Promise.withResolvers<never>();
  const opening = new AbortController();
  let closing: Promise<void> | null = null;

  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = Promise.resolve()
      .then(() => client.end())
      .finally(() => {
        unregister();
        if (hub.listener === listener) hub.listener = null;
      });
    opening.abort();
    stopped.reject(unavailable());

    return closing;
  };

  const disconnect = (cause: unknown): Promise<void> => {
    if (closing) return closing;
    const subscribers = [...owners.values()].flatMap((members) => [...members]);
    const closed = close();

    for (const subscriber of subscribers) {
      try {
        subscriber.lost();
      } catch (err) {
        log.error({ err }, "attention subscriber disconnect failed");
      }
    }
    log.warn(
      { cause, subscribers: subscribers.length },
      "attention listener disconnected",
    );

    return closed;
  };

  const onLoss = (cause: unknown): void => {
    if (closing) return;
    hub.backoffMs = Math.min(3_000, Math.max(250, hub.backoffMs * 2));
    hub.retryAt = Date.now() + hub.backoffMs;
    void disconnect(cause).catch((err: unknown) =>
      log.error({ err }, "attention listener close failed"),
    );
  };

  const receive = (row: Notification): void => {
    if (closing || (row.channel !== channel && row.channel !== activityChannel))
      return;
    try {
      const payload: unknown = JSON.parse(row.payload ?? "");
      const hint: AttentionWake =
        row.channel === activityChannel
          ? activityNotification.parse(payload)
          : notification.parse(payload);

      // Unkeyed activity is dual-published for older application servers.
      // Only its typed copy tells us whether the whole write is project-local.
      if (
        row.channel === channel &&
        hint.kind === "activity" &&
        !("runId" in hint)
      )
        return;
      const recipients =
        "projectId" in hint
          ? [...(projects.get(hint.projectId) ?? []), ...unscoped]
          : "userId" in hint
            ? [...(owners.get(hint.userId) ?? [])]
            : [...owners.values()].flatMap((members) => [...members]);

      for (const subscriber of recipients) {
        if (
          "relatedProjectId" in hint &&
          !unscoped.has(subscriber) &&
          !subscriber.projects.has(hint.relatedProjectId)
        )
          continue;
        if (hint.kind === "conversation") subscriber.version++;
        if (hint.kind === "authority" || hint.kind === "policy") {
          subscriber.version++;
          for (const id of subscriber.projects)
            remove(projects, id, subscriber);
          subscriber.projects.clear();
          unscoped.add(subscriber);
        }
        subscriber.wake(hint);
      }
    } catch (err) {
      onLoss(err);
    }
  };

  client.on("notification", receive);
  client.on("error", onLoss);
  client.on("end", () => onLoss(unavailable()));
  const unregister = registerDbShutdown(() => disconnect(unavailable()));

  const register: Listener["register"] = (userId, wake, lost, signal) => {
    const subscriber: Subscriber = {
      wake,
      lost() {
        detach();
        lost();
      },
      projects: new Set(),
      version: 0,
    };

    add(owners, userId, subscriber);
    unscoped.add(subscriber);
    let released = false;
    const detach = (): void => {
      released = true;
      signal?.removeEventListener("abort", abort);
      remove(owners, userId, subscriber);
      unscoped.delete(subscriber);
      for (const id of subscriber.projects) remove(projects, id, subscriber);
      subscriber.projects.clear();
    };
    const release = async (): Promise<void> => {
      if (released) return closing ?? undefined;
      detach();
      if (owners.size === 0) await close();
    };
    const abort = (): void => {
      void release().catch((err: unknown) =>
        log.error({ err }, "attention unsubscribe failed"),
      );
    };

    signal?.addEventListener("abort", abort, { once: true });

    return {
      release,
      scopeVersion: () => subscriber.version,
      setProjects(ids, version) {
        if (released || closing || version !== subscriber.version) return;
        const next = new Set(ids);

        for (const id of subscriber.projects)
          if (!next.has(id)) remove(projects, id, subscriber);
        for (const id of next)
          if (!subscriber.projects.has(id)) add(projects, id, subscriber);
        subscriber.projects = next;
        unscoped.delete(subscriber);
      },
    };
  };

  const start = async (): Promise<void> => {
    const waitMs = hub.retryAt - Date.now();

    if (waitMs > 0) await delay(waitMs, undefined, { signal: opening.signal });
    opening.signal.throwIfAborted();
    await client.connect();
    opening.signal.throwIfAborted();
    // One implicit PostgreSQL transaction installs both subscriptions atomically.
    await client.query(`LISTEN ${channel}; LISTEN ${activityChannel}`);
    opening.signal.throwIfAborted();
    hub.backoffMs = 0;
    hub.retryAt = 0;
  };
  // The close promise wins even when pg.end() interrupts a pending handshake.
  const ready = Promise.race([
    Promise.resolve().then(start),
    stopped.promise,
  ]).catch((err: unknown) => {
    onLoss(err);
    throw unavailable(err);
  });
  const listener = {
    ready,
    register,
    get closing() {
      return closing;
    },
  };

  return listener;
}

const processState = globalThis as typeof globalThis & {
  maisterAttentionHub?: {
    listener: Listener | null;
    backoffMs: number;
    retryAt: number;
  };
};
const hub = (processState.maisterAttentionHub ??= {
  listener: null,
  backoffMs: 0,
  retryAt: 0,
});

/** LISTEN precedes the authoritative snapshot. Connection loss closes readers for cursor-based reconnect. */
export async function subscribeAttentionWake(
  userId: string,
  wake: (hint: AttentionWake) => void,
  lost: () => void,
  signal?: AbortSignal,
): Promise<AttentionSubscription> {
  signal?.throwIfAborted();
  while (hub.listener?.closing) {
    await hub.listener.closing;
    signal?.throwIfAborted();
  }
  const listener = (hub.listener ??= openListener());
  const subscription = listener.register(userId, wake, lost, signal);
  const cancelled = Promise.withResolvers<void>();

  const onAbort = () => cancelled.resolve();

  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await (signal
      ? Promise.race([listener.ready, cancelled.promise])
      : listener.ready);
    signal?.throwIfAborted();
    if (listener.closing) throw unavailable();

    return subscription;
  } catch (error) {
    // Loss already detached this reader; a failed join need not wait for socket drain.
    if (!listener.closing) await subscription.release();
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
