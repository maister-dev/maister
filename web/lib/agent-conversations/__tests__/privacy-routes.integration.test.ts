import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { LoggerOptions } from "pino";

import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

import { POST as abandon } from "@/app/api/runs/[runId]/abandon/route";
import { POST as activity } from "@/app/api/runs/[runId]/activity/route";
import { POST as archive } from "@/app/api/runs/[runId]/archive/route";
import { GET as representation } from "@/app/api/runs/[runId]/artifacts/[artifactId]/representation/route";
import { GET as artifacts } from "@/app/api/runs/[runId]/artifacts/route";
import { GET as attachments } from "@/app/api/runs/[runId]/attachments/route";
import { GET as autoPromotion } from "@/app/api/runs/[runId]/auto-promotion/route";
import { POST as respond } from "@/app/api/runs/[runId]/hitl/[hitlRequestId]/respond/route";
import { GET as livePreviews } from "@/app/api/runs/[runId]/live-previews/route";
import { POST as recover } from "@/app/api/runs/[runId]/recover/route";
import { GET as review } from "@/app/api/runs/[runId]/review-comments/route";
import { POST as returnRun } from "@/app/api/runs/[runId]/return/route";
import { POST as returnPreview } from "@/app/api/runs/[runId]/return-preview/route";
import { GET as stream } from "@/app/api/runs/[runId]/stream/route";
import { GET as transcript } from "@/app/api/runs/[runId]/transcript/route";
import { requireActiveSession } from "@/lib/authz";
import { getRunDetail } from "@/lib/queries/run";
import { loadRunDetailLayoutData } from "@/lib/queries/run-detail/run-detail-loader";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";
import { loadLifecycleContext } from "@/lib/workbench-lifecycle/context";
import { insertActivePrincipal } from "@/test-support/active-principal";
import { addProjectMember } from "@/test-support/librarian-seed";
import {
  commitConversationWrite,
  conversationFixture,
  writePair,
} from "@/test-support/project-agent-conversation";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

const logs = vi.hoisted((): string[] => []);
let database: StartedPostgresTestDb;
let actorId: string;

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => database.db,
}));

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: actorId, authProvider: "credentials" } }),
}));

vi.mock("pino", async (original) => {
  const pino = await original<typeof import("pino")>();

  return {
    ...pino,
    default: (options: LoggerOptions) =>
      pino.default(
        { ...options, level: "debug" },
        { write: (entry) => logs.push(entry) },
      ),
  };
});

function routes(runId: string) {
  const artifactId = randomUUID();
  const hitlRequestId = randomUUID();
  const context = {
    params: Promise.resolve({ runId, artifactId, hitlRequestId }),
  };
  const base = `http://localhost/api/runs/${runId}/`;
  const get = (path: string) => new NextRequest(base + path);
  const post = (path: string, body: object = {}) =>
    new NextRequest(base + path, {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify(body),
    });

  return {
    stream: () => stream(get("stream?replay=1"), context),
    transcript: () => transcript(get("transcript"), context),
    artifacts: () => artifacts(get("artifacts"), context),
    representation: () =>
      representation(get(`artifacts/${artifactId}/representation`), context),
    attachments: () => attachments(get("attachments"), context),
    livePreviews: () => livePreviews(get("live-previews"), context),
    review: () => review(get("review-comments"), context),
    autoPromotion: () => autoPromotion(get("auto-promotion"), context),
    recover: () => recover(post("recover"), context),
    respond: () =>
      respond(
        post(`hitl/${hitlRequestId}/respond`, { response: "no" }),
        context,
      ),
    activity: () => activity(post("activity"), context),
    archive: () => archive(post("archive"), context),
    returnPreview: () => returnPreview(post("return-preview"), context),
    return: () =>
      returnRun(
        post("return", {
          expectedPreviewDigest: "a".repeat(64),
          expectedTaskRevision: 1,
          expectedTargetRevision: 1,
        }),
        context,
      ),
    abandon: () => abandon(post("abandon"), context),
  };
}

async function refusal(response: Response) {
  const type = response.headers.get("content-type");

  if (type?.startsWith("text/event-stream")) {
    await response.body?.cancel();
    throw new Error("Private Run opened a shared event stream");
  }

  return { status: response.status, type, body: await response.text() };
}

it("IT-EDGE-PAC-01 refuses private IDs like missing IDs across shared Run RSC, reads and actions", async () => {
  await withSelectedHostCase(
    "private_run_routes",
    async ({ database: pg, root }) => {
      database = pg;
      vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "true");
      vi.stubEnv("AUTH_URL", "http://localhost");
      const { db, pool } = pg;
      const fixture = await conversationFixture(pg, root);
      const { runId, userId, projectId, conversationId, sessionId } = fixture;
      const member = await insertActivePrincipal(db, { role: "member" });
      const admin = await insertActivePrincipal(db, { role: "admin" });
      const shared = randomUUID();

      await addProjectMember(db, {
        projectId,
        userId: member.id,
        role: "member",
      });
      await pool.query(
        `INSERT INTO runs
      (id,project_id,run_kind,status,flow_version,flow_revision,started_at,
       isolation_capture_version,isolation_decisions)
      VALUES ($1,$2,'flow','Running','v1','manual',now(),1,$3)`,
        [shared, projectId, fixture.capture],
      );
      const probes = routes(runId);
      const expected = new Map<string, Awaited<ReturnType<typeof refusal>>>();

      actorId = userId;
      for (const [surface, request] of Object.entries(probes)) {
        const result = await refusal(await request());

        if (surface.startsWith("return")) {
          expect(result.status, surface).toBe(403);
          expect(JSON.parse(result.body), surface).toEqual({
            code: "UNAUTHORIZED",
            message: "Run unavailable for corrections",
          });
        } else {
          expect(result.status, surface + " " + result.body).toBe(
            surface === "livePreviews" ? 409 : 404,
          );
        }
        expected.set(surface, result);
      }
      await commitConversationWrite(pg, (client) => writePair(client, fixture));
      const state = async () =>
        (
          await pool.query(
            `
      SELECT to_jsonb(r) AS execution, to_jsonb(t) AS turn,
        (SELECT count(*) FROM task_launch_intents) AS intents,
        (SELECT count(*) FROM actor_identities) AS actors
      FROM runs r JOIN project_agent_conversation_turns t ON t.run_id = r.id WHERE r.id=$1`,
            [runId],
          )
        ).rows;
      const before = await state();

      logs.length = 0;
      expect(await getRunDetail(runId)).toBeNull();
      await expect(loadLifecycleContext(runId)).rejects.toMatchObject({
        details: { reason: "run_unavailable" },
      });
      for (actorId of [userId, member.id, admin.id]) {
        const actor = await requireActiveSession();

        expect(actor.id).toBe(actorId);
        expect(await loadRunDetailLayoutData(actor, runId, db)).toEqual({
          kind: "not_found",
        });
        await expect(
          authorizeRunMediaReader(runId, actorId)(db),
        ).rejects.toMatchObject({
          details: { reason: "resource_unavailable" },
        });
        for (const [surface, request] of Object.entries(probes)) {
          expect
            .soft(await refusal(await request()), surface)
            .toEqual(expected.get(surface));
        }
      }
      expect(await state()).toEqual(before);
      for (const id of [runId, conversationId, sessionId]) {
        expect(logs.filter((entry) => entry.includes(id))).toEqual([]);
      }
      expect(await getRunDetail(shared)).toMatchObject({ runId: shared });
      expect((await routes(shared).artifacts()).status).toBe(200);
    },
  );
}, 180_000);
