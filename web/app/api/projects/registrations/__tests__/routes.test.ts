import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  requireGlobalRole: vi.fn(),
  requireActiveSession: vi.fn(),
  hasActiveGlobalRoleById: vi.fn(),
  beginRegistration: vi.fn(),
  readRegistration: vi.fn(),
  cancelRegistration: vi.fn(),
  reviewConsent: vi.fn(),
  decideConsent: vi.fn(),
  retryRegistration: vi.fn(),
  registrationStillWaiting: vi.fn(),
  registerRemoteProject: vi.fn(),
}));

vi.mock("@/lib/authz", () => ({
  requireGlobalRole: mocks.requireGlobalRole,
  requireActiveSession: mocks.requireActiveSession,
  hasActiveGlobalRoleById: mocks.hasActiveGlobalRoleById,
  httpStatusForAuthz: (code: string) =>
    code === "UNAUTHENTICATED"
      ? 401
      : code === "UNAUTHORIZED" ||
          code === "PASSWORD_CHANGE_REQUIRED" ||
          code === "ACCOUNT_INACTIVE"
        ? 403
        : null,
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => ({}),
}));

vi.mock("@/lib/project-registration-intent", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/project-registration-intent")>();
  return {
    ...actual,
    beginRegistration: mocks.beginRegistration,
    readRegistration: mocks.readRegistration,
    cancelRegistration: mocks.cancelRegistration,
    reviewConsent: mocks.reviewConsent,
    decideConsent: mocks.decideConsent,
    retryRegistration: mocks.retryRegistration,
    registrationStillWaiting: mocks.registrationStillWaiting,
  };
});

vi.mock("@/lib/remote-registration", () => ({
  registerRemoteProject: mocks.registerRemoteProject,
}));

import { POST as createRegistration } from "@/app/api/projects/registrations/route";
import {
  DELETE as cancelRegistrationRoute,
  GET as getRegistrationRoute,
} from "@/app/api/projects/registrations/[intentId]/route";
import {
  GET as getConsentRoute,
  POST as postConsentRoute,
} from "@/app/api/projects/registrations/[intentId]/consent/route";
import { POST as retryRegistrationRoute } from "@/app/api/projects/registrations/[intentId]/retry/route";
import { GET as streamRegistrationRoute } from "@/app/api/projects/registrations/[intentId]/stream/route";
import { POST as postProjectRoute } from "@/app/api/projects/route";

const ORIGIN = "https://maister.example.test";
const SAME_ORIGIN_HEADERS = {
  origin: ORIGIN,
  host: "maister.example.test",
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireGlobalRole.mockResolvedValue({ id: "admin-1", role: "admin" });
  mocks.requireActiveSession.mockResolvedValue({ id: "owner-1", role: "member" });
  mocks.hasActiveGlobalRoleById.mockResolvedValue(true);
});

