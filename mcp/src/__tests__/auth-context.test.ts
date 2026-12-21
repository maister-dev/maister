import { describe, expect, it } from "vitest";

import { httpAuthContext } from "@/auth";
import { resolveAuthHeader } from "@/auth";

// Coverage gap: httpAuthContext pure helper (inline in main.ts → extracted to auth.ts)

describe("httpAuthContext", () => {
  it("single string header → http ctx with that value as inboundAuthorization", () => {
    const ctx = httpAuthContext("Bearer mai_abc");

    expect(ctx.transport).toBe("http");
    expect(resolveAuthHeader(ctx)).toBe("Bearer mai_abc");
  });

  it("undefined → http ctx that resolveAuthHeader maps to null (→ 401)", () => {
    const ctx = httpAuthContext(undefined);

    expect(ctx.transport).toBe("http");
    expect(resolveAuthHeader(ctx)).toBeNull();
  });

  it("string[] (duplicate headers) → fails closed", () => {
    const ctx = httpAuthContext(["Bearer mai_first", "Bearer mai_second"]);

    expect(ctx.transport).toBe("http");
    expect(resolveAuthHeader(ctx)).toBeNull();
  });
});

describe("resolveAuthHeader (stdio precedence)", () => {
  it("prefers MAISTER_PROJECT_TOKEN over MAISTER_ACCESS_TOKEN", () => {
    expect(
      resolveAuthHeader({
        transport: "stdio",
        env: {
          MAISTER_PROJECT_TOKEN: "proj_tok",
          MAISTER_ACCESS_TOKEN: "access_tok",
        },
      }),
    ).toBe("Bearer proj_tok");
  });

  it("falls back to MAISTER_ACCESS_TOKEN when MAISTER_PROJECT_TOKEN is empty", () => {
    expect(
      resolveAuthHeader({
        transport: "stdio",
        env: {
          MAISTER_PROJECT_TOKEN: "",
          MAISTER_ACCESS_TOKEN: "access_tok",
        },
      }),
    ).toBe("Bearer access_tok");
  });

  it("returns null when neither stdio token env var is set", () => {
    expect(resolveAuthHeader({ transport: "stdio", env: {} })).toBeNull();
  });
});
