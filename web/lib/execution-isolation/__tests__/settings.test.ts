import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import { readSettingsBody } from "@/lib/execution-isolation/settings";

const origin = "http://localhost:3999";

describe("execution-isolation/settings hardening & precedence", () => {
  it("checks origin/auth headers before reading the body and enforces bounded JSON parsing in readSettingsBody", async () => {
    vi.stubEnv("AUTH_URL", origin);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const schema = z.strictObject({ ok: z.boolean() });

    const foreign = new Request(`${origin}/api/admin/settings`, {
      method: "PATCH",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ok: true }),
    });

    await expect(readSettingsBody(foreign, schema)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(foreign.bodyUsed).toBe(false);

    const bearer = new Request(`${origin}/api/admin/settings`, {
      method: "PATCH",
      headers: {
        origin,
        authorization: "Bearer token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ok: true }),
    });

    await expect(readSettingsBody(bearer, schema)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(bearer.bodyUsed).toBe(false);

    const oversized = new Request(`${origin}/api/admin/settings`, {
      method: "PATCH",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ padding: "a".repeat(70_000) }),
    });

    await expect(readSettingsBody(oversized, schema)).rejects.toMatchObject({
      code: "CONFIG",
    });

    const malformed = new Request(`${origin}/api/admin/settings`, {
      method: "PATCH",
      headers: { origin, "content-type": "application/json" },
      body: "{bad",
    });

    await expect(readSettingsBody(malformed, schema)).rejects.toMatchObject({
      code: "CONFIG",
    });

    const validWithoutContentType = new Request(
      `${origin}/api/admin/settings`,
      {
        method: "PATCH",
        headers: { origin },
        body: JSON.stringify({ ok: true }),
      },
    );

    await expect(
      readSettingsBody(validWithoutContentType, schema),
    ).resolves.toEqual({ ok: true });
  });
});
