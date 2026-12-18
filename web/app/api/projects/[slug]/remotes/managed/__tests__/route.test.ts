import { beforeEach, describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";
import { getProjectRole, requireActiveSession } from "@/lib/authz";
import {
  previewManagedSource,
  readManagedRemote,
} from "@/lib/execution-host/managed-remotes";
import {
  queueManagedRemote,
  queueProjectFetch,
  readProjectStatus,
} from "@/lib/execution-host/project-operations";
import { reconcileProjectOperation } from "@/lib/execution-host/project-operation-recovery";
import { replaceProjectSource } from "@/lib/execution-host/replace-project-source";

const dbState = vi.hoisted(() => ({
  projects: [] as Array<{ id: string; slug: string; archivedAt: Date | null }>,
  lastQueriedSlug: null as string | null,
}));

const fakeDb = {
  select: () => ({
    from: () => ({
      where: () => ({
        limit: async () =>
          dbState.projects.filter((project) => project.archivedAt === null),
      }),
    }),
  }),
};

vi.mock("@/lib/db/client", () => ({
  getDb: () => fakeDb,
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();
  return {
    ...actual,
    requireActiveSession: vi.fn(),
    getProjectRole: vi.fn(),
  };
});

vi.mock("@/lib/execution-host/managed-remotes", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/execution-host/managed-remotes")>();
  return {
    ...actual,
    readManagedRemote: vi.fn(),
    previewManagedSource: vi.fn(),
  };
});

vi.mock("@/lib/execution-host/project-operations", () => ({
  queueProjectFetch: vi.fn(),
  queueManagedRemote: vi.fn(),
  readProjectStatus: vi.fn(),
}));

vi.mock("@/lib/execution-host/project-operation-recovery", () => ({
  reconcileProjectOperation: vi.fn(async () => undefined),
}));

vi.mock("@/lib/execution-host/replace-project-source", () => ({
  replaceProjectSource: vi.fn(),
}));

import { GET, PATCH, POST } from "../route";

const ORIGIN = "https://maister.example.test";
const SAME_ORIGIN_HEADERS = {
  origin: ORIGIN,
  host: "maister.example.test",
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
};

function makeRequest(
  method: "GET" | "POST" | "PATCH",
  slug: string,
  options?: { query?: string; body?: string; headers?: Record<string, string> },
) {
  const query = options?.query ?? "";
  return new Request(`${ORIGIN}/api/projects/${slug}/remotes/managed${query}`, {
    method,
    headers: {
      ...(method === "GET"
        ? { host: "maister.example.test" }
        : SAME_ORIGIN_HEADERS),
      ...options?.headers,
    },
    ...(options?.body !== undefined ? { body: options.body } : {}),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  dbState.projects = [
    { id: "project-1", slug: "alpha-project", archivedAt: null },
  ];
  vi.mocked(requireActiveSession).mockResolvedValue({
    id: "user-admin",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  } as never);
  vi.mocked(getProjectRole).mockResolvedValue("owner");
  vi.mocked(readManagedRemote).mockResolvedValue({ action: "inspect" } as never);
  vi.mocked(previewManagedSource).mockResolvedValue({ hostId: "host-1" } as never);
  vi.mocked(queueProjectFetch).mockResolvedValue("op-1");
  vi.mocked(queueManagedRemote).mockResolvedValue("op-2");
  vi.mocked(replaceProjectSource).mockResolvedValue("op-3");
  vi.mocked(readProjectStatus).mockResolvedValue({
    id: "op-1",
    state: "queued",
    purpose: "remote_mutation",
    acceptedAt: null,
    completedAt: null,
    appliedAt: null,
    retiredAt: null,
    errorReason: null,
  } as never);
});

describe("/api/projects/[slug]/remotes/managed", () => {
  it("returns identical 404 without slug echo for unknown and invisible projects before query or body validation", async () => {
    const missingSlug = "does-not-exist-secret";
    const privateSlug = "alpha-project";

    // Missing project
    dbState.projects = [];
    const getMissing = await GET(
      makeRequest("GET", missingSlug, { query: "?bad=1&extra=2" }),
      { params: Promise.resolve({ slug: missingSlug }) },
    );
    const postMissing = await POST(
      makeRequest("POST", missingSlug, {
        body: JSON.stringify({ pad: "x".repeat(70_000) }),
      }),
      { params: Promise.resolve({ slug: missingSlug }) },
    );
    const patchMissing = await PATCH(
      makeRequest("PATCH", missingSlug, { body: "{not-json" }),
      { params: Promise.resolve({ slug: missingSlug }) },
    );

    // Existing project, but authenticated user is not a member
    dbState.projects = [
      { id: "project-1", slug: privateSlug, archivedAt: null },
    ];
    vi.mocked(getProjectRole).mockResolvedValue(null);

    const getInvisible = await GET(
      makeRequest("GET", privateSlug, { query: "?bad=1&extra=2" }),
      { params: Promise.resolve({ slug: privateSlug }) },
    );
    const postInvisible = await POST(
      makeRequest("POST", privateSlug, {
        body: JSON.stringify({ pad: "x".repeat(70_000) }),
      }),
      { params: Promise.resolve({ slug: privateSlug }) },
    );
    const patchInvisible = await PATCH(
      makeRequest("PATCH", privateSlug, { body: "{not-json" }),
      { params: Promise.resolve({ slug: privateSlug }) },
    );

    const missingBody = await getMissing.json();
    const invisibleBody = await getInvisible.json();

    expect(getMissing.status).toBe(404);
    expect(postMissing.status).toBe(404);
    expect(patchMissing.status).toBe(404);
    expect(getInvisible.status).toBe(404);
    expect(postInvisible.status).toBe(404);
    expect(patchInvisible.status).toBe(404);

    expect(missingBody).toEqual(invisibleBody);
    expect(missingBody).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "project_not_found" },
    });
    expect(JSON.stringify(missingBody)).not.toContain(missingSlug);
    expect(JSON.stringify(invisibleBody)).not.toContain(privateSlug);
    expect(await postMissing.json()).toEqual(missingBody);
    expect(await postInvisible.json()).toEqual(missingBody);
    expect(await patchMissing.json()).toEqual(missingBody);
    expect(await patchInvisible.json()).toEqual(missingBody);
  });

  it("returns 403 for a project member lacking editSettings before query or body validation", async () => {
    vi.mocked(getProjectRole).mockResolvedValue("member");
    const ctx = { params: Promise.resolve({ slug: "alpha-project" }) };

    const getRes = await GET(
      makeRequest("GET", "alpha-project", { query: "" }),
      ctx,
    );
    const postRes = await POST(
      makeRequest("POST", "alpha-project", { body: JSON.stringify({}) }),
      ctx,
    );
    const patchRes = await PATCH(
      makeRequest("PATCH", "alpha-project", {
        body: JSON.stringify({ pad: "x".repeat(70_000) }),
      }),
      ctx,
    );

    expect(getRes.status).toBe(403);
    expect(postRes.status).toBe(403);
    expect(patchRes.status).toBe(403);
    expect(replaceProjectSource).not.toHaveBeenCalled();
    expect(queueProjectFetch).not.toHaveBeenCalled();
  });

  it("returns 400 invalid_project_request on POST with malformed decision body", async () => {
    const res = await POST(
      makeRequest("POST", "alpha-project", {
        body: JSON.stringify({ hostId: "host-1", change: { action: "bogus" } }),
      }),
      { params: Promise.resolve({ slug: "alpha-project" }) },
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "CONFIG",
      details: { reason: "invalid_project_request" },
    });
  });

  it("returns 413 json_body_too_large on POST and PATCH when body exceeds 64 KiB", async () => {
    const oversized = JSON.stringify({ padding: "a".repeat(66_000) });
    const ctx = { params: Promise.resolve({ slug: "alpha-project" }) };

    const postRes = await POST(
      makeRequest("POST", "alpha-project", { body: oversized }),
      ctx,
    );
    const patchRes = await PATCH(
      makeRequest("PATCH", "alpha-project", { body: oversized }),
      ctx,
    );

    expect(postRes.status).toBe(413);
    expect(await postRes.json()).toMatchObject({
      code: "CONFIG",
      details: { reason: "json_body_too_large" },
    });
    expect(patchRes.status).toBe(413);
    expect(await patchRes.json()).toMatchObject({
      code: "CONFIG",
      details: { reason: "json_body_too_large" },
    });
  });

  it("maps source_not_visible from replaceProjectSource to 404 on PATCH", async () => {
    vi.mocked(replaceProjectSource).mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "Registration intent is not visible", {
        details: { reason: "source_not_visible" },
      }),
    );

    const res = await PATCH(
      makeRequest("PATCH", "alpha-project", {
        body: JSON.stringify({ intentId: "intent-missing" }),
      }),
      { params: Promise.resolve({ slug: "alpha-project" }) },
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "source_not_visible" },
    });
  });

  it("accepts a valid managed acquire POST from an authorized project admin with 202", async () => {
    const res = await POST(
      makeRequest("POST", "alpha-project", {
        body: JSON.stringify({
          hostId: "host-1",
          decisionId: "11111111-1111-4111-8111-111111111111",
          grantRevision: "1",
          sourceRevision: "1",
          branch: "refs/heads/main",
          checkoutGeneration: 0,
          change: {
            action: "acquire",
            expectedHead: "a".repeat(40),
          },
        }),
      }),
      { params: Promise.resolve({ slug: "alpha-project" }) },
    );

    expect(res.status).toBe(202);
    expect(queueProjectFetch).toHaveBeenCalledTimes(1);
    expect(reconcileProjectOperation).toHaveBeenCalledWith(fakeDb, "op-1");
  });
});
