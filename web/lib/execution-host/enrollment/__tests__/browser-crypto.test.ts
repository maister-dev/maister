import { expect, it } from "vitest";

import {
  deriveBrowserAuthorizationCode,
  deriveBrowserAuthorizationKeys,
  digestBrowserAuthorizationCode,
  normalizeBrowserAuthorizationCode,
} from "../browser-crypto";

it("UT-HBA-04 derives an attempt-bound display code with distinct lookup and binding keys", () => {
  const keys = deriveBrowserAuthorizationKeys("test-key", "test-salt");
  const display = {
    authorizationId: "fixture",
    requestDigest: "a".repeat(64),
    presentationGeneration: 1,
  };
  const code = deriveBrowserAuthorizationCode(keys, display);

  expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}(?:-[A-HJ-NP-Z2-9]{4}){2}$/u);
  expect(deriveBrowserAuthorizationCode(keys, display)).toBe(code);
  expect(
    deriveBrowserAuthorizationCode(keys, {
      ...display,
      presentationGeneration: 2,
    }),
  ).not.toBe(code);
  expect(
    deriveBrowserAuthorizationCode(
      deriveBrowserAuthorizationKeys("test-key", "different-salt"),
      display,
    ),
  ).not.toBe(code);
  expect(
    new Set(Object.values(keys).map((key) => key.toString("hex"))).size,
  ).toBe(4);
  const normalized = normalizeBrowserAuthorizationCode(
    code.toLowerCase().replaceAll("-", " "),
  );

  expect(normalized).toBe(code.replaceAll("-", ""));
  if (!normalized) throw new Error("The derived code must normalize");
  expect(digestBrowserAuthorizationCode(keys, normalized)).toMatch(
    /^[a-f0-9]{64}$/u,
  );
  for (const invalid of [
    "ABCD–EFGH-JKLM",
    "ABCD\tEFGH JKLM",
    "IABC-DEFG-HJKL",
    "0ABC-DEFG-HJKL",
    "ＡBCD-EFGH-JKLM",
  ]) {
    expect(normalizeBrowserAuthorizationCode(invalid)).toBeNull();
  }
});
