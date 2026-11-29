import { describe, expect, it } from "vitest";

import { deriveSpaceSlug, resolveSpaceErrorKey } from "@/lib/spaces/ui-helpers";

describe("Space UI helpers", () => {
  it("derives valid kebab-case slugs from Space names", () => {
    expect(deriveSpaceSlug("MAIster Platform")).toBe("maister-platform");
    expect(deriveSpaceSlug("  Core & Plugins v2! ")).toBe("core-plugins-v2");
    expect(deriveSpaceSlug("---a---")).toBe("a");
    expect(deriveSpaceSlug("x".repeat(80)).length).toBeLessThanOrEqual(64);
  });

  it("maps typed MaisterError codes and SpaceRefusalReason values to i18n keys without string matching", () => {
    expect(
      resolveSpaceErrorKey(409, {
        code: "CONFLICT",
        message: "raw server text",
        details: { reason: "last_owner_required" },
      }),
    ).toBe("errors.last_owner_required");

    expect(
      resolveSpaceErrorKey(409, {
        code: "CONFLICT",
        details: { reason: "stale_revision" },
      }),
    ).toBe("errors.stale_revision");

    expect(
      resolveSpaceErrorKey(409, {
        code: "CONFLICT",
        details: { reason: "space_retired" },
      }),
    ).toBe("errors.space_retired");

    expect(resolveSpaceErrorKey(403, { code: "UNAUTHORIZED" })).toBe(
      "errors.unauthorized",
    );
    expect(resolveSpaceErrorKey(404, { code: "PRECONDITION" })).toBe(
      "errors.notFound",
    );
    expect(resolveSpaceErrorKey(422, { code: "CONFIG" })).toBe(
      "errors.invalidInput",
    );
    expect(resolveSpaceErrorKey(500, null)).toBe("errors.generic");
  });
});
