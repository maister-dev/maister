import { expect, it, vi } from "vitest";

import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";

const view = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db/client", () => ({ getDb: () => ({}) }));
vi.mock("@/lib/execution-host/enrollment/browser-review", () => ({
  browserAuthorizationCookie: () => "fixture-cookie",
  hostReviewCookieName: () => "fixture",
  readBrowserAuthorizationView: view,
  requireHostReviewActor: async () => ({ id: "fixture-actor" }),
}));

import { GET } from "../route";

it("reports a settled authorization outcome that expired before a stream opened", async () => {
  view.mockRejectedValueOnce(new EnrollmentProblem(410, "authorization_terminal", "The browser outcome has expired"));

  const response = await GET(new Request(
    "https://maister.example.test/api/me/host-authorization/stream?review=00000000-0000-4000-8000-000000000001",
  ));

  expect(response.status).toBe(410);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toMatchObject({ details: { reason: "authorization_terminal" } });
});
