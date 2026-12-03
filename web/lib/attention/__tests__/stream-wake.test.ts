import { EventEmitter, getEventListeners } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import { subscribeAttentionWake } from "@/lib/attention/stream-wake";

const db = vi.hoisted(() => ({
  createDbNotificationClient: vi.fn(),
  registerDbShutdown: vi.fn<(close: () => Promise<void>) => () => void>(),
}));

vi.mock("@/lib/db/client", () => db);

function notificationClient() {
  const events = new EventEmitter();
  const client = Object.assign(events, {
    connect: vi.fn(async () => {}),
    query: vi.fn(async (_text: string) => {}),
    end: vi.fn(async () => {}),
    publish(hint: object, channel = "maister_attention_wake") {
      events.emit("notification", {
        channel,
        payload: JSON.stringify(hint),
      });
    },
  });

  db.createDbNotificationClient.mockReturnValueOnce(client);
  db.registerDbShutdown.mockReturnValue(() => {});

  return client;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("shared attention LISTEN lifecycle", () => {
  it("routes registered scopes and keeps a new grant visible during an older scope read", async () => {
    const client = notificationClient();
    const first = vi.fn();
    const second = vi.fn();
    const [a, b] = await Promise.all([
      subscribeAttentionWake("one", first, vi.fn()),
      subscribeAttentionWake("two", second, vi.fn()),
    ]);

    try {
      a.setProjects(["old"], a.scopeVersion());
      b.setProjects(["other"], b.scopeVersion());
      expect(client.query.mock.calls).toEqual([
        [
          "LISTEN maister_attention_wake; LISTEN maister_attention_activity_scope",
        ],
      ]);
      client.publish({ kind: "owner", userId: "one" });
      client.publish({ kind: "activity", projectId: "other" });
      client.publish(
        { kind: "project_activity", projectId: "other" },
        "maister_attention_activity_scope",
      );
      expect(first.mock.calls).toEqual([[{ kind: "owner", userId: "one" }]]);
      expect(second.mock.calls).toEqual([
        [{ kind: "project_activity", projectId: "other" }],
      ]);
      const stale = a.scopeVersion();

      client.publish({ kind: "authority", userId: "one" });
      a.setProjects(["old"], stale);
      client.publish(
        { kind: "activity", projectId: "new" },
        "maister_attention_activity_scope",
      );
      expect(first).toHaveBeenLastCalledWith({
        kind: "activity",
        projectId: "new",
      });
      a.setProjects(["new"], a.scopeVersion());
      first.mockClear();
      client.publish(
        { kind: "activity", projectId: "old" },
        "maister_attention_activity_scope",
      );
      expect(first).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledTimes(1);
    } finally {
      await Promise.all([a.release(), b.release()]);
    }
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  it("rejects a lost LISTEN handshake and opens the replacement only after the old socket closes", async () => {
    const first = notificationClient();
    const listen = Promise.withResolvers<void>();
    const end = Promise.withResolvers<void>();

    first.query.mockImplementationOnce(() => listen.promise);
    first.end.mockImplementationOnce(() => end.promise);
    const signal = new AbortController().signal;
    const lost = vi.fn();
    const old = subscribeAttentionWake("one", vi.fn(), lost, signal);

    await vi.waitFor(() => expect(first.query).toHaveBeenCalledOnce());
    const rejected = expect(old).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
    });

    first.emit("end");
    // Even an apparent success from the superseded startup cannot reinstate it.
    listen.resolve();
    await rejected;
    expect(lost).toHaveBeenCalledOnce();
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    const next = notificationClient();
    const replacementLost = vi.fn();
    const replacement = subscribeAttentionWake("two", vi.fn(), replacementLost);

    expect(db.createDbNotificationClient).toHaveBeenCalledTimes(1);
    end.resolve();
    const subscription = await replacement;

    try {
      expect(next.query).toHaveBeenCalledWith(
        "LISTEN maister_attention_wake; LISTEN maister_attention_activity_scope",
      );
      expect(first.end).toHaveBeenCalledOnce();
      const shutdown = db.registerDbShutdown.mock.lastCall?.[0];

      if (!shutdown)
        throw new Error("shared listener missed database shutdown");
      await shutdown();
      expect(replacementLost).toHaveBeenCalledOnce();
      expect(next.end).toHaveBeenCalledOnce();
    } finally {
      await subscription.release();
    }
  });

  it("cancels one reader while another is waiting for the same socket", async () => {
    const client = notificationClient();
    const listen = Promise.withResolvers<void>();

    client.query.mockImplementationOnce(() => listen.promise);
    const abort = new AbortController();
    const first = subscribeAttentionWake(
      "first",
      vi.fn(),
      vi.fn(),
      abort.signal,
    );
    const second = subscribeAttentionWake("second", vi.fn(), vi.fn());

    await vi.waitFor(() => expect(client.query).toHaveBeenCalledOnce());
    abort.abort();
    await expect(first).rejects.toBe(abort.signal.reason);
    expect(client.end).not.toHaveBeenCalled();
    listen.resolve();
    const remaining = await second;

    await remaining.release();
    expect(client.end).toHaveBeenCalledOnce();
  });

  it("releases an interrupted startup even if pg never settles its connect promise", async () => {
    const client = notificationClient();
    const connect = Promise.withResolvers<void>();

    client.connect.mockImplementationOnce(() => connect.promise);
    const abort = new AbortController();
    const lost = vi.fn();
    const joining = subscribeAttentionWake(
      "reader",
      vi.fn(),
      lost,
      abort.signal,
    );

    await vi.waitFor(() => expect(client.connect).toHaveBeenCalledOnce());
    abort.abort();
    await expect(joining).rejects.toBeDefined();
    expect(client.query).not.toHaveBeenCalled();
    expect(client.end).toHaveBeenCalledOnce();
    expect(lost).not.toHaveBeenCalled();
    expect(getEventListeners(abort.signal, "abort")).toHaveLength(0);
    connect.resolve();
  });
});
