import type { NextRequest } from "next/server";
import type { BindingReview } from "@/lib/agents/binding-review";

export const review: BindingReview = {
  installRevision: "install-1",
  linkId: "link-1",
  expectedRevision: 1,
  schedulesRevision: 1,
  impactDigest: "a".repeat(64),
};

export function jsonRequest(
  method: string,
  body?: Record<string, unknown>,
): NextRequest {
  const schedulesRevision =
    typeof body?.schedulesRevision === "number"
      ? body.schedulesRevision
      : review.schedulesRevision;

  return new Request("http://x/api/projects/proj/agents/core:triager", {
    method,
    headers: { origin: "http://x", "content-type": "application/json" },
    body:
      body === undefined
        ? undefined
        : JSON.stringify({
            review: { ...review, schedulesRevision },
            ...body,
          }),
  }) as NextRequest;
}
