import { it, expect, vi, onTestFinished } from "vitest";

import { issueCursor, readCursor } from "../snapshot-cursor";

it("UT-EDGE-EXSG-05 binds the exact tie breaker, family, filter, actor and retention deadline", () => {
  vi.stubEnv("AUTH_SECRET", "test-snapshot");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const scope = { actor: "reader", kind: "task" };
  const claim = {
    anchor: "2026-12-01T01:00:00.000001Z/id-b",
    version: "a".repeat(64),
    expiresAt: 9000,
  };
  const raw = issueCursor("activity", scope, claim);

  expect(readCursor("activity", scope, raw, 8999)).toEqual(claim);
  expect(readCursor("activity", scope, raw, 9000)).toBeNull();
  expect(
    readCursor("activity", { ...scope, actor: "other" }, raw, 8000),
  ).toBeNull();
  expect(readCursor("tasks", scope, raw, 8000)).toBeNull();
  expect(readCursor("activity", scope, raw + "A", 8000)).toBeNull();
});
