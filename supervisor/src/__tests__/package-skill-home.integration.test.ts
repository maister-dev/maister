import type { AddressInfo } from "node:net";

import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { expect, it, vi } from "vitest";

import { preparePackageSkillHome } from "../package-skill-home";
import { SupervisorError, type StartSessionRequest } from "../types";

import {
  packageSkillManifestDigest,
  packageSkillTreeDigest,
} from "../../../runtime/package-skill-tree";

import {
  adoptDirectory,
  bootHost,
  createEnvelope,
  createSession,
  fenceFor,
  postJson,
} from "./_fixtures/boot-host";

it("IT-CAP-04 sends distinct ACP IDs, progressive discovery companions and selected MCPs to overlapping session agents", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "maister-caps-host-"));
  const log = path.join(root, "invocations.jsonl");
  const host = await bootHost({
    runtimeRoot: root,
    fixtureArgs: [
      "--inspect-package-skills",
      "--invocation-log",
      log,
      "--supports-resume",
    ],
  });
  const called: string[] = [];
  const endpoint = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();

      return;
    }
    const server = new Server(
      { name: "package-witness", version: "1" },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "read_companion",
          inputSchema: {
            type: "object",
            properties: { value: { type: "string" } },
            required: ["value"],
          },
        },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      called.push(req.url + ":" + params.arguments?.value);

      return { content: [{ type: "text", text: "accepted" }] };
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    await server.connect(transport);
    await transport.handleRequest(req, res);
    await server.close();
  });

  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  try {
    const runId = "scoped-run",
      fence = fenceFor(host, runId);
    const cwd = path.join(root, "checkout");

    await adoptDirectory(host, fence, { dir: cwd });
    const inputs = await Promise.all(
      ["design", "build"].map(async (slug) => {
        const dir = path.join(
          cwd,
          ".maister",
          "capabilities",
          runId,
          slug,
          "package-skills",
        );

        await mkdir(path.join(dir, slug), { recursive: true });
        await writeFile(path.join(dir, slug, "SKILL.md"), "Read companion.md");
        await writeFile(path.join(dir, slug, "companion.md"), slug);

        return {
          nodeAttemptId: slug,
          sessionName: "bound-" + slug,
          stepId: slug,
          executor: { agent: "claude", model: "test" },
          packageSkillView: { skillsDigest: await packageSkillTreeDigest(dir) },
          mcpServers: [
            {
              name: slug,
              transport: "http",
              url: `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/${slug}`,
              headers: {},
            },
          ],
        };
      }),
    );
    const sessions = await Promise.all(
      inputs.map((input) => createSession(host, fence, input)),
    );

    expect(new Set(sessions.map((s) => s.acpSessionId)).size).toBe(2);
    expect(called.sort()).toEqual(["/build:build", "/design:design"]);
    const discoveries = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.method === "native-discovery");

    expect(new Set(discoveries.map((d) => d.home)).size).toBe(2);
    expect(discoveries.map(({ skills, mcps }) => ({ skills, mcps }))).toEqual(
      expect.arrayContaining(
        ["build", "design"].map((slug) => ({
          skills: [{ slug, companion: slug }],
          mcps: [slug],
        })),
      ),
    );
    const resumed = await createSession(host, fence, {
      ...inputs[0],
      resumeSessionId: sessions[0]!.acpSessionId,
    });

    expect(resumed.acpSessionId).toBe(sessions[0]!.acpSessionId);

    const privateHome = discoveries.find(
      (entry) => entry.skills[0]?.slug === "design",
    )!.home;

    await rm(path.join(privateHome, "skills"), { recursive: true });
    const rejected = await postJson(
      `${host.url}/sessions`,
      await createEnvelope(host, fence, {
        ...inputs[0],
        resumeSessionId: sessions[0]!.acpSessionId,
      }),
    );

    expect(rejected).toMatchObject({
      body: {
        code: "PRECONDITION",
        details: {
          reason: "package_skill_view_integrity",
          sessionCreateQuiescence: { version: 1, process: "not_started" },
        },
      },
    });
  } finally {
    await host.stop();
    endpoint.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      endpoint.close((err) => (err ? reject(err) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses Stage C/D addressed package-skill-home for agy with PRECONDITION through POST /sessions (ADR-239)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "maister-agy-skill-home-"));
  const host = await bootHost({ runtimeRoot: root });

  try {
    const runId = "run-agy-1";
    const fence = fenceFor(host, runId);
    const cwd = path.join(root, "checkout");
    const skillDir = path.join(
      cwd,
      ".maister",
      "capabilities",
      runId,
      "design",
      "package-skills",
    );

    await mkdir(path.join(skillDir, "design"), { recursive: true });
    await writeFile(path.join(skillDir, "design", "SKILL.md"), "Design skill");
    await adoptDirectory(host, fence, { dir: cwd });

    const res = await postJson(
      `${host.url}/sessions`,
      await createEnvelope(host, fence, {
        nodeAttemptId: "design",
        sessionName: "bound-design",
        stepId: "design",
        executor: { agent: "agy", model: "gemini-4-neon" },
        packageSkillView: {
          skillsDigest: await packageSkillTreeDigest(skillDir),
        },
      }),
    );

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "PRECONDITION",
      details: {
        reason: "unsupported_adapter_skill_discovery",
        adapter: "agy",
        sessionCreateQuiescence: { version: 1, process: "not_started" },
      },
    });

    const treeDigest = await packageSkillTreeDigest(skillDir);

    await expect(
      preparePackageSkillHome(
        {
          executionWorkspaceId: "ws_123",
          stepId: "design",
          executor: { agent: "agy", model: "gemini-4-neon" },
          addressedPackageSkills: [
            {
              slug: "design",
              treeDigest,
            },
          ],
        } as StartSessionRequest,
        {
          executionWorkspaceId: "ws_123",
          projectSlug: "demo",
          runId,
          cwd,
          runDir: path.join(root, "runs", runId),
          logPath: path.join(root, "runs", runId, "design.log"),
          ownershipKind: "host_owned",
          contextMounts: [],
          addressedPackageSkills: [
            {
              slug: "design",
              treeDigest,
              instructionPath: "skills/design/SKILL.md",
              async *readFiles() {
                yield {
                  path: "SKILL.md",
                  bytes: Buffer.from("Design skill", "utf8"),
                };
              },
            },
          ],
        },
      ),
    ).rejects.toMatchObject({
      name: SupervisorError.name,
      code: "PRECONDITION",
      message: "Unsupported adapter skill discovery",
      details: {
        reason: "unsupported_adapter_skill_discovery",
        adapter: "agy",
      },
    });
  } finally {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});

