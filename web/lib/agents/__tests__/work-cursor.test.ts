import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { decodeWorkCursor, encodeWorkCursor } from "../work-cursor";

const scope = {
  projectId: "project-1",
  agentId: "package/agent",
  userId: "viewer-1",
  filters: {
    query: "Private task title",
    from: "2026-01-01T00:00:00Z",
    to: "2026-01-03T00:00:00Z",
    limit: 25,
  },
} as const;
const position = {
  highWater: "2026-01-02T00:00:00.000002Z",
  at: "2026-01-02T00:00:00.000001Z",
  id: "task-42",
};
const invalid = expect.objectContaining({
  code: "CONFIG",
  details: { reason: "invalid_cursor" },
});

describe("project agent work cursors", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_SECRET", "local-work-cursor-test-key");
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(position.highWater));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("retains microsecond and undated boundaries without copying search or viewer data", () => {
    const { query, from, to } = scope.filters;

    for (const at of [position.at, null]) {
      const boundary = { ...position, at };
      const cursor = encodeWorkCursor(scope, boundary);
      const page = { ...scope, filters: { to, from, query, cursor } };

      expect(decodeWorkCursor(page, cursor)).toEqual(boundary);
      expect(encodeWorkCursor(page, boundary)).toBe(cursor);
      const payload = Buffer.from(cursor.split(".")[0], "base64url").toString();

      expect(payload).not.toContain(query);
      expect(payload).not.toContain(scope.userId);
    }
  });

  it("separates task windows and independent detail pages even for the same viewer", () => {
    const cursor = encodeWorkCursor(scope, position);
    const detail = { ...scope, kind: "attempts", taskId: "task-42" } as const;
    const attempts = encodeWorkCursor(detail, position);

    for (const change of [
      { projectId: "other-project" },
      { agentId: "other/agent" },
      { filters: { ...scope.filters, to: "2026-01-04T00:00:00Z" } },
      detail,
    ]) {
      expect(() => decodeWorkCursor({ ...scope, ...change }, cursor)).toThrow(
        invalid,
      );
    }
    expect(() =>
      decodeWorkCursor({ ...detail, taskId: "task-43" }, attempts),
    ).toThrow(invalid);
    expect(() =>
      decodeWorkCursor({ ...detail, kind: "closures" }, attempts),
    ).toThrow(invalid);
  });

  it("expires all pages at the original snapshot deadline and distinguishes a missing signing key", () => {
    const deadline = Date.parse(position.highWater) + 15 * 60_000;
    const cursor = encodeWorkCursor(scope, position);

    vi.setSystemTime(deadline - 1);
    const next = encodeWorkCursor(scope, {
      ...decodeWorkCursor(scope, cursor),
      id: "task-41",
    });

    vi.setSystemTime(deadline);
    expect(() => decodeWorkCursor(scope, next)).toThrow(invalid);
    vi.stubEnv("AUTH_SECRET", undefined);
    expect(() => decodeWorkCursor(scope, next)).toThrow(/AUTH_SECRET/);
  });
});
