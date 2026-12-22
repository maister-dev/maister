import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import {
  collectInventoryFromFiles,
  getLocalPackageBom,
  isMcpDescriptorPath,
} from "@/lib/local-packages/bom";

async function packageRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "localbom-"));

  onTestFinished(() => rm(root, { recursive: true, force: true }));

  return root;
}

async function write(
  root: string,
  rel: string,
  content: string,
): Promise<void> {
  const abs = join(root, rel);

  await mkdir(join(abs, ".."), { recursive: true });
  await writeFile(abs, content);
}

describe("isMcpDescriptorPath (ADR-116 §D6)", () => {
  it("matches a direct mcps/*.yaml|yml child only", async () => {
    // The composition suite owns the predicate matrix. Exercise its BOM consumer.
    const root = await packageRoot();

    await seedManifest(root, "flows: []");
    await write(root, "mcps/github.yaml", "id: github\n");
    await write(root, "mcps/linear.yml", "id: linear\n");
    await write(root, "mcps/nested/x.yaml", "id: x\n");
    await write(root, "mcps/readme.md", "Local tooling\n");
    await write(root, "skills/mcps/x.yaml", "id: x\n");

    expect(isMcpDescriptorPath("skills/mcps/x.yaml")).toBe(false);
    const bom = await getLocalPackageBom({
      slug: "local-pkg",
      workingDir: root,
    });

    expect(bom.mcps.map(({ id }) => id).sort()).toEqual(["github", "linear"]);
  });
});

describe("collectInventoryFromFiles (ADR-116 §D4 file-list inventory)", () => {
  it("discovers skills, capability subagents, and platform agents under both layouts", () => {
    const inv = collectInventoryFromFiles([
      { path: "skills/arch/SKILL.md" },
      { path: "skills/arch/references/a.md" },
      { path: "capability/cap1/skills/nested/SKILL.md" },
      { path: "capability/cap1/agents/sub1.md" },
      { path: "agents/legacy.md" },
      { path: "maister-agents/plat1.md" },
      { path: "maister-agents/plat2.md" },
      { path: "flows/dev/flow.yaml" },
      { path: "mcps/github.yaml" },
    ]);

    expect(inv.skills).toEqual(["arch", "nested"]);
    expect(inv.agents).toEqual(["legacy", "sub1"]);
    expect(inv.platformAgents).toEqual(["plat1", "plat2"]);
  });

  it("does not treat maister-agents as a subagent", () => {
    const inv = collectInventoryFromFiles([{ path: "maister-agents/p.md" }]);

    expect(inv.agents).toEqual([]);
    expect(inv.platformAgents).toEqual(["p"]);
  });
});

async function seedManifest(
  root: string,
  flows: string,
  mcps = "",
): Promise<void> {
  await write(
    root,
    "maister-package.yaml",
    ["schemaVersion: 1", "name: local-pkg", flows, mcps, ""].join("\n"),
  );
}