it("reuses Gemini credentials only while settings still points to the configured home", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "maister-gemini-home-"));
  vi.stubEnv("GEMINI_CLI_HOME", root);
  try {
    await mkdir(path.join(root, ".gemini"));
    await writeFile(path.join(root, ".gemini", "settings.json"), "{}");
    const prepare = () => preparePackageSkillHome({
      executionWorkspaceId: "ws_gemini",
      stepId: "step",
      executor: { agent: "gemini", model: "test" },
      addressedPackageSkills: [],
    } as StartSessionRequest, {
      executionWorkspaceId: "ws_gemini", projectSlug: "demo",
      runId: "demo", cwd: root, runDir: root, logPath: path.join(root, "step.log"),
      ownershipKind: "host_owned", contextMounts: [], addressedPackageSkills: [],
    });
    const home = await prepare();
    await expect(prepare()).resolves.toEqual(home);
    const settings = path.join(home.GEMINI_CLI_HOME!, ".gemini", "settings.json");
    await unlink(settings);
    await symlink(path.join(root, "untrusted.json"), settings);
    await expect(prepare()).rejects.toMatchObject({ details: { reason: "package_skill_view_integrity" } });
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it("IT-DAD-05 materializes only authorized selected skill assets into atomic isolated homes and refuses hooks, foreign agents, unsafe paths, and digest mismatches", async () => {
  const { readdir } = await import("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "maister-dad05-skill-home-"));

  try {
    const runId = "run-dad05";
    const runDir = path.join(root, "runs", runId);
    const cwd = path.join(root, "checkout");

    await mkdir(runDir, { recursive: true });
    await mkdir(cwd, { recursive: true });

    // Build a legitimate selected skill source with a relative companion file.
    const goodSourceDir = path.join(root, "good-skill");

    await mkdir(path.join(goodSourceDir, "refs"), { recursive: true });
    await writeFile(path.join(goodSourceDir, "SKILL.md"), "# Good Skill\n");
    await writeFile(
      path.join(goodSourceDir, "refs", "checklist.md"),
      "Verify invariants.\n",
    );
    const goodDigest = await packageSkillTreeDigest(goodSourceDir);

    const baseWorkspace = {
      executionWorkspaceId: "ws_dad05",
      projectSlug: "demo",
      runId,
      cwd,
      runDir,
      logPath: path.join(runDir, "step.log"),
      ownershipKind: "host_owned" as const,
      contextMounts: [],
    };

    // 1. Valid addressed skill home succeeds atomically with exact digest and companion.
    const validEnv = await preparePackageSkillHome(
      {
        executionWorkspaceId: "ws_dad05",
        stepId: "step-good",
        sessionName: "session-good",
        executor: { agent: "claude", model: "claude-sonnet-4-6" },
        addressedPackageSkills: [{ slug: "good-skill", treeDigest: goodDigest }],
      } as StartSessionRequest,
      {
        ...baseWorkspace,
        addressedPackageSkills: [
          {
            slug: "good-skill",
            treeDigest: goodDigest,
            instructionPath: "skills/good-skill/SKILL.md",
            async *readFiles() {
              yield {
                path: "SKILL.md",
                bytes: Buffer.from("# Good Skill\n", "utf8"),
              };
              yield {
                path: "refs/checklist.md",
                bytes: Buffer.from("Verify invariants.\n", "utf8"),
              };
            },
          },
        ],
      },
    );

    expect(validEnv.CLAUDE_CONFIG_DIR).toBeTruthy();
    const publishedSkillsDir = path.join(validEnv.CLAUDE_CONFIG_DIR!, "skills");

    expect(await readdir(publishedSkillsDir)).toEqual(["good-skill"]);
    expect(
      await readFile(
        path.join(publishedSkillsDir, "good-skill", "refs", "checklist.md"),
        "utf8",
      ),
    ).toBe("Verify invariants.\n");
    expect(
      await packageSkillTreeDigest(
        path.join(publishedSkillsDir, "good-skill"),
      ),
    ).toBe(goodDigest);

    // 2. Forbidden entries (hooks/, hooks.json, agents/, absolute path, traversal)
    // must be refused BEFORE publication with package_skill_view_integrity even
    // when their treeDigest matches the smuggled bytes!
    const { createHash } = await import("node:crypto");
    const sha = (text: string) =>
      createHash("sha256").update(text, "utf8").digest("hex");
    const forbiddenCases = [
      { label: "hooks dir", badPath: "hooks/pre.sh", bytes: "#!/bin/sh\n" },
      { label: "hooks.json", badPath: "hooks.json", bytes: "{}" },
      {
        label: "foreign agents dir",
        badPath: "agents/rogue.md",
        bytes: "rogue agent",
      },
      {
        label: "nested hooks",
        badPath: "refs/hooks/inject.json",
        bytes: "{}",
      },
      { label: "absolute path", badPath: "/etc/passwd", bytes: "root:x:0" },
      {
        label: "parent traversal",
        badPath: "../sibling/leak.txt",
        bytes: "secret",
      },
    ];

    for (const [idx, testCase] of forbiddenCases.entries()) {
      const slug = `bad-skill-${idx}`;
      const skillText = `# ${testCase.label}\n`;
      const matchingDigest =
        testCase.badPath.startsWith("/") || testCase.badPath.startsWith("..")
          ? goodDigest
          : packageSkillManifestDigest([
              { path: "SKILL.md", sha256: sha(skillText) },
              { path: testCase.badPath, sha256: sha(testCase.bytes) },
            ]);

      await expect(
        preparePackageSkillHome(
          {
            executionWorkspaceId: "ws_dad05",
            stepId: `step-bad-${idx}`,
            sessionName: `session-bad-${idx}`,
            executor: { agent: "claude", model: "claude-sonnet-4-6" },
            addressedPackageSkills: [{ slug, treeDigest: matchingDigest }],
          } as StartSessionRequest,
          {
            ...baseWorkspace,
            addressedPackageSkills: [
              {
                slug,
                treeDigest: matchingDigest,
                instructionPath: `skills/${slug}/SKILL.md`,
                async *readFiles() {
                  yield {
                    path: "SKILL.md",
                    bytes: Buffer.from(skillText, "utf8"),
                  };
                  yield {
                    path: testCase.badPath,
                    bytes: Buffer.from(testCase.bytes, "utf8"),
                  };
                },
              },
            ],
          },
        ),
      ).rejects.toMatchObject({
        name: SupervisorError.name,
        code: "PRECONDITION",
        details: { reason: "package_skill_view_integrity" },
      });
    }

    // 3. Mismatched tree digest (tampered bytes) must be refused and leave no partial staging dirs.
    await expect(
      preparePackageSkillHome(
        {
          executionWorkspaceId: "ws_dad05",
          stepId: "step-tampered",
          sessionName: "session-tampered",
          executor: { agent: "claude", model: "claude-sonnet-4-6" },
          addressedPackageSkills: [
            { slug: "tampered-skill", treeDigest: goodDigest },
          ],
        } as StartSessionRequest,
        {
          ...baseWorkspace,
          addressedPackageSkills: [
            {
              slug: "tampered-skill",
              treeDigest: goodDigest,
              instructionPath: "skills/tampered-skill/SKILL.md",
              async *readFiles() {
                yield {
                  path: "SKILL.md",
                  bytes: Buffer.from("# TAMPERED BYTES\n", "utf8"),
                };
              },
            },
          ],
        },
      ),
    ).rejects.toMatchObject({
      name: SupervisorError.name,
      code: "PRECONDITION",
      details: { reason: "package_skill_view_integrity" },
    });

    // Confirm adapter-homes contains ONLY the single valid published home (zero leftover .prepare-* dirs).
    const homes = await readdir(path.join(runDir, "adapter-homes"));

    expect(homes).toEqual([path.basename(validEnv.CLAUDE_CONFIG_DIR!)]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
