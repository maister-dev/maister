import "server-only";

import type { Client, Notification } from "pg";

import pino from "pino";
import { z } from "zod";

import {
  createDbNotificationClient,
  registerDbShutdown,
} from "@/lib/db/client";

const log = pino({ name: "librarian.stream-wake" });
const notification = z.union([
  z.strictObject({
    kind: z.enum(["conversation", "work", "access"]),
    ownerId: z.string().min(1),
  }),
  z.strictObject({ kind: z.enum(["settings", "reauth"]) }),
  z.strictObject({ kind: z.literal("project"), projectId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("runner"), runnerId: z.string().min(1) }),
]);

type Hint = z.infer<typeof notification>;
type AdminHint = Extract<Hint, { kind: "project" | "runner" }>;
export type LibrarianWake = Exclude<Hint["kind"], "reauth" | AdminHint["kind"]>;
type Subscriber = { wake: (kind: LibrarianWake) => void; lost: () => void };
type Listener = { client: Client; close: () => Promise<void> };
type Hub = {
  listener: Listener | null;
  starting: Promise<void> | null;
  owners: Map<string, Set<Subscriber>>;
};
const runtime = globalThis as typeof globalThis & {
  maisterLibrarianWake?: Hub;
};
const hub: Hub = (runtime.maisterLibrarianWake ??= {
  listener: null,
  starting: null,
  owners: new Map(),
});

function disconnectSubscribers(): void {
  for (const subscribers of hub.owners.values())
    for (const subscriber of subscribers) subscriber.lost();
}

function deliverSettings(): void {
  for (const subscribers of hub.owners.values())
    for (const subscriber of subscribers) subscriber.wake("settings");
}

function receive(
  row: Notification,
  routeAdmin: (hint: AdminHint) => void,
): void {
  if (row.channel !== "maister_librarian_wake") return;
  try {
    const hint = notification.parse(JSON.parse(row.payload ?? ""));

    if (hint.kind === "reauth") {
      disconnectSubscribers();
    } else if ("ownerId" in hint) {
      for (const subscriber of hub.owners.get(hint.ownerId) ?? [])
        subscriber.wake(hint.kind);
    } else if (hint.kind === "project" || hint.kind === "runner")
      routeAdmin(hint);
    else deliverSettings();
  } catch (err) {
    log.warn({ err }, "invalid Librarian wake; reconnecting subscribers");
    disconnectSubscribers();
  }
}

/** A project edit can commit after a new grant, or a runner edit after its selection.
 * Resolve the audience after commit on the shared connection, once per batch. */
function adminRouter(
  client: Client,
  interrupt: (err?: Error) => void,
): (hint: AdminHint) => void {
  const projects = new Set<string>();
  const runners = new Set<string>();
  let routing = false;
  const active = (): boolean => hub.listener?.client === client;
  const drain = async (): Promise<void> => {
    try {
      while (active() && (projects.size || runners.size)) {
        const projectIds = [...projects];
        const runnerIds = [...runners];

        projects.clear();
        runners.clear();
        if (projectIds.length) {
          const { rows } = await client.query<{ id: string }>(
            `SELECT u.id FROM users u WHERE u.id = ANY($1::text[])
             AND (u.role = 'admin' OR EXISTS (SELECT 1 FROM project_members m
                    WHERE m.user_id = u.id AND m.project_id = ANY($2::text[])))`,
            [[...hub.owners.keys()], projectIds],
          );

          if (!active()) return;
          for (const { id } of rows)
            for (const subscriber of hub.owners.get(id) ?? [])
              subscriber.wake("access");
        }
        if (active() && runnerIds.length) {
          const result = await client.query(
            "SELECT 1 FROM platform_runtime_settings WHERE id = 'singleton' AND librarian_runner_id = ANY($1::text[])",
            [runnerIds],
          );

          if (active() && result.rowCount) deliverSettings();
        }
      }
    } catch (err) {
      interrupt(err instanceof Error ? err : new Error(String(err)));
    } finally {
      routing = false;
    }
  };

  return (hint) => {
    if (hint.kind === "project") projects.add(hint.projectId);
    else runners.add(hint.runnerId);
    if (projects.size + runners.size > 256) {
      interrupt(new Error("Librarian administrative wake backlog exceeded"));

      return;
    }
    if (routing) return;
    routing = true;
    queueMicrotask(() => {
      void drain();
    });
  };
}

async function startListener(): Promise<void> {
  const client = createDbNotificationClient("maister-librarian-stream");
  let unregister: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing) return closing;
    if (hub.listener?.client !== client) return Promise.resolve();
    hub.listener = null;
    unregister?.();
    closing = client.end();

    return closing;
  };
  const interrupt = (err?: Error): void => {
    if (hub.listener?.client !== client) return;
    log.warn({ err }, "Librarian notification listener disconnected");
    disconnectSubscribers();
    void close().catch((err: unknown) =>
      log.error({ err }, "Librarian listener close failed"),
    );
  };

  const routeAdmin = adminRouter(client, interrupt);

  client.on("notification", (row) => {
    if (hub.listener?.client === client) receive(row, routeAdmin);
  });
  client.on("error", interrupt);
  client.on("end", interrupt);
  try {
    await client.connect();
    await client.query("LISTEN maister_librarian_wake");
    hub.listener = { client, close };
    unregister = registerDbShutdown(async () => {
      disconnectSubscribers();
      await close();
    });
  } catch (err) {
    await client.end();
    throw err;
  }
}

/** A separate autocommit connection per process, shared across signed-in readers. */
export async function subscribeLibrarianWake(
  ownerId: string,
  wake: Subscriber["wake"],
  lost: Subscriber["lost"],
): Promise<() => Promise<void>> {
  const subscriber = { wake, lost };
  const subscribers = hub.owners.get(ownerId) ?? new Set<Subscriber>();

  subscribers.add(subscriber);
  hub.owners.set(ownerId, subscribers);
  const release = async (): Promise<void> => {
    if (!subscribers.delete(subscriber)) return;
    if (!subscribers.size) hub.owners.delete(ownerId);
    if (!hub.owners.size) await hub.listener?.close();
  };

  try {
    if (!hub.listener) {
      hub.starting ??= startListener().finally(() => {
        hub.starting = null;
      });
      await hub.starting;
    }

    return release;
  } catch (err) {
    await release();
    throw err;
  }
}
