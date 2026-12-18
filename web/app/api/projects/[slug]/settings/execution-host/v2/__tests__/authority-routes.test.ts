import { beforeEach, describe, expect, it, vi } from "vitest";

import { getProjectRole, requireActiveSession } from "@/lib/authz";
import {
  changeProjectBinding,
  getProjectBindingSettings,
} from "@/lib/execution-host/project-bindings";
import {
  readProjectStatus,
  retryProjectOperation,
} from "@/lib/execution-host/project-operations";
import { reconcileProjectOperation } from "@/lib/execution-host/project-operation-recovery";
import { checkProjectRunner } from "@/lib/execution-host/project-runner-check";

const dbState = vi.hoisted(() => ({
  projects: [] as Array<{ id: string; slug: string; archivedAt: Date | null }>,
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

vi.mock("@/lib/execution-host/project-bindings", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/execution-host/project-bindings")
    >();
  return {
    ...actual,
    getProjectBindingSettings: vi.fn(),
    changeProjectBinding: vi.fn(),
  };
});

vi.mock("@/lib/execution-host/project-operations", () => ({
  readProjectStatus: vi.fn(),
  retryProjectOperation: vi.fn(),
}));

vi.mock("@/lib/execution-host/project-operation-recovery", () => ({
  reconcileProjectOperation: vi.fn(async () => undefined),
}));

vi.mock("@/lib/execution-host/project-runner-check", () => ({
  checkProjectRunner: vi.fn(),
}));

import { GET as getSettings, PATCH as patchSettings } from "../route";
import {
  GET as getOperation,
  POST as postOperation,
} from "../operations/[operationId]/route";
import { POST as postRunnerCheck } from "../runner-checks/route";
import { GET as getStream } from "../stream/route";

const ORIGIN = "https://maister.example.test";
const SAME_ORIGIN_HEADERS = {
  origin: ORIGIN,
  host: "maister.example.test",
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
};
const VALID_OP_ID = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  vi.clearAllMocks();
  dbState.projects = [
    { id: "project-1", slug: "alpha-project", archivedAt: null },
  ];
  vi.mocked(requireActiveSession).mockResolvedValue({
    id: "user-1",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  } as never);
  vi.mocked(getProjectRole).mockResolvedValue("admin");
  vi.mocked(getProjectBindingSettings).mockResolvedValue({
    body: { viewRevision: "a".repeat(64) },
    etag: `"1:${"a".repeat(64)}"`,
  } as never);
  vi.mocked(changeProjectBinding).mockResolvedValue("2");
  vi.mocked(readProjectStatus).mockResolvedValue({
    id: VALID_OP_ID,
    state: "succeeded",
    purpose: "remote_mutation",
    acceptedAt: null,
    completedAt: null,
    appliedAt: null,
    retiredAt: null,
    errorReason: null,
  } as never);
  vi.mocked(retryProjectOperation).mockResolvedValue(VALID_OP_ID);
  vi.mocked(checkProjectRunner).mockResolvedValue({
    kind: "pending",
  } as never);
});

