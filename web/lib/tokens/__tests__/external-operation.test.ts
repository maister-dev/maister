import { expect, it } from "vitest";

import {
  externalRequestDigest,
  qualifiedNativeKey,
} from "@/lib/tokens/external-operation-key";

it("UT-EXTI-04 preserves semantic presence and separates credentials, destinations and versions", () => {
  const tuple = {
    kind: "extCreateTask",
    version: 1,
    destination: "project-a",
    key: "same-key",
  };
  const native = qualifiedNativeKey("credential-a", tuple);

  expect(native).toMatch(/^ext:[0-9a-f]{64}$/);
  expect(qualifiedNativeKey("credential-a", { ...tuple })).toBe(native);
  expect(qualifiedNativeKey("credential-b", tuple)).not.toBe(native);
  for (const change of [
    { version: 2 },
    { kind: "extUpdateTask" },
    { destination: "project-b" },
    { key: "other-key" },
  ])
    expect(
      qualifiedNativeKey("credential-a", { ...tuple, ...change }),
    ).not.toBe(native);
  expect(externalRequestDigest({ a: 1, b: { c: 2 } })).toBe(
    externalRequestDigest({ b: { c: 2 }, a: 1 }),
  );
  expect(
    new Set(
      [
        {},
        { value: null },
        { value: false },
        { value: "" },
        { value: [] },
        { value: 0 },
      ].map(externalRequestDigest),
    ).size,
  ).toBe(6);
});
