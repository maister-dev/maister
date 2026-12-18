import "server-only";
import type { TokenActor } from "@/lib/tokens/verify";
import type { ActivityFeedRow, ActivityFeedKind } from "./activity-feed";

import { eq, isNotNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  activityVersion,
  getActivityFeedPage,
  isActivityFeedKind,
} from "./activity-feed";
import { getVisibleProjectIds } from "./visible-projects";

import { privateJson, privateErrorResponse } from "@/lib/api/private-json";
import { subscribeAttentionWake } from "@/lib/attention/stream-wake";
import { isPasswordChangeEnforced } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { projectTokens, users } from "@/lib/db/schema";
import { contentDigest } from "@/lib/evaluations/digest";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";
import { tokenHasScope } from "@/lib/tokens/scopes";
import {
  issueCursor,
  readCursor,
  resyncRequired,
  snapshotRetention,
} from "@/lib/tokens/snapshot-cursor";
import { classifyPublicCredential } from "@/lib/tokens/verify";

const cursor = z.string().min(1).max(2048);
const filters = z.strictObject({
  projectId: z.string().min(1).max(256).optional(),
  kind: z.string().refine(isActivityFeedKind).optional(),
});
const query = filters.extend({
  pagination: z.literal("snapshot"),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  cursor: cursor.optional(),
  resumeCursor: cursor.optional(),
  waitMs: z.coerce.number().int().min(1).max(25000).optional(),
});

type Selection = z.infer<typeof filters>;
type RequestPage = z.infer<typeof query>;
type Reader = { tokenId: string; owner: string };
type State = { version: string; scope: object; projects: string[] };
const invalid = () =>
  privateJson(
    { code: "CONFIG", message: "Invalid activity snapshot request" },
    422,
  );

async function inspectFeed(
  reader: Reader,
  filter: Selection,
  page?: RequestPage,
) {
  return getDb().transaction(
    async (tx) => {
      const [token] = await tx
        .select()
        .from(projectTokens)
        .where(eq(projectTokens.id, reader.tokenId));
      const [user] = await tx
        .select({
          id: users.id,
          role: users.role,
          accountStatus: users.accountStatus,
          mustChangePassword: users.mustChangePassword,
          hasLocalPassword: isNotNull(users.passwordHash).mapWith(Boolean),
        })
        .from(users)
        .where(eq(users.id, reader.owner));

      if (
        !user ||
        user.accountStatus !== "active" ||
        isPasswordChangeEnforced(user) ||
        !token ||
        token.revoked_at ||
        (token.expires_at && token.expires_at <= new Date()) ||
        classifyPublicCredential(token) !== "P" ||
        token.owner_user_id !== reader.owner ||
        !tokenHasScope(token.scopes, "activity:read")
      )
        return null;
      const visible = await getVisibleProjectIds(user.id, user.role, tx);
      const projects = visible
        .filter((id) => !filter.projectId || id === filter.projectId)
        .sort();
      const kind = (filter.kind ?? null) as ActivityFeedKind | null;
      const scope = {
        reader,
        role: user.role,
        grants: token.scopes,
        projects: contentDigest(projects),
        project: filter.projectId ?? null,
        kind,
      };
      const version = await activityVersion(tx, user, projects, kind);
      const state = { scope, version, projects };

      if (!page) return { state };
      const binding = { scope, limit: page.limit };
      const prior = page.cursor
        ? readCursor("activity", binding, page.cursor)
        : null;

      if (page.cursor && (!prior || prior.version !== version))
        return { state };
      const loaded = await getActivityFeedPage(
        user,
        { kind, projectId: page.projectId, limit: page.limit },
        prior?.anchor || undefined,
        tx,
      );

      if (loaded.pageExpired) return { state };
      const expiresAt = prior?.expiresAt ?? Date.now() + snapshotRetention;
      const result = {
        snapshot: issueCursor("activity", binding, {
          version,
          expiresAt,
          anchor: "",
        }),
        resumeCursor: issueCursor("resume", scope, {
          version,
          expiresAt,
          anchor: "",
        }),
        ...(loaded.nextCursor
          ? {
              nextCursor: issueCursor("activity", binding, {
                version,
                expiresAt,
                anchor: loaded.nextCursor,
              }),
            }
          : {}),
        rows: loaded.rows,
        hasMore: loaded.hasMore,
      };

      return { state, result };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

// Register before reading. Wakes arriving during a read are coalesced but
// remain observable by the next wait. Every read uses fresh authority.
async function watch(reader: Reader, signal: AbortSignal) {
  let pending = false;
  let lost = false;
  let wake: (() => void) | undefined;

  function notify() {
    pending = true;
    wake?.();
  }
  const subscription = await subscribeAttentionWake(
    reader.owner,
    notify,
    () => {
      lost = true;
      notify();
    },
    signal,
  );

  signal.addEventListener("abort", notify, { once: true });

  return {
    closed: () => lost || signal.aborted,
    generation: subscription.scopeVersion,
    projects: subscription.setProjects,
    wait: async (ms: number) => {
      if (!pending && !signal.aborted && !lost)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, ms);

          function done() {
            clearTimeout(timer);
            wake = undefined;
            resolve();
          }
          wake = done;
        });
      pending = false;
    },
    release: async () => {
      signal.removeEventListener("abort", notify);
      wake?.();
      await subscription.release();
    },
  };
}