describe("projectBindingRouteAuthority callers", () => {
  it("cloaks unknown and non-member slugs as identical 404 before operationId validation on operations/[operationId]", async () => {
    const missingSlug = "secret-missing-slug";
    const privateSlug = "alpha-project";

    dbState.projects = [];
    const getMissing = await getOperation(
      new Request(
        `${ORIGIN}/api/projects/${missingSlug}/settings/execution-host/v2/operations/not-a-uuid`,
      ),
      { params: Promise.resolve({ slug: missingSlug, operationId: "not-a-uuid" }) },
    );
    const postMissing = await postOperation(
      new Request(
        `${ORIGIN}/api/projects/${missingSlug}/settings/execution-host/v2/operations/not-a-uuid`,
        { method: "POST", headers: SAME_ORIGIN_HEADERS },
      ),
      { params: Promise.resolve({ slug: missingSlug, operationId: "not-a-uuid" }) },
    );

    dbState.projects = [
      { id: "project-1", slug: privateSlug, archivedAt: null },
    ];
    vi.mocked(getProjectRole).mockResolvedValue(null);

    const getInvisible = await getOperation(
      new Request(
        `${ORIGIN}/api/projects/${privateSlug}/settings/execution-host/v2/operations/not-a-uuid`,
      ),
      { params: Promise.resolve({ slug: privateSlug, operationId: "not-a-uuid" }) },
    );
    const postInvisible = await postOperation(
      new Request(
        `${ORIGIN}/api/projects/${privateSlug}/settings/execution-host/v2/operations/not-a-uuid`,
        { method: "POST", headers: SAME_ORIGIN_HEADERS },
      ),
      { params: Promise.resolve({ slug: privateSlug, operationId: "not-a-uuid" }) },
    );

    const missingBody = await getMissing.json();
    expect(getMissing.status).toBe(404);
    expect(postMissing.status).toBe(404);
    expect(getInvisible.status).toBe(404);
    expect(postInvisible.status).toBe(404);
    expect(missingBody).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "project_not_found" },
    });
    expect(JSON.stringify(missingBody)).not.toContain(missingSlug);
    expect(await getInvisible.json()).toEqual(missingBody);
    expect(await postMissing.json()).toEqual(missingBody);
    expect(await postInvisible.json()).toEqual(missingBody);
  });

  it("enforces editSettings 403 before operationId validation on operations/[operationId], and validates UUID for authorized admins", async () => {
    vi.mocked(getProjectRole).mockResolvedValue("viewer");
    const badCtx = {
      params: Promise.resolve({ slug: "alpha-project", operationId: "not-a-uuid" }),
    };

    const memberGet = await getOperation(
      new Request(
        `${ORIGIN}/api/projects/alpha-project/settings/execution-host/v2/operations/not-a-uuid`,
      ),
      badCtx,
    );
    const memberPost = await postOperation(
      new Request(
        `${ORIGIN}/api/projects/alpha-project/settings/execution-host/v2/operations/not-a-uuid`,
        { method: "POST", headers: SAME_ORIGIN_HEADERS },
      ),
      badCtx,
    );

    expect(memberGet.status).toBe(403);
    expect(memberPost.status).toBe(403);
    expect(readProjectStatus).not.toHaveBeenCalled();

    vi.mocked(getProjectRole).mockResolvedValue("admin");
    const adminBadUuid = await getOperation(
      new Request(
        `${ORIGIN}/api/projects/alpha-project/settings/execution-host/v2/operations/not-a-uuid`,
      ),
      badCtx,
    );
    expect(adminBadUuid.status).toBe(400);

    const adminValid = await getOperation(
      new Request(
        `${ORIGIN}/api/projects/alpha-project/settings/execution-host/v2/operations/${VALID_OP_ID}`,
      ),
      { params: Promise.resolve({ slug: "alpha-project", operationId: VALID_OP_ID }) },
    );
    expect(adminValid.status).toBe(200);
    expect(readProjectStatus).toHaveBeenCalledWith(
      fakeDb,
      { projectId: "project-1", actorId: "user-1" },
      VALID_OP_ID,
    );
  });

  it("enforces authorization before body parsing across v2 PATCH, runner-checks POST, and stream/settings GET", async () => {
    vi.mocked(getProjectRole).mockResolvedValue(null);
    const ctx = { params: Promise.resolve({ slug: "alpha-project" }) };

    const getRes = await getSettings(
      new Request(`${ORIGIN}/api/projects/alpha-project/settings/execution-host/v2`),
      ctx,
    );
    const patchRes = await patchSettings(
      new Request(`${ORIGIN}/api/projects/alpha-project/settings/execution-host/v2`, {
        method: "PATCH",
        headers: SAME_ORIGIN_HEADERS,
        body: "{bad-json",
      }),
      ctx,
    );
    const checkRes = await postRunnerCheck(
      new Request(
        `${ORIGIN}/api/projects/alpha-project/settings/execution-host/v2/runner-checks`,
        {
          method: "POST",
          headers: SAME_ORIGIN_HEADERS,
          body: JSON.stringify({ pad: "x".repeat(70_000) }),
        },
      ),
      ctx,
    );
    const streamRes = await getStream(
      new Request(
        `${ORIGIN}/api/projects/alpha-project/settings/execution-host/v2/stream`,
      ),
      ctx,
    );

    expect(getRes.status).toBe(404);
    expect(patchRes.status).toBe(404);
    expect(checkRes.status).toBe(404);
    expect(streamRes.status).toBe(404);

    vi.mocked(getProjectRole).mockResolvedValue("member");
    const memberPatch = await patchSettings(
      new Request(`${ORIGIN}/api/projects/alpha-project/settings/execution-host/v2`, {
        method: "PATCH",
        headers: SAME_ORIGIN_HEADERS,
        body: "{bad-json",
      }),
      ctx,
    );
    const memberCheck = await postRunnerCheck(
      new Request(
        `${ORIGIN}/api/projects/alpha-project/settings/execution-host/v2/runner-checks`,
        {
          method: "POST",
          headers: SAME_ORIGIN_HEADERS,
          body: "{bad-json",
        },
      ),
      ctx,
    );

    expect(memberPatch.status).toBe(403);
    expect(memberCheck.status).toBe(403);
    expect(changeProjectBinding).not.toHaveBeenCalled();
    expect(checkProjectRunner).not.toHaveBeenCalled();
    expect(reconcileProjectOperation).not.toHaveBeenCalled();
  });

  it("rejects bearer Authorization header with 403 and allows global admin on active projects", async () => {
    const ctx = { params: Promise.resolve({ slug: "alpha-project" }) };

    const bearerRes = await getSettings(
      new Request(`${ORIGIN}/api/projects/alpha-project/settings/execution-host/v2`, {
        headers: { authorization: "Bearer token-123" },
      }),
      ctx,
    );
    expect(bearerRes.status).toBe(403);

    vi.mocked(requireActiveSession).mockResolvedValueOnce({
      id: "global-admin",
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    } as never);
    vi.mocked(getProjectRole).mockResolvedValue(null);

    const adminRes = await getSettings(
      new Request(`${ORIGIN}/api/projects/alpha-project/settings/execution-host/v2`),
      ctx,
    );
    expect(adminRes.status).toBe(200);
    expect(getProjectRole).not.toHaveBeenCalled();
  });
});