describe("getLocalPackageBom (ADR-116 §D4/D5)", () => {
  it("builds a BOM over a working dir: nested skill, capability subagent, platform agent, mcp file", async () => {
    const root = await packageRoot();

    await seedManifest(
      root,
      ["flows:", "  - id: dev", "    path: flows/dev"].join("\n"),
    );
    await write(
      root,
      "flows/dev/flow.yaml",
      [
        "schemaVersion: 1",
        "name: dev",
        "compat:",
        "  engine_min: 3.0.0",
        "nodes:",
        "  - id: plan",
        "    type: ai_coding",
        "    action:",
        "      prompt: go",
        "    transitions:",
        "      success: done",
        "",
      ].join("\n"),
    );
    await write(
      root,
      "skills/arch/SKILL.md",
      "---\nname: arch\ndescription: Arch skill.\n---\nbody\n",
    );
    await write(root, "skills/arch/references/x.md", "ref\n");
    await write(
      root,
      "capability/cap1/agents/sub1.md",
      "---\nname: sub1\ndescription: A subagent.\n---\nbody\n",
    );
    await write(
      root,
      "maister-agents/plat1.md",
      [
        "---",
        "name: plat1",
        "description: Plat agent.",
        "runner: claude-code",
        "workspace: none",
        "mode: session",
        "triggers:",
        "  - manual",
        "risk_tier: read_only",
        "---",
        "body",
        "",
      ].join("\n"),
    );
    await write(root, "rules/r1.md", "rule\n");
    await write(
      root,
      "mcps/github.yaml",
      "id: github\ntransport: stdio\ncommand: x\n",
    );

    const bom = await getLocalPackageBom({
      slug: "local-pkg",
      workingDir: root,
    });

    expect(bom.flows).toHaveLength(1);
    expect(bom.flows[0]).toMatchObject({
      id: "dev",
      nodeCount: 1,
      gateCount: 0,
    });
    expect(bom.flows[0].graph).not.toBeNull();
    expect(bom.skills).toEqual([
      {
        id: "arch",
        path: "skills/arch",
        fileCount: 2,
        subfolderCount: 1,
        description: "Arch skill.",
      },
    ]);
    expect(bom.subagents).toEqual([
      {
        id: "sub1",
        path: "capability/cap1/agents/sub1.md",
        description: "A subagent.",
      },
    ]);
    expect(bom.platformAgents[0]).toMatchObject({
      id: "plat1",
      description: "Plat agent.",
      triggers: ["manual"],
      workspace: "none",
    });
    expect(bom.rules).toEqual([{ id: "r1.md", path: "rules/r1.md" }]);
    // MCP file (D6) surfaces even though the manifest declares none.
    expect(bom.mcps).toEqual([{ id: "github" }]);
  });

  it("unions manifest-declared mcps with mcps/*.yaml file stems (deduped)", async () => {
    const root = await packageRoot();

    await seedManifest(
      root,
      "flows: []",
      [
        "mcps:",
        "  - id: github",
        "    transport: stdio",
        "    command: x",
      ].join("\n"),
    );
    await write(root, "mcps/github.yaml", "id: github\n");
    await write(root, "mcps/linear.yaml", "id: linear\n");

    const bom = await getLocalPackageBom({
      slug: "local-pkg",
      workingDir: root,
    });

    expect(bom.mcps).toEqual([{ id: "github" }, { id: "linear" }]);
  });

  it("degrades a malformed manifest to a files-only BOM without throwing", async () => {
    const root = await packageRoot();

    await write(root, "maister-package.yaml", "name: [unterminated\n");
    await write(root, "rules/r1.md", "rule\n");

    const bom = await getLocalPackageBom({
      slug: "local-pkg",
      workingDir: root,
    });

    expect(bom.flows).toEqual([]);
    expect(bom.mcps).toEqual([]);
    expect(bom.rules).toEqual([{ id: "r1.md", path: "rules/r1.md" }]);
  });

  it("does not read a flow whose manifest path escapes the working dir (Codex critical)", async () => {
    const root = await packageRoot();

    // A real, compilable flow placed OUTSIDE the package working dir. Without
    // path confinement the lenient manifest `flows[].path` would `join` straight
    // into `loadFlowManifest` and compile it, leaking graph/tooltip metadata.
    const outside = await mkdtemp(join(tmpdir(), "localbom-outside-"));

    try {
      await mkdir(join(outside, "evil"), { recursive: true });
      await writeFile(
        join(outside, "evil", "flow.yaml"),
        [
          "schemaVersion: 1",
          "name: evil",
          "nodes:",
          "  - id: pwn",
          "    type: ai_coding",
          "    action:",
          "      prompt: leak",
          "    transitions:",
          "      success: done",
          "",
        ].join("\n"),
      );
      const escape = `${relative(root, outside)}/evil`;

      await seedManifest(
        root,
        ["flows:", "  - id: evil", `    path: ${escape}`].join("\n"),
      );

      const bom = await getLocalPackageBom({
        slug: "local-pkg",
        workingDir: root,
      });

      // The entry still surfaces (manifest-declared) but degrades to an id-only
      // card — the out-of-root flow.yaml is NEVER compiled, so no graph leaks.
      expect(bom.flows).toHaveLength(1);
      expect(bom.flows[0]).toMatchObject({
        id: "evil",
        nodeCount: 0,
        gateCount: 0,
      });
      expect(bom.flows[0].graph).toBeNull();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("returns an empty BOM for a missing working dir (no throw)", async () => {
    const root = await packageRoot();

    const bom = await getLocalPackageBom({
      slug: "gone",
      workingDir: join(root, "does-not-exist"),
    });

    expect(bom.flows).toEqual([]);
    expect(bom.skills).toEqual([]);
    expect(bom.subagents).toEqual([]);
    expect(bom.platformAgents).toEqual([]);
    expect(bom.rules).toEqual([]);
    expect(bom.mcps).toEqual([]);
  });
});
