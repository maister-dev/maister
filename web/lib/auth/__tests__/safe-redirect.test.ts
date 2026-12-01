import { describe, expect, it } from "vitest";

import { sanitizeRelativeRedirect } from "@/lib/auth/safe-redirect";

describe("safe relative redirect sanitizer (OIDC-E13)", () => {
  it("preserves safe same-origin relative paths and rejects open-redirect payloads", () => {
    expect(sanitizeRelativeRedirect("/projects/demo?tab=board")).toBe(
      "/projects/demo?tab=board",
    );
    expect(sanitizeRelativeRedirect("/")).toBe("/");
    expect(sanitizeRelativeRedirect(undefined)).toBe("/");
    expect(sanitizeRelativeRedirect("")).toBe("/");
    expect(sanitizeRelativeRedirect("https://evil.test/phish")).toBe("/");
    expect(sanitizeRelativeRedirect("//evil.test/phish")).toBe("/");
    expect(sanitizeRelativeRedirect("/\\evil.test")).toBe("/");
    expect(sanitizeRelativeRedirect("/foo\r\nSet-Cookie: bad=1")).toBe("/");
    expect(sanitizeRelativeRedirect("javascript:alert(1)")).toBe("/");
  });
});