describe("/api/projects/registrations/** routes", () => {
  it("POST /api/projects/registrations enforces origin, validates body, and returns 202", async () => {
    const crossOrigin = await createRegistration(
      new Request(ORIGIN + "/api/projects/registrations", {
        method: "POST",
        headers: {
          origin: "https://evil.example.test",
          host: "maister.example.test",
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
    );
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.json()).toMatchObject({
      reason: "interactive_origin_required",
    });

    const badBody = await createRegistration(
      new Request(ORIGIN + "/api/projects/registrations", {
        method: "POST",
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({ hostId: "" }),
      }),
    );
    expect(badBody.status).toBe(400);
    expect(await badBody.json()).toMatchObject({
      reason: "invalid_project_request",
    });

    mocks.beginRegistration.mockResolvedValueOnce({
      intentId: "intent-1",
      state: "inspecting",
    });
    const ok = await createRegistration(
      new Request(ORIGIN + "/api/projects/registrations", {
        method: "POST",
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({
          hostId: "host-1",
          locator: "git@example.test:team/repo.git",
          idempotencyKey: "11111111-1111-4111-8111-111111111111",
        }),
      }),
    );
    expect(ok.status).toBe(202);
    expect(await ok.json()).toMatchObject({ intentId: "intent-1" });
  });

  it("GET and DELETE /api/projects/registrations/[intentId] return 200 and map source_not_visible to 404", async () => {
    const ctx = { params: Promise.resolve({ intentId: "intent-1" }) };
    mocks.readRegistration.mockResolvedValueOnce({
      intentId: "intent-1",
      state: "reviewed",
    });

    const getOk = await getRegistrationRoute(
      new Request(ORIGIN + "/api/projects/registrations/intent-1", {
        method: "GET",
        headers: { host: "maister.example.test", "sec-fetch-site": "same-origin" },
      }),
      ctx,
    );
    expect(getOk.status).toBe(200);

    mocks.cancelRegistration.mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "missing", {
        details: { reason: "source_not_visible" },
      }),
    );
    const delMissing = await cancelRegistrationRoute(
      new Request(ORIGIN + "/api/projects/registrations/intent-1", {
        method: "DELETE",
        headers: {
          origin: ORIGIN,
          host: "maister.example.test",
          "sec-fetch-site": "same-origin",
        },
      }),
      ctx,
    );
    expect(delMissing.status).toBe(404);
    expect(await delMissing.json()).toMatchObject({
      reason: "source_not_visible",
    });
  });

  it("GET and POST /api/projects/registrations/[intentId]/consent handle owner review and grant", async () => {
    const ctx = { params: Promise.resolve({ intentId: "intent-1" }) };
    mocks.reviewConsent.mockResolvedValueOnce({
      intentId: "intent-1",
      decision: "pending",
    });
    const reviewRes = await getConsentRoute(
      new Request(ORIGIN + "/api/projects/registrations/intent-1/consent", {
        method: "GET",
        headers: { host: "maister.example.test", "sec-fetch-site": "same-origin" },
      }),
      ctx,
    );
    expect(reviewRes.status).toBe(200);

    mocks.decideConsent.mockResolvedValueOnce({ decision: "granted" });
    const postRes = await postConsentRoute(
      new Request(ORIGIN + "/api/projects/registrations/intent-1/consent", {
        method: "POST",
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({
          intentId: "intent-1",
          locatorDigest: "a".repeat(64),
          previewRevision: 1,
          consentEpoch: 1,
          decision: "grant",
        }),
      }),
      ctx,
    );
    expect(postRes.status).toBe(202);
  });

  it("POST /api/projects/registrations/[intentId]/retry retries inspection and validates previewRevision", async () => {
    const ctx = { params: Promise.resolve({ intentId: "intent-1" }) };
    const bad = await retryRegistrationRoute(
      new Request(ORIGIN + "/api/projects/registrations/intent-1/retry", {
        method: "POST",
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({ previewRevision: 0 }),
      }),
      ctx,
    );
    expect(bad.status).toBe(400);

    mocks.retryRegistration.mockResolvedValueOnce({
      intentId: "intent-1",
      state: "inspecting",
    });
    const ok = await retryRegistrationRoute(
      new Request(ORIGIN + "/api/projects/registrations/intent-1/retry", {
        method: "POST",
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({ previewRevision: 1 }),
      }),
      ctx,
    );
    expect(ok.status).toBe(202);
  });

  it("GET /api/projects/registrations/[intentId]/stream rejects invalid query and terminates on live admin demotion", async () => {
    const ctx = { params: Promise.resolve({ intentId: "intent-1" }) };
    mocks.readRegistration.mockResolvedValue({
      intentId: "intent-1",
      state: "pending_consent",
      previewRevision: 1,
    });

    const badQuery = await streamRegistrationRoute(
      new Request(
        ORIGIN +
          "/api/projects/registrations/intent-1/stream?state=reviewed&revision=0",
        {
          headers: {
            host: "maister.example.test",
            "sec-fetch-site": "same-origin",
          },
        },
      ),
      ctx,
    );
    expect(badQuery.status).toBe(400);
    expect(await badQuery.json()).toMatchObject({
      reason: "invalid_project_request",
    });

    // Live demotion causes immediate registrationChanged frame and clean close.
    mocks.hasActiveGlobalRoleById.mockResolvedValueOnce(false);
    const res = await streamRegistrationRoute(
      new Request(
        ORIGIN +
          "/api/projects/registrations/intent-1/stream?state=pending_consent&revision=1",
        {
          headers: {
            host: "maister.example.test",
            "sec-fetch-site": "same-origin",
          },
        },
      ),
      ctx,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain(": connected");
    expect(text).toContain("registrationChanged");
  });
});

describe("POST /api/projects hardening (T14-6)", () => {
  it("maps ACCOUNT_INACTIVE to 403 with typed reason", async () => {
    mocks.requireGlobalRole.mockRejectedValueOnce(
      new MaisterError("ACCOUNT_INACTIVE", "Account is inactive"),
    );

    const res = await postProjectRoute(
      new NextRequest(ORIGIN + "/api/projects", {
        method: "POST",
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({ mode: "remote" }),
      }),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      status: 403,
      code: "ACCOUNT_INACTIVE",
      reason: "account_inactive",
    });
  });

  it("rejects cross-origin requests before parsing the body and rejects oversized JSON with 413", async () => {
    const crossOrigin = await postProjectRoute(
      new NextRequest(ORIGIN + "/api/projects", {
        method: "POST",
        headers: {
          origin: "https://evil.example.test",
          host: "maister.example.test",
          "content-type": "application/json",
        },
        body: "{not-json",
      }),
    );
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.json()).toMatchObject({
      reason: "interactive_origin_required",
    });

    const huge = await postProjectRoute(
      new NextRequest(ORIGIN + "/api/projects", {
        method: "POST",
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({ padding: "x".repeat(300_000) }),
      }),
    );
    expect(huge.status).toBe(413);
    expect(await huge.json()).toMatchObject({
      reason: "json_body_too_large",
    });
  });
});
