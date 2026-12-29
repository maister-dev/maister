import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  parseAgentDefinition,
  resolveEffectiveRouteWhen,
} from "@/lib/agents/definition";
import { AGENT_ROUTE_WHEN_ENGINE_MIN } from "@/lib/agents/kind";
import {
  assertOperationalAgentCompatibility,
  assertPackageOperationalContracts,
} from "@/lib/agents/package-contract";
import { maisterPackageManifestSchema } from "@/lib/config.schema";
import { MAISTER_ENGINE_VERSION } from "@/lib/flows/engine-version";
import { semverGte } from "@/lib/flows/semver";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempPackage(
  agentContent: string,
  compat: { engine_min?: string; engine_max?: string } | undefined,
) {
  const root = await mkdtemp(join(tmpdir(), "maister-route-when-"));

  tempDirs.push(root);
  await mkdir(join(root, "maister-agents"), { recursive: true });
  await writeFile(join(root, "maister-agents", "dev.md"), agentContent, "utf8");
  const manifest = maisterPackageManifestSchema.parse({
    schemaVersion: 1,
    name: "team",
    ...(compat ? { compat } : {}),
    flows: [],
    capabilities: [],
    mcps: [],
  });

  return { root, manifest };
}

const OMITTED_KIND_AGENT = `---
name: Developer
description: Routine engineering tasks
route_when: Use for routine single-module bugs and small feature requests.
workspace: worktree
mode: session
risk_tier: standard
triggers:
  - manual
---
Deliver the task carefully.
`;

const EXPLICIT_CODE_DELIVERY_AGENT = `---
name: Developer
description: Routine engineering tasks
kind: code_delivery
route_when: Use for routine single-module bugs and small feature requests.
workspace: worktree
mode: session
risk_tier: standard
triggers:
  - manual
---
Deliver the task carefully.
`;

const OPERATIONAL_AGENT_WITH_ROUTE = `---
name: Ops Monitor
description: Checks service health
kind: operational
completion:
  contract: operational_v1
route_when: Use for read-only service diagnostics and incident triage.
workspace: none
mode: session
risk_tier: read_only
triggers:
  - manual
---
Inspect the service safely.
`;

describe("DAR-01 agent route_when engine floor and contract enforcement", () => {
  it("advances MAISTER_ENGINE_VERSION to at least AGENT_ROUTE_WHEN_ENGINE_MIN (3.19.0)", () => {
    expect(AGENT_ROUTE_WHEN_ENGINE_MIN).toBe("3.19.0");
    expect(semverGte(MAISTER_ENGINE_VERSION, AGENT_ROUTE_WHEN_ENGINE_MIN)).toBe(
      true,
    );
  });

  it("rejects omitted-kind, explicit code_delivery, and operational route_when agents below 3.19.0", async () => {
    for (const content of [
      OMITTED_KIND_AGENT,
      EXPLICIT_CODE_DELIVERY_AGENT,
      OPERATIONAL_AGENT_WITH_ROUTE,
    ]) {
      const parsed = parseAgentDefinition("team:dev", content);

      expect(() =>
        assertOperationalAgentCompatibility(parsed, { engine_min: "3.18.0" }),
      ).toThrow(/3\.19\.0/);
      expect(() =>
        assertOperationalAgentCompatibility(parsed, undefined),
      ).toThrow(/3\.19\.0/);

      const { root, manifest } = await makeTempPackage(content, {
        engine_min: "3.18.0",
      });

      await expect(
        assertPackageOperationalContracts(root, manifest),
      ).rejects.toThrow(/3\.19\.0/);
    }
  });

  it("accepts omitted-kind, explicit code_delivery, and operational route_when agents at 3.19.0+", async () => {
    for (const content of [
      OMITTED_KIND_AGENT,
      EXPLICIT_CODE_DELIVERY_AGENT,
      OPERATIONAL_AGENT_WITH_ROUTE,
    ]) {
      const parsed = parseAgentDefinition("team:dev", content);

      expect(() =>
        assertOperationalAgentCompatibility(parsed, { engine_min: "3.19.0" }),
      ).not.toThrow();

      const { root, manifest } = await makeTempPackage(content, {
        engine_min: "3.19.0",
      });

      await expect(
        assertPackageOperationalContracts(root, manifest),
      ).resolves.toBeUndefined();
    }
  });

  it("resolves effective route_when with explicit project override and restore semantics", () => {
    expect(
      resolveEffectiveRouteWhen({
        definitionRouteWhen: "Package default guidance",
        linkRouteWhenOverride: null,
      }),
    ).toEqual({
      routeWhen: "Package default guidance",
      source: "definition",
    });

    expect(
      resolveEffectiveRouteWhen({
        definitionRouteWhen: "Package default guidance",
        linkRouteWhenOverride: "Project override guidance",
      }),
    ).toEqual({
      routeWhen: "Project override guidance",
      source: "project_override",
    });

    expect(
      resolveEffectiveRouteWhen({
        definitionRouteWhen: null,
        linkRouteWhenOverride: null,
      }),
    ).toEqual({
      routeWhen: null,
      source: "none",
    });
  });
});
