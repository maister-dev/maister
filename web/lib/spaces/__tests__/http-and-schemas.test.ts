import type {
  SpaceDetail,
  SpaceOverviewResponse,
  SpaceProjectSummary,
} from "../types";

import { describe, expect, it, vi } from "vitest";

import {
  listSpacesQuerySchema,
  spaceCreateBodySchema,
  spaceMemberSetBodySchema,
  spaceOverviewQuerySchema,
  spacePatchBodySchema,
  spaceProjectEnrollBodySchema,
  spaceReferenceLinkBodySchema,
} from "../schemas";
import { SPACE_CURSOR_REGEX } from "../schemas";
import {
  decodeSpaceCursor,
  encodeSpaceCursor,
  parseOptionalSpaceJson,
  parseSpaceJson,
  requireSpaceIdempotencyKey,
  requireSpaceIfMatch,
  spaceErrorResponse,
  spaceJson,
} from "../http";

import { MaisterError } from "@/lib/errors-core";

describe("Space Zod boundary schemas", () => {
  it("validates SpaceCreateBody strictly", () => {
    const valid = spaceCreateBodySchema.safeParse({
      slug: "maister-platform",
      name: "MAIster Platform",
      description: "Cross-repo coordination",
      projectIds: ["00000000-0000-4000-8000-000000000001"],
    });

    expect(valid.success).toBe(true);

    expect(
      spaceCreateBodySchema.safeParse({
        slug: "Bad Slug!",
        name: "Valid Name",
      }).success,
    ).toBe(false);

    expect(
      spaceCreateBodySchema.safeParse({
        slug: "a",
        name: "Too short slug",
      }).success,
    ).toBe(false);

    expect(
      spaceCreateBodySchema.safeParse({
        slug: "valid-slug",
        name: "   ",
      }).success,
    ).toBe(false);

    expect(
      spaceCreateBodySchema.safeParse({
        slug: "valid-slug",
        name: "Valid\u0000Null",
      }).success,
    ).toBe(false);

    expect(
      spaceCreateBodySchema.safeParse({
        slug: "valid-slug",
        name: "Valid",
        extraField: true,
      }).success,
    ).toBe(false);

    const tooManyProjects = Array.from(
      { length: 51 },
      (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    );

    expect(
      spaceCreateBodySchema.safeParse({
        slug: "valid-slug",
        name: "Valid",
        projectIds: tooManyProjects,
      }).success,
    ).toBe(false);
  });

  it("validates SpacePatchBody variants strictly", () => {
    expect(
      spacePatchBodySchema.safeParse({
        action: "rename",
        name: "Renamed Space",
      }).success,
    ).toBe(true);
    expect(spacePatchBodySchema.safeParse({ action: "retire" }).success).toBe(
      true,
    );
    expect(spacePatchBodySchema.safeParse({ action: "restore" }).success).toBe(
      true,
    );
    expect(
      spacePatchBodySchema.safeParse({
        action: "orphan_owner_recovery",
        targetUserId: "00000000-0000-4000-8000-000000000001",
        reason: "Original owner departed",
      }).success,
    ).toBe(true);

    expect(
      spacePatchBodySchema.safeParse({
        action: "orphan_owner_recovery",
        targetUserId: "00000000-0000-4000-8000-000000000001",
        reason: "   ",
      }).success,
    ).toBe(false);

    expect(
      spacePatchBodySchema.safeParse({
        action: "retire",
        unexpected: 1,
      }).success,
    ).toBe(false);
  });

  it("validates enroll, member, reference, and query schemas", () => {
    expect(
      spaceProjectEnrollBodySchema.safeParse({ roleLabel: "core" }).success,
    ).toBe(true);
    expect(
      spaceProjectEnrollBodySchema.safeParse({ roleLabel: "  " }).success,
    ).toBe(false);

    expect(
      spaceMemberSetBodySchema.safeParse({ role: "contributor" }).success,
    ).toBe(true);
    expect(spaceMemberSetBodySchema.safeParse({ role: "admin" }).success).toBe(
      false,
    );

    expect(
      spaceReferenceLinkBodySchema.safeParse({
        refKind: "knowledge",
        projectId: "00000000-0000-4000-8000-000000000001",
        targetId: "rec-123",
        targetRevision: 2,
        targetDigest: "a".repeat(64),
      }).success,
    ).toBe(true);
    expect(
      spaceReferenceLinkBodySchema.safeParse({
        refKind: "knowledge",
        targetId: "rec-123",
        targetDigest: "not-hex",
      }).success,
    ).toBe(false);

    expect(
      listSpacesQuerySchema.safeParse({ status: "active", limit: "25" })
        .success,
    ).toBe(true);
    expect(listSpacesQuerySchema.safeParse({ limit: "101" }).success).toBe(
      false,
    );
    expect(
      spaceOverviewQuerySchema.safeParse({ groupBy: "project", limit: "10" })
        .success,
    ).toBe(true);
    expect(
      spaceOverviewQuerySchema.safeParse({ groupBy: "unknown" }).success,
    ).toBe(false);
  });
});

describe("Space HTTP helpers & cursor encoding", () => {
  it("encodes and decodes compact dot-free AES-GCM cursors bound to viewer and scope", () => {
    vi.stubEnv("AUTH_SECRET", "space-http-test-secret");
    try {
      const token = encodeSpaceCursor(
        "user-1",
        "spaces:active",
        "2026-11-29T12:00:00.000000Z",
        "00000000-0000-4000-8000-000000000001",
      );

      expect(token).toMatch(SPACE_CURSOR_REGEX);
      expect(token).not.toContain(".");

      const decoded = decodeSpaceCursor(token, "user-1", "spaces:active");

      expect(decoded).toEqual({
        at: "2026-11-29T12:00:00.000000Z",
        id: "00000000-0000-4000-8000-000000000001",
      });

      expect(() =>
        decodeSpaceCursor(token, "user-2", "spaces:active"),
      ).toThrowError(MaisterError);
      expect(() =>
        decodeSpaceCursor(token, "user-1", "spaces:retired"),
      ).toThrowError(MaisterError);
      const flippedChar = token[10] === "A" ? "B" : "A";
      const tampered = `${token.slice(0, 10)}${flippedChar}${token.slice(11)}`;

      expect(() =>
        decodeSpaceCursor(tampered, "user-1", "spaces:active"),
      ).toThrowError(MaisterError);

      try {
        decodeSpaceCursor("bad.cursor", "user-1", "spaces:active");
      } catch (err) {
        expect(err).toMatchObject({
          code: "CONFIG",
          details: { reason: "invalid_cursor" },
        });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("parses If-Match and Idempotency-Key strictly", () => {
    const reqOk = new Request("http://localhost/api/spaces", {
      headers: {
        "If-Match": '"12"',
        "Idempotency-Key": "req-key_12345678",
      },
    });

    expect(requireSpaceIfMatch(reqOk)).toBe(12);
    expect(requireSpaceIdempotencyKey(reqOk)).toBe("req-key_12345678");

    const reqBare = new Request("http://localhost/api/spaces", {
      headers: { "If-Match": "5" },
    });

    expect(requireSpaceIfMatch(reqBare)).toBe(5);

    for (const badIfMatch of [undefined, "", "0", '"0"', "-1", "abc", "*"]) {
      const headers = new Headers();

      if (badIfMatch !== undefined) headers.set("If-Match", badIfMatch);
      expect(() =>
        requireSpaceIfMatch(new Request("http://localhost", { headers })),
      ).toThrowError(MaisterError);
    }

    for (const badKey of [
      undefined,
      "short",
      "bad key spaces",
      "a".repeat(129),
    ]) {
      const headers = new Headers();

      if (badKey !== undefined) headers.set("Idempotency-Key", badKey);
      expect(() =>
        requireSpaceIdempotencyKey(
          new Request("http://localhost", { headers }),
        ),
      ).toThrowError(MaisterError);
    }
  });

  it("maps MaisterError codes and enforces Cache-Control: private, no-store", async () => {
    const okRes = spaceJson({ ok: true }, 201);

    expect(okRes.status).toBe(201);
    expect(okRes.headers.get("Cache-Control")).toBe("private, no-store");
    expect(okRes.headers.get("Vary")).toBe("Cookie, Authorization");

    const notFound = spaceErrorResponse(
      new MaisterError("PRECONDITION", "Space secret-name not found"),
      "GET /api/spaces/[spaceId]",
    );

    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await notFound.json()).toEqual({
      code: "PRECONDITION",
      message: "Space not found",
    });

    const conflict = spaceErrorResponse(
      new MaisterError("CONFLICT", "Space is retired", {
        details: { reason: "space_retired", currentRevision: 4 },
      }),
      "PATCH /api/spaces/[spaceId]",
    );

    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      code: "CONFLICT",
      message: "Space is retired",
      details: { reason: "space_retired", currentRevision: 4 },
    });

    expect(
      spaceErrorResponse(
        new MaisterError("CONFIG", "Invalid body"),
        "POST /api/spaces",
      ).status,
    ).toBe(422);
    expect(
      spaceErrorResponse(
        new MaisterError("UNAUTHENTICATED", "Sign in"),
        "GET /api/spaces",
      ).status,
    ).toBe(401);
    expect(
      spaceErrorResponse(
        new MaisterError("UNAUTHORIZED", "Forbidden"),
        "PATCH /api/spaces/[spaceId]",
      ).status,
    ).toBe(403);
    expect(
      spaceErrorResponse(
        new MaisterError("BUDGET_EXCEEDED", "Cap reached"),
        "POST /api/spaces",
      ).status,
    ).toBe(429);
    expect(
      spaceErrorResponse(
        new MaisterError("EXECUTOR_UNAVAILABLE", "Unavailable"),
        "POST /api/spaces",
      ).status,
    ).toBe(503);
  });

  it("parses required and optional JSON bodies safely", async () => {
    await expect(
      parseOptionalSpaceJson(
        new Request("http://localhost", { method: "PUT" }),
      ),
    ).resolves.toBeUndefined();

    await expect(
      parseSpaceJson(
        new Request("http://localhost", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{bad",
        }),
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });
  });

  it("enforces closed OpenAPI DTO key sets for SpaceDetail and SpaceOverviewResponse", () => {
    const project: SpaceProjectSummary = {
      projectId: "00000000-0000-4000-8000-000000000001",
      slug: "maister",
      name: "MAIster",
      status: "active",
      roleLabel: null,
      addedInGeneration: 1,
    };
    const detail: SpaceDetail = {
      id: "00000000-0000-4000-8000-000000000002",
      slug: "maister-platform",
      name: "MAIster Platform",
      description: "",
      status: "active",
      scopeGeneration: 1,
      revision: 1,
      ownerFrozen: false,
      retiredAt: null,
      projects: [project],
      members: [],
      references: [],
      canEdit: true,
      canManageMembers: true,
    };
    const overview: SpaceOverviewResponse = {
      spaceId: detail.id,
      groupBy: "initiative",
      scopeGeneration: 1,
      pendingDecisionCount: 0,
      initiatives: [],
      standaloneProjects: [project],
      nextCursor: null,
    };

    expect(Object.keys(detail).sort()).toEqual([
      "canEdit",
      "canManageMembers",
      "description",
      "id",
      "members",
      "name",
      "ownerFrozen",
      "projects",
      "references",
      "retiredAt",
      "revision",
      "scopeGeneration",
      "slug",
      "status",
    ]);
    expect(Object.keys(overview).sort()).toEqual([
      "groupBy",
      "initiatives",
      "nextCursor",
      "pendingDecisionCount",
      "scopeGeneration",
      "spaceId",
      "standaloneProjects",
    ]);
  });
});