export async function activitySnapshot(
  req: Request,
  actor: TokenActor,
  project: (row: ActivityFeedRow) => unknown,
) {
  const params = new URL(req.url).searchParams;
  const parsed = query.safeParse(Object.fromEntries(params));

  if (!parsed.success || new Set(params.keys()).size !== params.size)
    return invalid();
  if (actor.publicCredential !== "P" || !actor.ownerUserId)
    return privateJson(
      { code: "UNAUTHORIZED", message: "Personal token required" },
      403,
    );
  const page = parsed.data;

  if ((page.cursor && page.resumeCursor) || (page.waitMs && !page.resumeCursor))
    return invalid();
  const reader = { tokenId: actor.tokenId, owner: actor.ownerUserId };
  const until = Date.now() + (page.waitMs ?? 0);
  const listener = page.waitMs ? await watch(reader, req.signal) : null;

  try {
    for (;;) {
      const generation = listener?.generation();
      const current = await inspectFeed(reader, page, page);

      if (listener && generation !== listener.generation()) {
        if (listener.closed() || Date.now() >= until) return resyncRequired();
        continue;
      }

      if (!current?.result || listener?.closed()) return resyncRequired();
      const { state, result } = current;
      const prior = page.resumeCursor
        ? readCursor("resume", state.scope, page.resumeCursor)
        : null;

      if (page.resumeCursor && !prior) return resyncRequired();
      const changed = prior?.version !== state.version;

      if (!listener || changed || Date.now() >= until)
        return privateJson({
          ...result,
          rows: result.rows.map(project),
          ...(prior ? { changed } : {}),
        });
      listener.projects(state.projects, generation!);
      await listener.wait(Math.max(0, until - Date.now()));
    }
  } finally {
    await listener?.release();
  }
}

function frame(state: State) {
  const { scope, version } = state;
  const cursor = issueCursor("resume", scope, {
    version,
    anchor: "",
    expiresAt: Date.now() + snapshotRetention,
  });
  const eventId = contentDigest([scope, version]);

  return { cursor, eventId, type: "changed" };
}

async function stream(request: Request, reader: Reader) {
  const params = new URL(request.url).searchParams;
  const parsed = filters.safeParse(Object.fromEntries(params));

  if (!parsed.success || new Set(params.keys()).size !== params.size)
    return invalid();
  const raw = request.headers.get("last-event-id");

  if (!raw) return resyncRequired();
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, request.signal]);
  const listener = await watch(reader, signal);
  let generation = listener.generation();
  const initial = await inspectFeed(reader, parsed.data).catch(
    async (error) => {
      await listener.release();
      throw error;
    },
  );
  const previous = initial && readCursor("resume", initial.state.scope, raw);

  if (
    !previous ||
    !initial ||
    generation !== listener.generation() ||
    listener.closed()
  ) {
    await listener.release();

    return resyncRequired();
  }
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      let state = initial.state;
      let version = previous.version;
      let expires = previous.expiresAt;

      try {
        controller.enqueue(encoder.encode(": ready\n\n"));
        let heartbeat = Date.now() + 15000;

        while (!listener.closed() && Date.now() < expires) {
          if (generation !== listener.generation()) break;
          if (Date.now() >= heartbeat) {
            controller.enqueue(encoder.encode(": keep-alive\n\n"));
            heartbeat = Date.now() + 15000;
          }
          if (state.version !== version) {
            const data = frame(state);

            controller.enqueue(
              encoder.encode(
                "id: " +
                  data.cursor +
                  "\ndata: " +
                  JSON.stringify(data) +
                  "\n\n",
              ),
            );
            version = state.version;
            expires = Date.now() + snapshotRetention;
          }
          listener.projects(state.projects, generation);
          await listener.wait(
            Math.max(0, Math.min(heartbeat, expires) - Date.now()),
          );
          if (listener.closed() || controller.desiredSize === null) break;
          generation = listener.generation();
          const next = await inspectFeed(reader, parsed.data);

          if (
            !next ||
            generation !== listener.generation() ||
            contentDigest(next.state.scope) !==
              contentDigest(initial.state.scope)
          )
            break;
          state = next.state;
        }
        if (controller.desiredSize !== null) controller.close();
      } catch (error) {
        if (!signal.aborted) controller.error(error);
      } finally {
        await listener.release();
      }
    },
    cancel() {
      abort.abort();
    },
  });

  return new NextResponse(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "private, no-store",
      "X-Accel-Buffering": "no",
      Vary: "Authorization",
    },
  });
}

export function externalActivityStream(request: Request) {
  const endpoint = "GET /api/v1/ext/activity/stream";

  return handleOwnedExt(
    request,
    {
      endpoint,
      method: "GET",
      scopeLabel: "activity:read",
      publicCredentials: ["P"],
    },
    async ({ actor }) => {
      if (!actor.ownerUserId) return resyncRequired();

      return stream(request, {
        tokenId: actor.tokenId,
        owner: actor.ownerUserId,
      });
    },
    (error) => privateErrorResponse(error, endpoint),
  );
}
