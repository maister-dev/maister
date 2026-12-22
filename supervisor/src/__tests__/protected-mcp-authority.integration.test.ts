import { expect, it } from "vitest";

import { resolveProtectedMcpAuthority } from "../protected-mcp-authority";

import {
  authorityFixture,
  fixtureDigest as digest,
} from "./_fixtures/protected-mcp-authority";

it("preserves the Flow Ask profile and withholds tools until exact application", () => {
  const fixture = authorityFixture("project");
  const authority = resolveProtectedMcpAuthority(fixture.input);

  expect(authority.facade.env).toMatchObject({
    MAISTER_MCP_TOOLSET: "flow-node",
    MAISTER_ASK_HUMAN_ORIGIN: "flow-node",
    MAISTER_SCOPED_ASK_VERSION: "2",
  });
  expect(authority.isRegisteredScope("999")).toBe(false);
  expect(authority.isRegisteredScope("100")).toBe(true);
  expect(authority.canCallTools()).toBe(false);
  fixture.apply();
  expect(authority.canCallTools()).toBe(true);
  fixture.loseAttempt();
  expect(authority.canCallTools()).toBe(false);
});

it("rejects a modified Web origin or tool grant and a stale repository revision", () => {
  const fixture = authorityFixture("project");

  expect(() =>
    resolveProtectedMcpAuthority({
      ...fixture.input,
      grant: {
        ...fixture.input.grant,
        webOrigin: "https://foreign.example.invalid",
      },
    }),
  ).toThrow("Workspace facade requires the configured Web origin");
  expect(() =>
    resolveProtectedMcpAuthority({
      ...fixture.input,
      grant: { ...fixture.input.grant, mcpId: "another-facade" },
    }),
  ).toThrow("Protected MCP authority is unavailable");
  const authority = resolveProtectedMcpAuthority(fixture.input);

  fixture.bumpProject();
  expect(authority.isOwnerCurrent()).toBe(false);
});

it("rejects a foreign company owner and revokes a stale company grant", () => {
  const fixture = authorityFixture("company");
  const authority = resolveProtectedMcpAuthority(fixture.input);

  fixture.apply();
  expect(authority.canCallTools()).toBe(true);
  expect(authority.facade.env.MAISTER_NATIVE_MEDIA_ASK_OWNER).toBe(
    "specialist",
  );
  expect(() =>
    resolveProtectedMcpAuthority({
      ...fixture.input,
      grant: {
        ...fixture.input.grant,
        binding: {
          kind: "company",
          companyId: "foreign-company",
          grantRevision: 1,
          digest,
        },
      },
    }),
  ).toThrow("Protected MCP authority is unavailable");
  fixture.bumpCompany();
  expect(authority.canCallTools()).toBe(false);
  expect(() => resolveProtectedMcpAuthority(fixture.input)).toThrow(
    "Protected MCP authority is unavailable",
  );
});
