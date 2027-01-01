import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../../runtime/object-integrity";
import { once } from "node:events";
import { rmSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, expect, it, vi } from "vitest";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import {
  packageSkillTreeDigest,
  type AddressedPackageSkill,
} from "../../../runtime/package-skill-tree";
import { WORKSPACE_CONTEXT_INPUT } from "../../../runtime/workspace-context-input";
import { WORKSPACE_TEMPLATE_CONTEXT_NAME, workspaceEvidenceDigest, type WorkspacePublicationObservation } from "../../../runtime/workspace-prepare";
import type {
  PreparedWorkspace,
  WorkspaceChangeSummary,
  WorkspacePrepareInput,
  WorkspacePrepareReceipt,
} from "../../../runtime/workspace-prepare";

import { installLocalPullRequestProvider, localPullRequestUrl } from "../../test/fixtures/local-pr-provider";

import { HOST_STATE_FILE } from "../host-state";
import { SESSION_PROCESS_GATE_PATH, sessionGateEnvironment } from "../session-process-ownership";
import { workspaceSessionMcpServers } from "../workspace-session-inputs";

import {
  completePrompt,
  createBody,
  envelope,
  postJson,
  silentLogger,
  type BootedHost,
} from "./_fixtures/boot-host";
import { removeIsolationStoreSchema } from "./_fixtures/legacy-host-state";
import { bootTestHost, createRuntimeRoot } from "./_fixtures/owned-runtime";

async function sealInput(
  host: BootedHost,
  owner: WorkspacePrepareReceipt["owner"],
  kind: "capability_profile" | "capability_instructions" | "attachment",
  content: string,
  logicalName = kind === "capability_profile" ? "workspace-inputs.json" : "instructions.md",
): Promise<{ objectId: string; sha256: string }> {
  const objectId = randomUUID();
  const sha256 = createHash("sha256").update(content).digest("hex");
  const fence = {
    hostKey: owner.hostKey,
    runId: owner.runId,
    assignmentId: owner.assignmentId,
    assignmentEpoch: owner.assignmentEpoch,
  };
  const result = await postJson(
    host.url + "/runtime-objects",
    envelope("runtime_object.reserve", fence, {
      objectId,
      kind,
      logicalName,
      mimeType:
        kind === "capability_profile" ? "application/json" : "text/markdown",
      sizeBytes: Buffer.byteLength(content),
      sha256,
      generation: 1,
      retentionClass: "run",
    }),
  );
  expect(result.status).toBe(201);
  const upload = await fetch(
    `${host.url}/runtime-objects/${objectId}/content`,
    {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(Buffer.byteLength(content)),
        "content-digest": `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`,
        "x-maister-command-id": randomUUID(),
        "x-maister-command-issued-at": new Date().toISOString(),
        "x-maister-assignment-id": owner.assignmentId,
        "x-maister-assignment-epoch": String(owner.assignmentEpoch),
        "x-maister-object-generation": "1",
        "x-maister-sha256": sha256,
      },
      body: content,
    },
  );
  expect(upload.status).toBe(200);
  await upload.body?.cancel();
  return { objectId, sha256 };
}

it("IT-RPW-05 IT-EDGE-RPW-03 IT-EDGE-RPC-02 C-07/C-08 materializes sealed inputs and executes bounded addressed workloads", async () => {
  const verifyNativeWrites =
    process.platform === "darwin" ||
    process.env.MAISTER_TEST_ADDRESSED_READ_ONLY === "1";
  const root = await createRuntimeRoot("stage-c-workspace-inputs-");
  const contextSource = join(root, "context-source");
  git(root, "init", "-b", "main", contextSource);
  await writeFile(join(contextSource, "context.md"), "# pinned context");
  git(contextSource, "add", "--", "context.md");
  git(contextSource, "commit", "-m", "context");
  const contextRevision = git(contextSource, "rev-parse", "HEAD");
  vi.stubEnv(
    "MAISTER_WORKSPACE_REPOSITORIES",
    JSON.stringify({ "sibling-id": contextSource }),
  );
  const host = await bootTestHost({
    runtimeRoot: root,
    fixture: "mock-acp-record-newsession.mjs",
  });
  const inputDigest = "8".repeat(64);
  const prepared = await prepareAndRead(host, {
    mode: "emptyDirectory",
    inputDigest,
  });
  if (prepared.phase !== "completed")
    throw new Error("workspace preparation did not complete");
  const { handle, generation } = prepared.result.workspace;
  const owned = host.hostState.getWorkspace(handle);
  if (!owned) throw new Error("missing addressed workspace");
  const contexts = join(root, ".maister", owned.projectSlug, "runs", owned.runId, "context");
  const premature = await postJson(
    host.url + "/sessions",
    envelope("session.create", prepared.owner, createBody(handle)),
  );
  expect(premature).toMatchObject({
    status: 409,
    body: { details: { reason: "workspace_preparation_pending" } },
  });
  expect(host.registry.list()).toEqual([]);
  const bytes = "# frozen instructions\n";
  const skillPath = "bundles/0/skills/pinned-skill/SKILL.md";
  const sealed = await sealInput(
    host,
    prepared.owner,
    "capability_instructions",
    bytes,
  );
  const selectedPath = "bundles/2/skills/pinned-skill/SKILL.md";
  const selectedCompanionPath = "bundles/2/skills/pinned-skill/references/companion.md";
  const privateSkillPath = "bundles/2/skills/private-skill/SKILL.md";
  const selected = await sealInput(
    host,
    prepared.owner,
    "capability_instructions",
    "---\nname: pinned-skill\ndescription: Selected.\n---\n# selected instructions",
  );
  const companion = await sealInput(
    host,
    prepared.owner,
    "capability_instructions",
    "selected companion",
  );
  const privateSkill = await sealInput(
    host,
    prepared.owner,
    "capability_instructions",
    "# unrelated skill",
  );
  const context = await sealInput(
    host,
    prepared.owner,
    "capability_instructions",
    JSON.stringify(verifyNativeWrites ? [
      {
        stepId: "step-1",
        repositoryId: "sibling-id",
        slug: "sibling",
        ref: "main",
        declaredRef: null,
        commit: contextRevision,
      },
    ] : []),
  );
  const workload = await sealInput(
    host,
    prepared.owner,
    "capability_instructions",
    JSON.stringify([
      {
        id: "flow:setup",
        workload: "setup",
        command: "bash ./setup.sh",
        timeoutMs: 5000,
        flowAssets: true,
        flowSetup: "frozen-revision",
      },
      {
        id: "prepared-asset-check",
        workload: "check",
        command: 'cat "$MAISTER_FLOW_DIR/generated.txt"',
        timeoutMs: 5000,
        flowAssets: true,
        flowSetup: "frozen-revision",
      },
      {
        id: "project-check",
        workload: "check",
        command: [
          ...(verifyNativeWrites ? [
            `for checkout in ${JSON.stringify(contexts)}/*; do`,
            '  test "$(cat "$checkout/context.md")" = "# pinned context" || exit 61',
            '  if touch "$checkout/workload-write"; then exit 62; fi',
            '  if git -C "$checkout" update-ref refs/heads/workload-write HEAD; then exit 63; fi',
            '  if mv "$checkout" "$checkout-moved"; then exit 64; fi',
            "done",
          ] : []),
          "printf '%s' '\"local check\"'; test -z \"${UNRELATED_MCP_TOKEN:-}\"",
        ].join("\n"),
        timeoutMs: 5000,
        structuredOutput: "json",
      },
      {
        id: "long-check",
        workload: "check",
        command: "printf 'partial stdout'; : > .fixture-ready; sleep 15",
        timeoutMs: 20_000,
      },
      {
        id: "templated-check",
        workload: "check",
        command: `printf '%s' '{{ task.title }}-{{ env.UNRELATED_MCP_TOKEN ?? "filtered" }}'; : > .template-started`,
        timeoutMs: 5_000,
      },
      {
        id: "read-answer",
        workload: "check",
        command: 'test "$(cat "$MAISTER_ANSWER_LAYOUT")" = "sealed correction" && ! (printf bad > "$MAISTER_ANSWER_LAYOUT") && printf "file checked"',
        timeoutMs: 5_000,
        answerAliases: ["LAYOUT"],
      },
      {
        id: "timed-check",
        workload: "check",
        command: "sleep 15",
        timeoutMs: 500,
      },
      {
        id: "invalid-output-check",
        workload: "check",
        command: "printf 'not json'; exit 42",
        timeoutMs: 5000,
        structuredOutput: "json",
      },
      {
        id: "oversized-check",
        workload: "check",
        command: "head -c 4194305 /dev/zero",
        timeoutMs: 5000,
      },
    ]),
  );
  const setup = await sealInput(
    host,
    prepared.owner,
    "capability_instructions",
    "printf ready >> generated.txt\n",
  );
  await writeFile(join(contextSource, "context.md"), "# newer context");
  git(contextSource, "add", "--", "context.md");
  git(contextSource, "commit", "-m", "advance context");
  const manifest = await sealInput(
    host,
    prepared.owner,
    "capability_profile",
    JSON.stringify({
      version: 1,
      workspaceInputDigest: inputDigest,
      files: [
        { path: skillPath, ...sealed },
        { path: selectedPath, ...selected },
        { path: selectedCompanionPath, ...companion },
        { path: privateSkillPath, ...privateSkill },
        { path: WORKSPACE_CONTEXT_INPUT, ...context },
        { path: "workload-declarations.json", ...workload },
        { path: "flow/setup.sh", ...setup },
      ],
    }),
  );
  const commandId = randomUUID();
  const request = {
    workspaceProtocol: 1,
    command: {
      id: commandId,
      kind: "workspace.materialize",
      issuedAt: new Date().toISOString(),
    },
    owner: prepared.owner,
    payload: {
      generation,
      manifestDigest: manifest.sha256,
      objects: [manifest, sealed, selected, companion, privateSkill, context, workload, setup],
    },
  };
  const route = `/v1/workspaces/${handle}/materialization`;
  const tampered = randomUUID();
  const tamperedRequest = {
    ...request,
    command: { ...request.command, id: tampered },
    payload: {
      ...request.payload,
      objects: [
        manifest,
        { ...sealed, sha256: "0".repeat(64) },
        selected,
        companion,
        privateSkill,
        context,
        workload,
        setup,
      ],
    },
  };
  expect((await addressedRequest(host, route, tamperedRequest)).status).toBe(
    202,
  );
  await vi.waitFor(async () => {
    const response = await addressedRequest(host, `/v1/commands/${tampered}`);
    expect(await response.json()).toMatchObject({
      phase: "rejected",
      refusal: { details: { reason: "workspace_rejected" } },
    });
  }, { timeout: 10_000 });
  expect(
    host.hostState.getWorkspaceExecutionState(handle)?.materializationDigest,
  ).toBeNull();
  {
    // Hold the real publication lock across Stop. Only the original command's abandoned staging is disposable.
    const interrupted = { ...request, command: { ...request.command, id: randomUUID() } };
    const inputs = join(root, ".maister", owned.projectSlug, "runs", owned.runId, "inputs");
    await mkdir(inputs, { recursive: true });
    const sibling = await mkdtemp(join(inputs, ".staging-"));
    const mutex = new DatabaseSync(join(inputs, "generation.mutex.sqlite"));
    let partial = "";
    try {
      mutex.exec("BEGIN IMMEDIATE");
      expect((await addressedRequest(host, route, interrupted)).status).toBe(202);
      const pending = host.hostState.getReceipt(interrupted.command.id);
      const stage = (pending?.body as { inputStagingId?: string }).inputStagingId;
      if (!stage) throw new Error("Missing durable input staging owner");
      partial = join(inputs, ".staging-" + stage);
      await mkdir(partial);
      await writeFile(join(partial, "partial"), "incomplete");
      expect((await addressedRequest(host, route + "/stop", interrupted)).status).toBe(202);
      expect(host.hostState.getReceipt(interrupted.command.id)).toMatchObject({
        phase: "accepted", body: { preparationStopped: true },
      });
    } finally {
      mutex.close();
    }
    expect(await waitForWorkspaceReceipt(host, interrupted.command.id)).toMatchObject({
      phase: "rejected", refusal: { details: { reason: "addressed_stop_before_workspace_delivery" } },
    });
    await expect(stat(partial)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(sibling)).isDirectory()).toBe(true);
    expect(host.hostState.getWorkspaceExecutionState(handle)?.materializationDigest).toBeNull();
  }
  // Interrupt after atomic publication but before the generation is recorded.
  // Recovery must verify that directory under the same command and assignment.
  const interruptedRecord = vi
    .spyOn(host.hostState, "recordWorkspaceMaterialization")
    .mockImplementationOnce(() => {
      throw Object.assign(new Error("materialization write interrupted"), {
        code: "EIO",
      });
    });

  try {
    const first = await addressedRequest(host, route, request);

    expect(first.status).toBe(202);
    await first.body?.cancel();
    await vi.waitFor(() => expect(interruptedRecord).toHaveBeenCalledOnce(), {
      timeout: 10_000,
    });
    expect(host.hostState.getReceipt(commandId)).toMatchObject({
      phase: "accepted",
      body: { inputStagingId: expect.any(String) },
    });
    expect(
      host.hostState.getWorkspaceExecutionState(handle)?.materializationDigest,
    ).toBeNull();
  } finally {
    interruptedRecord.mockRestore();
  }
  const accepted = await addressedRequest(host, route, request);
  expect(accepted.status).toBe(202);
  await accepted.body?.cancel();
  const receipt = await vi.waitFor(async () => {
    const response = await addressedRequest(host, `/v1/commands/${commandId}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      phase: "completed",
      operationId: "stageCMaterialize",
      result: {
        generation,
        inputGeneration: 1,
        manifestDigest: manifest.sha256,
      },
    });
    return body;
  }, { timeout: 10_000 });
  // IT-EDGE-RPC-02. A Stage C receipt cannot be read or retired via the ordinary ledger.
  const ordinary = await addressedRequest(host, `/commands/${commandId}`);
  expect(ordinary.status).toBe(404);
  const retirement = await addressedRequest(host, `/commands/${commandId}/retirement`, {
    expectedPhase: "completed",
    expectedRequestSha256: null,
    assignmentEpoch: request.owner.assignmentEpoch,
  });
  expect(retirement.status).toBe(409);
  expect(await retirement.json()).toMatchObject({ details: { reason: "identity_mismatch" } });
  const workspace = host.hostState.getWorkspace(handle);
  if (!workspace) throw new Error("prepared workspace does not exist");
  const file = join(workspace.runDir, "inputs", manifest.sha256, skillPath);
  expect(await readFile(file, "utf8")).toBe(bytes);
  expect((await stat(file)).mode & 0o222).toBe(0);
  const replay = await addressedRequest(host, route, request);
  expect(replay.status).toBe(202);
  expect(
    await (await addressedRequest(host, `/v1/commands/${commandId}`)).json(),
  ).toEqual(receipt);
  await chmod(file, 0o600);
  await writeFile(file, "# tampered after materialization");
  await chmod(file, 0o444);
  const changedInput = await postJson(
    host.url + "/sessions",
    envelope("session.create", prepared.owner, createBody(handle)),
  );
  expect(changedInput).toMatchObject({
    status: 409,
    body: { details: { reason: "workspace_input_changed" } },
  });
  await chmod(file, 0o600);
  await writeFile(file, bytes);
  await chmod(file, 0o444);
  const scopedToken = `mai_${"a".repeat(43)}`;
  const configuredFacade = join(root, "fixture-facade");
  vi.stubEnv("MAISTER_MCP_FACADE_COMMAND", configuredFacade);
  vi.stubEnv("MAISTER_API_BASE_URL", undefined);
  const connectorOrigin = "https://workspace-web.example.test";
  const enrollmentFacade = {
    name: "maister",
    transport: "stdio",
    platformOrigin: "maister_facade",
    env: {
      MAISTER_API_BASE_URL: connectorOrigin,
      MAISTER_PROJECT_TOKEN: scopedToken,
      MAISTER_MCP_TOOLSET: "scratch-ask",
    },
  } as const;
  expect(workspaceSessionMcpServers(host.hostState, handle, [enrollmentFacade], connectorOrigin))
    .toEqual([{ ...enrollmentFacade, command: configuredFacade, args: ["--stdio"] }]);
  expect(() => workspaceSessionMcpServers(host.hostState, handle, [enrollmentFacade], "http://workspace-web.example.test"))
    .toThrow(/configured Web origin/u);
  vi.stubEnv("MAISTER_API_BASE_URL", connectorOrigin);
  const wrongWeb = await postJson(
    host.url + "/sessions",
    envelope(
      "session.create",
      prepared.owner,
      createBody(handle, {
        mcpServers: [
          {
            name: "maister",
            transport: "stdio",
            platformOrigin: "maister_facade",
            env: {
              MAISTER_API_BASE_URL: "https://another-web.example.test",
              MAISTER_PROJECT_TOKEN: scopedToken,
            },
          },
        ],
      }),
    ),
  );
  expect(wrongWeb).toMatchObject({
    status: 409,
    body: { details: { reason: "workspace_rejected" } },
  });
  expect(host.registry.list()).toEqual([]);
  const record = join(root, "newsession-record.json");
  const recordedPrompt = join(root, "prompt-record.json");
  vi.stubEnv("MOCK_ACP_NEWSESSION_RECORD_PATH", record);
  vi.stubEnv("MOCK_ACP_PROMPT_RECORD_PATH", recordedPrompt);
  vi.stubEnv("UNRELATED_MCP_TOKEN", "fixture-private-value");
  const spawned = await postJson(
    host.url + "/sessions",
    envelope(
      "session.create",
      prepared.owner,
      createBody(handle, {
        stepId: verifyNativeWrites ? "step-1" : "no-sibling",
        executor: {
          agent: "claude",
          model: "claude-sonnet-4-6",
          env: {
            MOCK_ACP_NEWSESSION_RECORD_PATH: record,
            MOCK_ACP_PROMPT_RECORD_PATH: recordedPrompt,
            MOCK_ACP_ENV_PROBE: "UNRELATED_MCP_TOKEN",
            ...(verifyNativeWrites ? { MOCK_ACP_PROBE_CONTEXT_WRITE: "1" } : {}),
          },
        },
        mcpServers: [
          {
            name: "maister",
            transport: "stdio",
            platformOrigin: "maister_facade",
            command: "/manager/unused-facade",
            args: ["--manager-path"],
            env: {
              MAISTER_API_BASE_URL: "https://workspace-web.example.test",
              MAISTER_PROJECT_TOKEN: scopedToken,
              MAISTER_MCP_TOOLSET: "project-run",
              UNRELATED_MCP_TOKEN: "env:UNRELATED_MCP_TOKEN",
            },
          },
        ],
      }),
    ),
  );
  expect(spawned.status).toBe(201);
  if (verifyNativeWrites) {
    const mounts = host.registry.get(String(spawned.body.sessionId))?.record
      .contextMounts;
    expect(mounts).toMatchObject([{ slug: "sibling", commit: contextRevision }]);
    const mounted = mounts?.[0]?.path;
    if (!mounted)
      throw new Error("addressed session did not receive its declared sibling");
    const denied = process.platform === "darwin" ? "EPERM" : "EROFS";
    expect(JSON.parse(await readFile(record, "utf8"))).toMatchObject({
      nativeContextWrites: { checkout: denied, git: denied },
    });
    expect(await readFile(join(mounted, "context.md"), "utf8")).toBe(
      "# pinned context",
    );
    expect((await stat(join(mounted, "context.md"))).mode & 0o222).toBe(0);
  }
  const prompt = await completePrompt(
    host,
    String(spawned.body.sessionId),
    envelope("session.prompt", prepared.owner, {
      stepId: verifyNativeWrites ? "step-1" : "no-sibling",
      prompt: "Follow the packaged skill.",
    }),
  );
  expect(prompt.status).toBe(200);
  expect(await readFile(recordedPrompt, "utf8")).toContain(skillPath);
  const selectedRoot = join(workspace.runDir, "inputs", manifest.sha256, "bundles", "2", "skills", "pinned-skill");
  const selection = {
    slug: "pinned-skill",
    treeDigest: await packageSkillTreeDigest(selectedRoot),
  };
  const rejectedSelection = await postJson(
    host.url + "/sessions",
    envelope("session.create", prepared.owner, createBody(handle, {
      addressedPackageSkills: [{ ...selection, treeDigest: "0".repeat(64) }],
    })),
  );
  expect(rejectedSelection).toMatchObject({
    status: 409,
    body: {
      details: {
        reason: "package_skill_view_integrity",
        sessionCreateQuiescence: { version: 1, process: "not_started" },
      },
    },
  });
  const scopedRecord = join(root, "scoped-newsession-record.json");
  const scopedPromptRecord = join(root, "scoped-prompt-record.json");

  const aliases = [
    { version: 1, packageName: "pack", alias: "pack-s-pinned-skill" },
    { version: 1, packageName: "pack-s", alias: "pack-ss-s-pinned-skill" },
  ] as const;
  const namespaced = aliases.map((projection) => ({
    ...selection,
    projection,
  }));

  for (const addressedPackageSkills of [
    [{ ...selection, projection: { ...aliases[0], alias: "forged" } }],
    [namespaced[0], namespaced[0]],
  ]) {
    const rejected = await postJson(
      host.url + "/sessions",
      envelope(
        "session.create",
        prepared.owner,
        createBody(handle, { addressedPackageSkills }),
      ),
    );

    expect(rejected).toMatchObject({
      status: 409,
      body: {
        code: "PRECONDITION",
        message: expect.stringContaining("addressedPackageSkills"),
      },
    });
  }
  const scopes: AddressedPackageSkill[][] = [[selection], [], namespaced];

  for (const addressedPackageSkills of scopes) {
    const stepId =
      addressedPackageSkills === namespaced
        ? "namespaced"
        : addressedPackageSkills.length
          ? "scoped"
          : "empty";
    const scoped = await postJson(
      host.url + "/sessions",
      envelope(
        "session.create",
        prepared.owner,
        createBody(handle, {
          stepId,
          addressedPackageSkills,
          executor: {
            agent: "claude",
            model: "claude-sonnet-4-6",
            env: {
              MOCK_ACP_NEWSESSION_RECORD_PATH: scopedRecord,
              MOCK_ACP_PROMPT_RECORD_PATH: scopedPromptRecord,
              MOCK_ACP_RECORD_PACKAGE_SKILLS: "1",
            },
          },
        }),
      ),
    );
    expect(scoped.status).toBe(201);
    const discovered = JSON.parse(
      await readFile(scopedRecord, "utf8"),
    ).packageSkills;

    expect(discovered).toHaveLength(addressedPackageSkills.length);
    for (const skill of addressedPackageSkills) {
      const slug = skill.projection?.alias ?? skill.slug;

      expect(discovered).toContainEqual({
        slug,
        instructions: expect.stringContaining(`name: ${slug}\n`),
        companion: "selected companion",
      });
    }
    const scopedPrompt = await completePrompt(
      host,
      String(scoped.body.sessionId),
      envelope("session.prompt", prepared.owner, {
        stepId,
        prompt: "Use the selected package scope.",
      }),
    );
    expect(scopedPrompt.status).toBe(200);
    const recorded = await readFile(scopedPromptRecord, "utf8");

    if (addressedPackageSkills === namespaced) {
      expect(recorded).not.toContain(selectedPath);
      for (const { alias } of aliases)
        expect(recorded).toContain(`skills/${alias}/SKILL.md`);
      expect(await packageSkillTreeDigest(selectedRoot)).toBe(
        selection.treeDigest,
      );
    } else if (addressedPackageSkills.length)
      expect(recorded).toContain(selectedPath);
    else expect(recorded).not.toContain("## Packaged skills");
    expect(recorded).not.toContain(skillPath);
    expect(recorded).not.toContain(privateSkillPath);
  }

  const checkCommandId = randomUUID();
  const check = await addressedRequest(
    host,
    `/v1/workspaces/${handle}/commands`,
    {
      workspaceProtocol: 1,
      command: {
        id: checkCommandId,
        kind: "workspace.run",
        issuedAt: new Date().toISOString(),
      },
      owner: prepared.owner,
      payload: {
        generation,
        workload: "check",
        declarationId: "project-check",
        inputGeneration: 1,
        inputDigest: manifest.sha256,
      },
    },
  );
  expect(check.status).toBe(202);
  await check.body?.cancel();
  const checked = await vi.waitFor(async () => {
    const result = await addressedRequest(
      host,
      `/v1/commands/${checkCommandId}`,
    );
    const body = (await result.json()) as {
      result: { objects: Array<{ objectId: string; sha256: string }> };
    };
    expect(body).toMatchObject({
      phase: "completed",
      operationId: "stageCRunWorkload",
      result: {
        generation,
        exitCode: 0,
        processOutcome: "exited",
        quiescence: "proved",
        checkValidity: "valid",
        outputState: "sealed",
      },
    });
    expect(body).not.toHaveProperty("workspaceProcessRetired");
    return body.result;
  }, { timeout: 10_000 });
  expect(host.hostState.getReceipt(checkCommandId)?.body).toMatchObject({
    workspaceProcessRetired: true,
  });
  const checkOutput = await addressedRequest(
    host,
    `/runtime-objects/${checked.objects[0].objectId}/content`,
  );
  expect(await checkOutput.text()).toBe('"local check"');
  const runAssetWorkload = async (
    workload: "setup" | "check",
    declarationId: string,
  ) => {
    const id = randomUUID();
    const response = await addressedRequest(
      host,
      `/v1/workspaces/${handle}/commands`,
      {
        workspaceProtocol: 1,
        owner: prepared.owner,
        command: { id, kind: "workspace.run", issuedAt: new Date().toISOString() },
        payload: {
          generation,
          workload,
          declarationId,
          inputGeneration: 1,
          inputDigest: manifest.sha256,
        },
      },
    );
    expect(response.status).toBe(202);
    await response.body?.cancel();
    await vi.waitFor(
      () =>
        expect(["completed", "rejected"]).toContain(
          host.hostState.getReceipt(id)?.phase,
        ),
      { timeout: 10_000 },
    );
    return host.hostState.getReceipt(id);
  };
  const unavailable = await runAssetWorkload("check", "prepared-asset-check");
  expect(unavailable).toMatchObject({
    phase: "rejected",
    body: { refusal: { details: { reason: "workspace_setup_unavailable" } } },
  });
  for (const [workload, reused] of [
    ["setup", false],
    ["setup", true],
    ["check", false],
  ] as const) {
    const receipt = await runAssetWorkload(
      workload,
      workload === "setup" ? "flow:setup" : "prepared-asset-check",
    );
    expect(receipt).toMatchObject({
      phase: "completed",
      body: {
        result: {
          exitCode: 0,
          quiescence: "proved",
          ...(reused ? { setupReused: true, objects: [] } : {}),
        },
      },
    });
    if (workload === "check") {
      const first = (receipt?.body as {
        result: { objects: { objectId: string }[] };
      }).result.objects[0];
      const stdout = await addressedRequest(
        host,
        `/runtime-objects/${first.objectId}/content`,
      );
      expect(await stdout.text()).toBe("ready");
    }
  }
  const setupRoot = join(root, ".maister", "flow-setup");
  const completed = (await readdir(setupRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory());
  expect(completed).toHaveLength(1);
  await writeFile(join(setupRoot, completed[0].name, "flow", "generated.txt"), "changed");
  expect(await runAssetWorkload("setup", "flow:setup")).toMatchObject({
    phase: "rejected",
    body: { refusal: { details: { reason: "workspace_setup_unavailable" } } },
  });
  const templateContext = await sealInput(
    host,
    prepared.owner,
    "capability_profile",
    JSON.stringify({
      version: 1,
      declarationId: "templated-check",
      values: { task: { title: "a".repeat(40_000) } },
    }),
    WORKSPACE_TEMPLATE_CONTEXT_NAME,
  );
  const rejectedCheck = randomUUID();
  expect((await addressedRequest(host, `/v1/workspaces/${handle}/commands`, {
    workspaceProtocol: 1,
    command: { id: rejectedCheck, kind: "workspace.run", issuedAt: new Date().toISOString() },
    owner: prepared.owner,
    payload: {
      generation,
      workload: "check",
      declarationId: "templated-check",
      inputGeneration: 1,
      inputDigest: manifest.sha256,
      templateContext,
    },
  })).status).toBe(202);
  await vi.waitFor(async () => {
    const receipt = await addressedRequest(host, `/v1/commands/${rejectedCheck}`);
    expect(await receipt.json()).toMatchObject({
      phase: "rejected",
      refusal: { details: { reason: "workspace_template_context_invalid" } },
    });
  }, { timeout: 10_000 });
  await expect(stat(join(workspace.path, ".template-started"))).rejects.toMatchObject({ code: "ENOENT" });
  const sealedAnswer = await sealInput(
    host, prepared.owner, "attachment", "sealed correction",
    STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
  );
  for (const alias of ["OTHER", "LAYOUT"] as const) {
    const id = randomUUID();
    expect((await addressedRequest(host, `/v1/workspaces/${handle}/commands`, {
      workspaceProtocol: 1,
      command: { id, kind: "workspace.run", issuedAt: new Date().toISOString() },
      owner: prepared.owner,
      payload: { generation, workload: "check", declarationId: "read-answer",
        inputGeneration: 1, inputDigest: manifest.sha256, answerFiles: [{ ...sealedAnswer, alias }] },
    })).status).toBe(202);
    await vi.waitFor(async () => {
      const receipt = await addressedRequest(host, `/v1/commands/${id}`);
      const settled = await receipt.json();
      if (alias === "OTHER")
        expect(settled).toMatchObject({ phase: "rejected", refusal: { details: { reason: "tool_not_declared" } } });
      else
        expect(settled).toMatchObject({ phase: "completed", result: { exitCode: 0, quiescence: "proved" } });
    }, { timeout: 10_000 });
  }
  const longId = randomUUID();
  const runPayload = {
    generation,
    workload: "check",
    declarationId: "long-check",
    inputGeneration: 1,
    inputDigest: manifest.sha256,
  };
  const fencedTarget = randomUUID();
  const stopBeforeDelivery = {
    workspaceProtocol: 1,
    command: {
      id: randomUUID(),
      kind: "workspace.cancel",
      issuedAt: new Date().toISOString(),
    },
    owner: prepared.owner,
    payload: { generation },
  };
  const cancellationPath = `/v1/workspaces/${handle}/commands/${fencedTarget}/cancel`;
  expect((await addressedRequest(host, cancellationPath, stopBeforeDelivery)).status).toBe(202);
  await vi.waitFor(async () => {
    const receipt = await addressedRequest(host, `/v1/commands/${stopBeforeDelivery.command.id}`);
    expect(await receipt.json()).toMatchObject({
      phase: "completed",
      result: { targetCommandId: fencedTarget, quiescence: "proved", objects: [] },
    });
  }, { timeout: 10_000 });
  const cancelReceipt = host.hostState.getReceipt(stopBeforeDelivery.command.id);
  if (
    cancelReceipt?.terminalStreamId &&
    typeof cancelReceipt.terminalSequence === "string"
  ) {
    host.hostState.ackRuntimeEvents(
      cancelReceipt.terminalStreamId,
      cancelReceipt.terminalSequence,
    );
  }
  expect(host.hostState.retireReceipt(stopBeforeDelivery.command.id, {
    expectedRequestSha256: null,
    expectedPhase: "completed",
    assignmentEpoch: prepared.owner.assignmentEpoch,
  })).toMatchObject({ outcome: "retired" });
  const lateWorkRequest = {
    workspaceProtocol: 1,
    command: { id: fencedTarget, kind: "workspace.run", issuedAt: new Date().toISOString() },
    owner: prepared.owner,
    payload: runPayload,
  };
  const lateWork = await addressedRequest(host, `/v1/workspaces/${handle}/commands`, lateWorkRequest);
  expect(lateWork.status).toBe(409);
  expect(await lateWork.json()).toMatchObject({ details: { reason: "workspace_workload_cancelled" } });
  await expect(stat(join(workspace.path, ".fixture-ready"))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await addressedRequest(host, cancellationPath, stopBeforeDelivery)).status).toBe(202);

  const longRoute = `/v1/workspaces/${handle}/commands`;
  const longRequest = {
    workspaceProtocol: 1,
    command: { id: longId, kind: "workspace.run", issuedAt: new Date().toISOString() },
    owner: prepared.owner,
    payload: runPayload,
  };
  const longRun = await addressedRequest(host, longRoute, longRequest);
  expect(longRun.status).toBe(202);
  await vi.waitFor(() => {
    expect(host.hostState.getReceipt(longId)?.body).toMatchObject({
      workspaceProcess: { group: expect.any(Number) },
    });
  }, { timeout: 10_000 });
  await vi.waitFor(async () => {
    expect((await stat(join(workspace.path, ".fixture-ready"))).isFile()).toBe(
      true,
    );
  }, { timeout: 10_000 });
  const cancelId = randomUUID();
  const cancelRoute = `${longRoute}/${longId}/cancel`;
  const cancelRequest = {
    workspaceProtocol: 1,
    command: { id: cancelId, kind: "workspace.cancel", issuedAt: new Date().toISOString() },
    owner: prepared.owner,
    payload: { generation },
  };
  const persist = host.hostState.putReceiptWithRuntimeEvent.bind(host.hostState);
  const uncertain = vi.spyOn(host.hostState, "putReceiptWithRuntimeEvent").mockImplementation((row, event) => {
    if (row.commandId !== longId && row.commandId !== cancelId) return persist(row, event);
    const body = row.body as { result: Record<string, unknown> };
    const result = { ...body.result, quiescence: "uncertain" };
    const outcomeSha256 = workspaceEvidenceDigest({ result });

    return persist({ ...row, body: { ...body, workspaceProcessRetired: false, result, outcomeSha256 } }, {
      ...event,
      draft: { ...event.draft, payload: { ...event.draft.payload, outcomeSha256 } },
    });
  });
  const cancellation = await addressedRequest(host, cancelRoute, cancelRequest);
  expect(cancellation.status).toBe(202);
  const historical = await vi.waitFor(async () => {
    const settled = await (await addressedRequest(host, `/v1/commands/${cancelId}`)).json() as { eventId: string };
    expect(settled).toMatchObject({
      phase: "completed",
      operationId: "stageCCancelWorkload",
      result: { targetCommandId: longId, quiescence: "uncertain" },
    });

    return settled;
  }, { timeout: 10_000 });
  uncertain.mockRestore();
  const priorWorkload = await (await addressedRequest(host, `/v1/commands/${longId}`)).json() as { eventId: string };
  expect((await addressedRequest(host, cancelRoute, cancelRequest)).status).toBe(202);
  await vi.waitFor(async () => {
    const settled = await (await addressedRequest(host, `/v1/commands/${cancelId}`)).json();
    expect(settled).toMatchObject({
      result: { targetCommandId: longId, quiescence: "proved" },
      eventId: expect.not.stringMatching(historical.eventId),
    });
  }, { timeout: 10_000 });
  expect(await (await addressedRequest(host, `/v1/commands/${cancelId}?eventId=${historical.eventId}`)).json()).toEqual(historical);
  const interrupted = (await (
    await addressedRequest(host, `/v1/commands/${longId}`)
  ).json()) as {
    result: { objects: { objectId: string }[] };
  };
  expect(interrupted).toMatchObject({
    phase: "completed",
    eventId: expect.not.stringMatching(priorWorkload.eventId),
    result: { processOutcome: "cancelled", quiescence: "proved" },
  });
  expect(await (await addressedRequest(host, `/v1/commands/${longId}?eventId=${priorWorkload.eventId}`)).json()).toEqual(priorWorkload);
  const partial = await addressedRequest(
    host,
    `/runtime-objects/${interrupted.result.objects[0].objectId}/content`,
  );
  expect(await partial.text()).toBe("partial stdout");
  for (const [declarationId, result] of [
    ["timed-check", { processOutcome: "timedOut", exitCode: null }],
    [
      "invalid-output-check",
      { processOutcome: "exited", exitCode: 42, checkValidity: "invalid" },
    ],
    ["oversized-check", { outputState: "truncated" }],
  ] as const) {
    const commandId = randomUUID();
    expect(
      (
        await addressedRequest(host, `/v1/workspaces/${handle}/commands`, {
          workspaceProtocol: 1,
          command: {
            id: commandId,
            kind: "workspace.run",
            issuedAt: new Date().toISOString(),
          },
          owner: prepared.owner,
          payload: { ...runPayload, declarationId },
        })
      ).status,
    ).toBe(202);
    await vi.waitFor(async () => {
      expect(
        await (
          await addressedRequest(host, `/v1/commands/${commandId}`)
        ).json(),
      ).toMatchObject({
        phase: "completed",
        result: { ...result, quiescence: "proved" },
      });
    }, { timeout: 10_000 });
  }
  expect(JSON.parse(await readFile(record, "utf8"))).toMatchObject({
    cwd: workspace.path,
    probePresent: false,
    mcpServers: [
      {
        name: "maister",
        command: configuredFacade,
        args: ["--stdio"],
        env: [
          {
            name: "MAISTER_API_BASE_URL",
            value: "https://workspace-web.example.test",
          },
          { name: "MAISTER_PROJECT_TOKEN", value: scopedToken },
          { name: "MAISTER_MCP_TOOLSET", value: "project-run" },
        ],
      },
    ],
  });
  host.hostState.setFence(
    prepared.owner.runId,
    randomUUID(),
    prepared.owner.assignmentEpoch + 1,
  );
  const staleCommandId = randomUUID();
  const stale = await addressedRequest(
    host,
    `/v1/workspaces/${handle}/commands`,
    {
      workspaceProtocol: 1,
      command: {
        id: staleCommandId,
        kind: "workspace.run",
        issuedAt: new Date().toISOString(),
      },
      owner: prepared.owner,
      payload: runPayload,
    },
  );
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    code: "FENCED",
    details: { reason: "assignment_fenced" },
  });
  await host.stop();
  const rebooted = await bootTestHost({ runtimeRoot: root });
  expect(rebooted.hostState.bootId).not.toBe(host.hostState.bootId);
  const replayedLateWork = await addressedRequest(rebooted, `/v1/workspaces/${handle}/commands`, lateWorkRequest);
  expect(replayedLateWork.status).toBe(409);
  expect(await replayedLateWork.json()).toMatchObject({ details: { reason: "workspace_workload_cancelled" } });
  expect(rebooted.hostState.getReceipt(staleCommandId)).toBeNull();
}, 30_000);

afterEach(() => {
  vi.unstubAllEnvs();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=Stage C",
      "-c",
      "user.email=stage-c@example.test",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

it("checks nested worktree content and reports bounded summaries on the owning supervisor", async () => {
  const root = await createRuntimeRoot("stage-c-nested-checkpoint-");
  const repository = join(root, "source");
  git(root, "init", "-b", "main", repository);
  await writeFile(join(repository, "input.txt"), "base\n");
  git(repository, "add", "input.txt");
  git(repository, "commit", "-m", "base");
  const commit = git(repository, "rev-parse", "HEAD");
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: repository }));
  const host = await bootTestHost({ runtimeRoot: root });
  const prepared = await prepareAndRead(host, {
    mode: "ownWorktree", repositoryId: "fixture", commit, inputDigest: "b".repeat(64),
  });
  if (prepared.phase !== "completed") throw new Error("fixture owns no checkout");
  const { handle, generation } = prepared.result.workspace;
  const checkout = host.hostState.getWorkspace(handle)?.realPath;
  if (!checkout) throw new Error("fixture checkout was not retained");
  const current = () => addressedRequest(host,
    `/v1/workspaces/${handle}/change-summary?generation=${generation}&fingerprint=current`);
  const observe = async () => {
    const response = await current();
    expect(response.status).toBe(200);
    const { restart } = await response.json() as WorkspaceChangeSummary;
    if (!restart) throw new Error("No restart fingerprint");

    return restart;
  };

  expect((await observe()).nestedDigest).toBeNull();
  const nested = "nested-данные";
  git(checkout, "-c", "protocol.file.allow=always", "submodule", "add", repository, nested);
  git(checkout, "commit", "-m", "add nested checkout");
  git(checkout, "config", `submodule.${nested}.ignore`, "dirty");
  const file = join(checkout, nested, "input.txt");
  await writeFile(file, "first edit");
  const first = await observe();
  expect(first.nestedDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(await observe()).toEqual(first);
  await writeFile(file, "other edit");
  const second = await observe();
  expect(second).toMatchObject({ head: first.head, tree: first.tree, indexDigest: first.indexDigest });
  expect(second.nestedDigest).not.toEqual(first.nestedDigest);
  await writeFile(file, "first edit");
  expect(await observe()).toEqual(first);
  await Promise.all(Array.from({ length: 260 }, (_, i) =>
    writeFile(join(checkout, i + "-" + "a".repeat(218)), "file")));
  const oversized = await current();
  expect(oversized.status).toBe(409);
  expect(await oversized.json()).toMatchObject({
    code: "PRECONDITION", details: { reason: "workspace_diff_too_large" },
  });
  await host.stop();
});

it("IT-EDGE-RPC-04 C-09 restores a retained Git checkpoint once without replacing later work on replay", async () => {
  const root = await createRuntimeRoot("stage-c-git-checkpoint-");
  const repository = join(root, "sources");
  git(root, "init", "-b", "main", repository);
  await writeFile(join(repository, "input.txt"), "base\n");
  git(repository, "add", "input.txt");
  git(repository, "commit", "-m", "base");
  const commit = git(repository, "rev-parse", "HEAD");
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: repository }));
  let host = await bootTestHost({ runtimeRoot: root });
  const prepared = await prepareAndRead(host, {
    mode: "ownWorktree", repositoryId: "fixture", commit, inputDigest: "b".repeat(64),
  });
  if (prepared.phase !== "completed") throw new Error("fixture owns no checkout");
  const { handle, generation } = prepared.result.workspace;
  const checkout = host.hostState.getWorkspace(handle);
  if (!checkout?.repoPath) throw new Error("fixture checkout was not retained");
  const file = join(checkout.realPath, "input.txt");
  const untracked = join(checkout.realPath, "untracked.txt");
  const attemptNotes = join(checkout.realPath, "attempt-notes.txt");
  await writeFile(file, "captured tracked bytes\n");
  await writeFile(untracked, "captured untracked bytes\n");
  const checkpointId = randomUUID();
  const checkpoint = await addressedRequest(host, `/v1/workspaces/${handle}/checkpoint`, {
    workspaceProtocol: 1,
    command: { id: checkpointId, kind: "workspace.checkpoint", issuedAt: new Date().toISOString() },
    owner: prepared.owner,
    payload: { generation },
  });
  expect(checkpoint.status).toBe(202);
  const captured = await vi.waitFor(async () => {
    const response = await addressedRequest(host, `/v1/commands/${checkpointId}`);
    const receipt = await response.json() as { result: { tree: string } };
    expect(receipt).toMatchObject({ phase: "completed", result: { generation, checkpointId, tree: expect.stringMatching(/^[0-9a-f]{40}$/) } });
    return receipt;
  }, { timeout: 10_000 });
  expect(git(checkout.realPath, "rev-parse", "HEAD")).toBe(commit);
  expect(git(checkout.realPath, "ls-files", "--", "untracked.txt")).toBe("");
  await writeFile(file, "changed after checkpoint\n");
  await writeFile(untracked, "changed untracked bytes\n");
  await writeFile(attemptNotes, "notes created during the failed attempt\n");
  const restoreId = randomUUID();
  const restore = {
    workspaceProtocol: 1,
    command: { id: restoreId, kind: "workspace.restore", issuedAt: new Date().toISOString() },
    owner: prepared.owner,
    payload: { generation, checkpointId },
  };
  const restorePath = `/v1/workspaces/${handle}/restore`;
  // A forged ref can keep the entire captured tree while redirecting the reset to a different parent.
  const ref = `refs/maister/owned-checkpoints/${handle}/${generation}/${checkpointId}`;
  const original = git(checkout.realPath, "rev-parse", ref);
  const impostor = git(checkout.realPath, "commit-tree", git(checkout.realPath, "rev-parse", "HEAD^{tree}"), "-m", "forged parent");
  const forged = git(checkout.realPath, "commit-tree", captured.result.tree, "-p", impostor, "-m", "forged checkpoint");
  git(checkout.realPath, "update-ref", ref, forged, original);
  const forgedId = randomUUID();
  expect((await addressedRequest(host, restorePath, { ...restore, command: { ...restore.command, id: forgedId } })).status).toBe(202);
  await vi.waitFor(async () => {
    const response = await addressedRequest(host, `/v1/commands/${forgedId}`);
    expect(await response.json()).toMatchObject({ phase: "rejected", refusal: { code: "PRECONDITION", details: { reason: "workspace_checkpoint_unknown" } } });
  }, { timeout: 10_000 });
  expect(git(checkout.realPath, "rev-parse", "HEAD")).toBe(commit);
  expect(await readFile(file, "utf8")).toBe("changed after checkpoint\n");
  git(checkout.realPath, "update-ref", ref, original, forged);
  const lock = join(git(checkout.realPath, "rev-parse", "--absolute-git-dir"), "index.lock");
  await writeFile(lock, "", { flag: "wx" });
  const accepted = await addressedRequest(host, restorePath, restore);
  expect(accepted.status).toBe(202);
  await accepted.body?.cancel();
  await vi.waitFor(() => {
    expect(host.hostState.getWorkspaceExecutionState(handle)?.operationClaimId).toBe(restoreId);
  }, { timeout: 5_000 });
  const contender = randomUUID();
  expect((await addressedRequest(host, restorePath, { ...restore, command: { ...restore.command, id: contender } })).status).toBe(202);
  await vi.waitFor(async () => {
    const rejected = await addressedRequest(host, `/v1/commands/${contender}`);
    expect(await rejected.json()).toMatchObject({ phase: "rejected", refusal: { details: { reason: "workspace_writer_active" } } });
  }, { timeout: 10_000 });
  expect(host.hostState.getWorkspaceExecutionState(handle)?.operationClaimId).toBe(restoreId);
  await host.stop();
  expect(await readFile(file, "utf8")).toBe("changed after checkpoint\n");
  await rm(lock);
  host = await bootTestHost({ runtimeRoot: root });
  const interrupted = await addressedRequest(host, `/v1/commands/${restoreId}`);
  expect(await interrupted.json()).toMatchObject({ phase: "accepted" });
  expect((await addressedRequest(host, restorePath, restore)).status).toBe(202);
  await vi.waitFor(async () => {
    const response = await addressedRequest(host, `/v1/commands/${restoreId}`);
    expect(await response.json()).toMatchObject({ phase: "completed", result: captured.result });
  }, { timeout: 10_000 });
  expect(await readFile(file, "utf8")).toBe("captured tracked bytes\n");
  expect(await readFile(untracked, "utf8")).toBe("captured untracked bytes\n");
  expect(await readFile(attemptNotes, "utf8")).toBe("notes created during the failed attempt\n");
  expect(git(checkout.realPath, "ls-files", "--", "untracked.txt")).toBe("");
  await writeFile(file, "later work after restore\n");
  await host.stop();
  const restarted = await bootTestHost({ runtimeRoot: root });
  expect(restarted.hostState.hostKey).toBe(host.hostState.hostKey);
  expect((await addressedRequest(restarted, restorePath, restore)).status).toBe(202);
  const replay = await addressedRequest(restarted, `/v1/commands/${restoreId}`);
  expect(await replay.json()).toMatchObject({ phase: "completed", result: captured.result });
  expect(await readFile(file, "utf8")).toBe("later work after restore\n");
  const other = await prepareAndRead(restarted, {
    mode: "ownWorktree", repositoryId: "fixture", commit, inputDigest: "b".repeat(64),
  });
  if (other.phase !== "completed") throw new Error("foreign fixture owns no checkout");
  const foreignDiff = await addressedRequest(restarted,
    `/v1/workspaces/${other.result.workspace.handle}/diff?generation=${generation}&checkpointId=${checkpointId}`,
  );
  expect(foreignDiff.status).toBe(409);
  expect(await foreignDiff.json()).toMatchObject({ details: { reason: "workspace_diff_range_invalid" } });
  // Apply the stronger author-approved policy from the same retained checkpoint.
  const ignored = join(checkout.realPath, "local-build-cache");
  await writeFile(join(checkout.repoPath, ".git", "info", "exclude"), "local-build-cache\n");
  await writeFile(ignored, "cache");
  const freshId = randomUUID();
  const fresh = { ...restore, command: { ...restore.command, id: freshId }, payload: { ...restore.payload, policy: "fresh-attempt" } };
  expect((await addressedRequest(restarted, restorePath, fresh)).status).toBe(202);
  await vi.waitFor(async () => {
    const receipt = await addressedRequest(restarted, `/v1/commands/${freshId}`);
    expect(await receipt.json()).toMatchObject({ phase: "completed", result: {
      generation, checkpointId, tree: captured.result.tree,
      resultingTree: git(checkout.realPath, "rev-parse", commit + "^{tree}"),
    } });
  }, { timeout: 10_000 });
  expect(await readFile(file, "utf8")).toBe("base\n");
  await expect(readFile(untracked)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(attemptNotes)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(ignored, "utf8")).toBe("cache");
  await writeFile(attemptNotes, "created after the fresh restore");
  expect((await addressedRequest(restarted, restorePath, fresh)).status).toBe(202);
  expect(await readFile(attemptNotes, "utf8")).toBe("created after the fresh restore");
}, 30_000);

it("IT-RPW-08 IT-EDGE-RPW-05 resumes after a pinned restart rescue without overwriting ignored or later files", async () => {
  const root = await createRuntimeRoot("stage-c-recovery-");
  const repository = join(root, "source");
  git(root, "init", "-b", "main", repository);
  await writeFile(join(repository, "input.txt"), "base\n");
  git(repository, "add", "input.txt");
  git(repository, "commit", "-m", "base");
  const commit = git(repository, "rev-parse", "HEAD");
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: repository }));
  const host = await bootTestHost({ runtimeRoot: root });
  const prepared = await prepareAndRead(host, {
    mode: "ownWorktree", repositoryId: "fixture", commit, inputDigest: "b".repeat(64),
  });
  if (prepared.phase !== "completed") throw new Error("Missing checkout");
  const { handle, generation } = prepared.result.workspace;
  const checkout = host.hostState.getWorkspace(handle);
  if (!checkout?.repoPath) throw new Error("Missing checkout owner");
  const file = join(checkout.realPath, "input.txt");
  const notes = join(checkout.realPath, "notes.txt");
  const base = `/v1/workspaces/${handle}`;
  const checkpointId = randomUUID();
  const command = (id: string, kind: string) => ({ id, kind, issuedAt: new Date().toISOString() });
  const owner = prepared.owner;
  const checkpoint = await addressedRequest(host, base + "/checkpoint", {
    workspaceProtocol: 1, owner, command: command(checkpointId, "workspace.checkpoint"), payload: { generation },
  });
  expect(checkpoint.status).toBe(202);
  expect(await waitForWorkspaceReceipt(host, checkpointId)).toMatchObject({ phase: "completed" });
  const inspect = () => addressedRequest(host,
    `${base}/change-summary?generation=${generation}&checkpointId=${checkpointId}&fingerprint=restart`);
  git(checkout.realPath, "rm", "--cached", "input.txt");
  await writeFile(join(checkout.realPath, ".gitignore"), "input.txt\n");
  await writeFile(file, "ignored private data");
  const refused = await inspect();
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ details: { reason: "restart_checkpoint_ignored_files" } });
  expect(await readFile(file, "utf8")).toBe("ignored private data");
  await rm(join(checkout.realPath, ".gitignore"));
  await writeFile(file, "failed work");
  git(checkout.realPath, "add", "input.txt");
  await writeFile(notes, "untracked notes");
  const preview = await inspect();
  expect(preview.status).toBe(200);
  const { restart } = await preview.json() as { restart: { tree: string } };
  const id = randomUUID();
  const recovery = {
    variant: "workspace.git.recovery.v1", action: "restart", actorId: randomUUID(),
    claimId: workspaceEvidenceDigest([owner.runId, checkpointId, restart]), fence: 1,
    runId: owner.runId, assignmentId: owner.assignmentId, assignmentEpoch: owner.assignmentEpoch,
    hostId: randomUUID(), storeId: host.hostState.storeId, checkpointId, expectedTree: restart.tree,
  };
  const restore = {
    workspaceProtocol: 1, owner, command: command(id, "workspace.restore"),
    payload: { generation, checkpointId, recovery },
  };
  const lock = join(git(checkout.realPath, "rev-parse", "--absolute-git-dir"), "index.lock");
  await writeFile(lock, "", { flag: "wx" });
  const ref = `refs/maister/recovery-rescues/${handle}/${generation}/${id}`;
  expect((await addressedRequest(host, base + "/restore", restore)).status).toBe(202);
  await vi.waitFor(() => {
    expect(host.hostState.getReceipt(id)?.body).toMatchObject({ checkpointCommit: expect.any(String) });
    expect(git(checkout.realPath, "show", ref + ":notes.txt")).toBe("untracked notes");
  }, { timeout: 5000 });
  await host.stop();
  const rescue = git(checkout.realPath, "rev-parse", ref);
  expect(await readFile(file, "utf8")).toBe("failed work");
  await rm(lock);
  const rebooted = await bootTestHost({ runtimeRoot: root });
  expect((await addressedRequest(rebooted, base + "/restore", restore)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(rebooted, id)).toMatchObject({ phase: "completed", result: { checkpointId } });
  expect(git(checkout.realPath, "rev-parse", ref)).toBe(rescue);
  expect(git(checkout.realPath, "status", "--porcelain")).toBe("");
  await writeFile(file, "later work");
  expect((await addressedRequest(rebooted, base + "/restore", restore)).status).toBe(202);
  expect(await readFile(file, "utf8")).toBe("later work");
}, 30_000);

function addressedRequest(
  host: BootedHost,
  path: string,
  body?: unknown,
): Promise<Response> {
  return fetch(host.url + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

it("IT-MP-01 C-06 observes an approved Git ref and replays pinned workspace preparation across a host restart", async () => {
  const root = await createRuntimeRoot("stage-c-workspace-host-");
  const repository = join(root, "source");
  git(root, "init", "-b", "main", repository);
  await writeFile(join(repository, "input.txt"), "first\n");
  git(repository, "add", "--", "input.txt");
  git(repository, "commit", "-m", "first");
  const commit = git(repository, "rev-parse", "HEAD");
  vi.stubEnv(
    "MAISTER_WORKSPACE_REPOSITORIES",
    JSON.stringify({ "fixture-repo": repository, "other-repo": repository }),
  );
  const host = await bootTestHost({ runtimeRoot: root });
  const observed = await addressedRequest(
    host,
    "/v1/repositories/resolve-revision",
    {
      repositoryId: "fixture-repo",
      ref: "refs/heads/main",
    },
  );
  expect(observed.status).toBe(200);
  expect(await observed.json()).toEqual({
    repositoryId: "fixture-repo",
    ref: "refs/heads/main",
    commit,
  });
  const listed = await addressedRequest(
    host,
    "/v1/repositories/fixture-repo/refs",
  );
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual({
    refs: ["refs/heads/main"],
    defaultRef: "refs/heads/main",
    nextCursor: null,
  });

  execFileSync("git", ["-C", repository, "update-ref", "--stdin"], {
    input: Array.from({ length: 100 }, (_, index) =>
      `create refs/heads/fixture-${String(index).padStart(3, "0")} ${commit}\n`,
    ).join(""),
  });
  const firstPage = await addressedRequest(host, "/v1/repositories/fixture-repo/refs");
  const firstBody = (await firstPage.json()) as { refs: string[]; nextCursor: string | null };
  expect(firstBody.refs).toHaveLength(100);
  if (!firstBody.nextCursor) throw new Error("expected a second approved ref page");
  const suffix = `/refs?cursor=${encodeURIComponent(firstBody.nextCursor)}`;
  const foreignPage = await addressedRequest(host, `/v1/repositories/other-repo${suffix}`);
  expect(foreignPage.status).toBe(409);
  const secondPage = await addressedRequest(host, `/v1/repositories/fixture-repo${suffix}`);
  expect(secondPage.status).toBe(200);
  expect(await secondPage.json()).toEqual({
    refs: ["refs/heads/main"], defaultRef: "refs/heads/main", nextCursor: null,
  });

  await writeFile(join(repository, "input.txt"), "second\n");
  git(repository, "add", "--", "input.txt");
  git(repository, "commit", "-m", "second");
  const current = git(repository, "rev-parse", "HEAD");
  const pinned = await addressedRequest(host, "/v1/repositories/resolve-revision", {
    repositoryId: "fixture-repo", ref: "refs/heads/main", pinnedCommit: commit.slice(0, 12),
  });
  expect(pinned.status).toBe(200);
  expect(await pinned.json()).toMatchObject({ commit: current, pinnedCommit: commit });
  const divergent = await addressedRequest(host, "/v1/repositories/resolve-revision", {
    repositoryId: "fixture-repo", ref: "refs/heads/fixture-000", pinnedCommit: current,
  });
  expect(divergent.status).toBe(409);
  expect(await divergent.json()).toMatchObject({ details: { reason: "source_commit_unavailable" } });
  const inputDigest = "1".repeat(64);
  const command = {
    workspaceProtocol: 1,
    command: {
      id: randomUUID(),
      kind: "workspace.prepare",
      issuedAt: new Date().toISOString(),
    },
    owner: {
      kind: "assignment",
      hostKey: host.hostState.hostKey,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
      runId: randomUUID(),
    },
    payload: {
      mode: "ownWorktree",
      repositoryId: "fixture-repo",
      commit,
      inputDigest,
    },
  };
  const accepted = await addressedRequest(
    host,
    "/v1/workspaces/prepare",
    command,
  );
  const receiptPath = `/v1/commands/${command.command.id}`;
  expect(accepted.status).toBe(202);
  expect(accepted.headers.get("location")).toBe(receiptPath);
  await accepted.body?.cancel();

  const receipt = await vi.waitFor(
    async () => {
      const response = await addressedRequest(host, receiptPath);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { result: PreparedWorkspace };
      expect(body).toMatchObject({
        phase: "completed",
        owner: command.owner,
        target: { kind: "prepare" },
        result: {
          inputDigest,
          workspace: {
            observedCommit: commit,
            generation: 1,
            mode: "ownWorktree",
          },
        },
      });
      return body;
    },
    { timeout: 10_000 },
  );
  const workspace = host.hostState.getWorkspace(
    receipt.result.workspace.handle,
  );
  if (!workspace) throw new Error("receipt has no owned workspace");
  const path = join(workspace.realPath, "input.txt");

  if (process.platform !== "win32") {
    expect((await stat(dirname(workspace.realPath))).mode & 0o777).toBe(0o700);
    const worktreeMode = (await stat(workspace.realPath)).mode & 0o777;
    if (process.platform === "darwin") {
      expect(worktreeMode).toBe(0o700);
    } else {
      expect(worktreeMode & 0o022).toBe(0);
      expect(worktreeMode & 0o005).toBe(0o005);
    }
    // Model a retained checkout from a previous host release.
    await chmod(workspace.realPath, 0o750);
  }
  expect(await readFile(path, "utf8")).toBe("first\n");
  const workspaceQuery = `/v1/workspaces/${workspace.id}`;
  const inspect = (supervisor: BootedHost) =>
    addressedRequest(supervisor, `${workspaceQuery}/status?generation=1`);
  const clean = await inspect(host);
  expect(clean.status).toBe(200);
  expect(await clean.json()).toEqual({
    workspace: receipt.result.workspace,
    workingTree: "clean",
    headState: "detached",
  });
  await writeFile(path, "dirty first workspace\n");

  await host.stop();
  const priorStore = new DatabaseSync(join(host.stateDir, HOST_STATE_FILE));
  try {
    removeIsolationStoreSchema(priorStore);
    priorStore.exec(`
      DROP TABLE workspace_workload_cancel_fences;
      ALTER TABLE workspace_execution_state DROP COLUMN publication_fence;
      ALTER TABLE workspace_execution_state DROP COLUMN preparation_mode;
      PRAGMA user_version = 19;
    `);
  } finally {
    priorStore.close();
  }
  let rebooted = await bootTestHost({ runtimeRoot: root });
  expect(rebooted.hostState.bootId).not.toBe(host.hostState.bootId);
  const replay = await addressedRequest(
    rebooted,
    "/v1/workspaces/prepare",
    command,
  );
  expect(replay.status).toBe(202);
  expect(await replay.json()).toEqual({
    commandId: command.command.id,
    state: "accepted",
  });
  expect(await (await addressedRequest(rebooted, receiptPath)).json()).toEqual(
    receipt,
  );
  expect(await readFile(path, "utf8")).toBe("dirty first workspace\n");
  if (process.platform !== "win32")
    expect((await stat(workspace.realPath)).mode & 0o777).toBe(0o750);
  const untracked = Array.from({ length: 370 }, (_, index) =>
    join(workspace.realPath, `.untracked-${index}-${"x".repeat(180)}`),
  );
  try {
    await Promise.all(untracked.map((file) => writeFile(file, "")));
    const dirty = await inspect(rebooted);
    expect(dirty.status).toBe(200);
    expect(await dirty.json()).toEqual({
      workspace: receipt.result.workspace,
      workingTree: "dirty",
      headState: "detached",
    });
  } finally {
    await Promise.all(untracked.map((file) => rm(file, { force: true })));
  }
  const stale = await addressedRequest(
    rebooted,
    `${workspaceQuery}/status?generation=2`,
  );
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    details: { reason: "stale_workspace_generation" },
  });
  await writeFile(
    join(workspace.realPath, "new-file.txt"),
    "new untracked work\n",
  );
  const response = await addressedRequest(
    rebooted,
    `${workspaceQuery}/diff?generation=1&base=${commit}`,
  );
  expect(response.status).toBe(200);
  const reference = (await response.json()) as {
    generation: number;
    object: { objectId: string; sha256: string };
  };
  expect(reference.generation).toBe(1);
  const patch = await addressedRequest(
    rebooted,
    `/runtime-objects/${reference.object.objectId}/content`,
  );
  const bytes = Buffer.from(await patch.arrayBuffer());
  expect(patch.status).toBe(200);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    reference.object.sha256,
  );
  expect(bytes.toString()).toContain("+dirty first workspace\n");
  expect(bytes.toString()).toContain("+new untracked work\n");
  expect(git(workspace.realPath, "ls-files", "--", "new-file.txt")).toBe("");
  expect(bytes.toString()).not.toContain(root);
  const files = await addressedRequest(
    rebooted,
    `${workspaceQuery}/repository-files?generation=1&base=${commit}`,
  );

  expect(files.status).toBe(200);
  const repositoryCatalog = (await files.json()) as {
    generation: number;
    baseCommit: string;
    paths: string[];
  };

  expect(repositoryCatalog).toMatchObject({
    generation: 1,
    baseCommit: commit,
  });
  expect(repositoryCatalog.paths.length).toBeGreaterThan(0);
  expect(repositoryCatalog.paths).not.toContain("new-file.txt");
  const staleFiles = await addressedRequest(
    rebooted,
    `${workspaceQuery}/repository-files?generation=2&base=${commit}`,
  );

  expect(staleFiles.status).toBe(409);
  expect(await staleFiles.json()).toMatchObject({
    details: { reason: "stale_workspace_generation" },
  });
  const previewPath = `${workspaceQuery}/change-preview?generation=1&base=${commit}`;
  const changePage = await addressedRequest(
    rebooted,
    `${previewPath}&mode=changes`,
  );

  expect(changePage.status).toBe(200);
  const source = (await changePage.json()) as {
    sourceWitness: string;
    items: unknown[];
  };

  expect(source.items).toContainEqual({
    path: "new-file.txt",
    status: "added",
  });
  const terminal = await addressedRequest(
    rebooted,
    `${previewPath}&mode=file&path=new-file.txt&sourceWitness=${source.sourceWitness}`,
  );

  expect(terminal.status).toBe(200);
  expect(await terminal.json()).toMatchObject({
    preview: { text: "new untracked work\n", truncated: false },
  });
  const literal = await addressedRequest(
    rebooted,
    `${previewPath}&mode=literal&path=input.txt&sourceWitness=${source.sourceWitness}`,
  );
  expect(literal.status).toBe(200);
  expect(await literal.json()).toMatchObject({
    sourceWitness: source.sourceWitness,
    preview: { text: "dirty first workspace\n", truncated: false },
  });
  // MP-01 exercises binary selection on the addressed host before publication.
  const { readOwnedWorkspaceFileBytes } = await import("../workspace-change-preview");
  const mediaPath = "evidence.png";
  const binary = await readFile(new URL("../../../web/app/apple-icon.png", import.meta.url));
  await writeFile(join(workspace.realPath, mediaPath), binary);
  const capturePage = await addressedRequest(rebooted, `${previewPath}&mode=changes&includeIndexWitness=1`);
  expect(capturePage.status).toBe(200);
  const { sourceWitness, indexWitness } = await capturePage.json() as {
    sourceWitness: string;
    indexWitness: string;
  };
  expect(indexWitness).toMatch(/^[0-9a-f]{64}$/);
  const capture = (path: string, side: "base" | "index" | "worktree") =>
    readOwnedWorkspaceFileBytes(rebooted.hostState, workspace.id, {
      base: commit, generation: 1, path, side, sourceWitness: side === "index" ? indexWitness : sourceWitness,
    });

  expect(await capture("input.txt", "base")).toEqual(Buffer.from("first\n"));
  expect(await capture("input.txt", "index")).toEqual(Buffer.from("first\n"));
  expect(await capture("input.txt", "worktree")).toEqual(Buffer.from("dirty first workspace\n"));
  expect(await capture(mediaPath, "worktree")).toEqual(binary);
  const capturePath = `${workspaceQuery}/attachment-captures`;
  const captureCommand = {
    commandId: randomUUID(),
    runId: command.owner.runId,
    assignmentId: command.owner.assignmentId,
    assignmentEpoch: command.owner.assignmentEpoch,
    payload: {
      intentKey: "review-image",
      workspaceGeneration: 1,
      base: commit,
      witness: sourceWitness,
      path: mediaPath,
      side: "worktree",
    },
  };
  const captureResponse = await addressedRequest(rebooted, capturePath, captureCommand);
  expect(captureResponse.status).toBe(200);
  await captureResponse.body?.cancel();
  const captureReceipt = {
    objectId: captureCommand.commandId,
    generation: 1,
    sha256: createHash("sha256").update(binary).digest("hex"),
    byteSize: binary.byteLength,
  };
  await expect(capture(mediaPath, "base")).rejects.toMatchObject({
    details: { reason: "resource_unavailable" },
  });
  await writeFile(join(workspace.realPath, mediaPath), Buffer.from([4, 5, 6]));
  await expect(capture(mediaPath, "worktree")).rejects.toMatchObject({
    details: { reason: "stale_source" },
  });
  await rm(join(workspace.realPath, mediaPath));
  const staleCapture = await addressedRequest(rebooted, capturePath, { ...captureCommand, commandId: randomUUID() });
  expect(staleCapture.status).toBe(409);
  expect(await staleCapture.json()).toMatchObject({ details: { reason: "stale_witness" } });
  const refusedPath = await addressedRequest(rebooted, capturePath, {
    ...captureCommand, commandId: randomUUID(), payload: { ...captureCommand.payload, path: ".env" },
  });
  expect(refusedPath.status).toBe(400);
  await rebooted.stop();
  rebooted = await bootTestHost({ runtimeRoot: root });
  const replayedCapture = await addressedRequest(rebooted, capturePath, captureCommand);
  expect(replayedCapture.status).toBe(200);
  expect(await replayedCapture.json()).toEqual(captureReceipt);
  const captured = await addressedRequest(rebooted, `/runtime-objects/${captureCommand.commandId}/content`);
  expect(captured.status).toBe(200);
  expect(Buffer.from(await captured.arrayBuffer())).toEqual(binary);
  const conflictingCapture = await addressedRequest(rebooted, capturePath, {
    ...captureCommand, payload: { ...captureCommand.payload, path: "input.txt" },
  });
  expect(conflictingCapture.status).toBe(409);
  const oldName = join(workspace.realPath, "input.txt");
  const renamed = "renamed-input.txt";
  const newName = join(workspace.realPath, renamed);
  await writeFile(oldName, "first\n");
  await rename(oldName, newName);
  const afterRename = await addressedRequest(rebooted, `${previewPath}&mode=changes`);
  const renamedPage = await afterRename.json() as { sourceWitness: string; items: unknown[] };
  expect(renamedPage.items).toContainEqual({ path: renamed, oldPath: "input.txt", status: "renamed" });
  const exactSide = (file: string, side: "base" | "worktree", witness: string) => addressedRequest(rebooted, capturePath, {
    ...captureCommand, commandId: randomUUID(), payload: { ...captureCommand.payload, path: file, side, witness },
  });
  const beforeRename = await exactSide("input.txt", "base", renamedPage.sourceWitness);
  const afterRenameCapture = await exactSide(renamed, "worktree", renamedPage.sourceWitness);
  expect(beforeRename.status).toBe(200);
  expect(afterRenameCapture.status).toBe(200);
  expect(await beforeRename.json()).toMatchObject({ sha256: createHash("sha256").update("first\n").digest("hex") });
  expect(await afterRenameCapture.json()).toMatchObject({ sha256: createHash("sha256").update("first\n").digest("hex") });
  await rm(newName);
  const deletion = await addressedRequest(rebooted, `${previewPath}&mode=changes`);
  const deleted = await deletion.json() as { sourceWitness: string; items: unknown[] };
  expect(deleted.items).toContainEqual({ path: "input.txt", status: "deleted" });
  expect((await exactSide("input.txt", "base", deleted.sourceWitness)).status).toBe(200);
  expect((await exactSide("input.txt", "worktree", deleted.sourceWitness)).status).toBe(404);
  await writeFile(oldName, "dirty first workspace\n");

  const binaryName = "binary\tasset.bin";
  await writeFile(join(workspace.realPath, binaryName), Buffer.from([0, 255, 3]));
  const review = await addressedRequest(rebooted,
    `${workspaceQuery}/diff?generation=1&format=review&base=${commit}`,
  );
  expect(review.status).toBe(200);
  const reviewRef = await review.json() as { object: { objectId: string; sha256: string } };
  const reviewRead = await addressedRequest(rebooted,
    `/runtime-objects/${reviewRef.object.objectId}/content`,
  );
  const reviewBytes = Buffer.from(await reviewRead.arrayBuffer());
  expect(createHash("sha256").update(reviewBytes).digest("hex")).toBe(reviewRef.object.sha256);
  expect(JSON.parse(reviewBytes.toString())).toMatchObject({
    baseCommit: commit,
    patch: expect.stringContaining("+new untracked work\n"),
    files: expect.arrayContaining([
      { path: "new-file.txt", status: "A", additions: 1, deletions: 0, binary: false },
      { path: binaryName, status: "A", additions: 0, deletions: 0, binary: true },
    ]),
  });
  expect(git(workspace.realPath, "ls-files", "--", binaryName)).toBe("");
  const summaryUrl = `${workspaceQuery}/change-summary?generation=1&base=${commit}`;
  const summary = await addressedRequest(
    rebooted,
    `${summaryUrl}&fingerprint=review`,
  );
  expect(summary.status).toBe(200);
  const sealedReview = JSON.parse(reviewBytes.toString());
  expect(await summary.json()).toEqual({
    handle: workspace.id,
    runId: workspace.runId,
    generation: 1,
    baseCommit: commit,
    sha256: reviewRef.object.sha256,
    files: sealedReview.files,
  });
  const staleSummary = await addressedRequest(
    rebooted,
    `${workspaceQuery}/change-summary?generation=2`,
  );
  expect(staleSummary.status).toBe(409);
  expect(await staleSummary.json()).toMatchObject({
    details: { reason: "stale_workspace_generation" },
  });
  const newer = git(repository, "rev-parse", "HEAD");
  const unrelatedSummary = await addressedRequest(
    rebooted,
    `${workspaceQuery}/change-summary?generation=1&base=${newer}`,
  );
  expect(unrelatedSummary.status).toBe(409);
  expect(await unrelatedSummary.json()).toMatchObject({
    details: { reason: "workspace_diff_range_invalid" },
  });
  const unrelated = await addressedRequest(
    rebooted,
    `${workspaceQuery}/diff?generation=1&base=${newer}`,
  );
  expect(unrelated.status).toBe(409);
  expect(await unrelated.json()).toMatchObject({
    details: { reason: "workspace_diff_range_invalid" },
  });
  await writeFile(path, "oversized\n".repeat(15_000));
  const countsOnly = await addressedRequest(rebooted, summaryUrl);
  expect(countsOnly.status).toBe(200);
  expect(await countsOnly.json()).toMatchObject({
    files: expect.arrayContaining([
      {
        path: "input.txt",
        status: "M",
        additions: 15_000,
        deletions: 1,
        binary: false,
      },
    ]),
  });
  const stalePreview = await addressedRequest(
    rebooted,
    `${previewPath}&mode=file&path=new-file.txt&sourceWitness=${source.sourceWitness}`,
  );

  expect(stalePreview.status).toBe(409);
  expect(await stalePreview.json()).toMatchObject({
    details: { reason: "stale_source" },
  });
  const boundedPreview = await addressedRequest(
    rebooted,
    `${previewPath}&mode=diff`,
  );

  expect(boundedPreview.status).toBe(200);
  expect(await boundedPreview.json()).toMatchObject({
    preview: { truncated: true, bytesReturned: 65536 },
  });
  const oversized = await addressedRequest(
    rebooted,
    `${workspaceQuery}/diff?generation=1&base=${commit}`,
  );
  expect(oversized.status).toBe(409);
  expect(await oversized.json()).toMatchObject({
    details: { reason: "workspace_diff_too_large" },
  });
  await writeFile(path, "dirty first workspace\n");

  const conflicting = await addressedRequest(
    rebooted,
    "/v1/workspaces/prepare",
    {
      ...command,
      payload: {
        ...command.payload,
        commit: git(repository, "rev-parse", "HEAD"),
      },
    },
  );
  expect(conflicting.status).toBe(409);
  expect(await conflicting.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "command_digest_mismatch" },
  });

  const freshCommit = git(repository, "rev-parse", "HEAD");
  const second = await prepareAndRead(rebooted, {
    mode: "ownWorktree",
    repositoryId: "fixture-repo",
    commit: freshCommit,
    inputDigest,
  });
  expect(second.phase).toBe("completed");
  if (second.phase !== "completed")
    throw new Error("second workspace unavailable");
  expect(second.result.workspace.observedCommit).toBe(freshCommit);
  expect(second.result.workspace.handle).not.toBe(
    receipt.result.workspace.handle,
  );
  expect(await readFile(path, "utf8")).toBe("dirty first workspace\n");

  const logPath = `/v1/workspaces/${second.result.workspace.handle}/log?generation=1&limit=1`;
  async function readLogPage(url: string) {
    const response = await addressedRequest(rebooted, url);
    expect(response.status).toBe(200);
    const reference = (await response.json()) as {
      generation: number;
      object: { objectId: string; sha256: string };
    };
    expect(reference.generation).toBe(1);
    const content = await addressedRequest(
      rebooted,
      `/runtime-objects/${reference.object.objectId}/content`,
    );
    expect(content.status).toBe(200);
    const bytes = Buffer.from(await content.arrayBuffer());
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      reference.object.sha256,
    );

    return JSON.parse(bytes.toString("utf8")) as { nextCursor: string | null };
  }

  const firstLogPage = await readLogPage(logPath);
  expect(firstLogPage).toMatchObject({
    head: freshCommit,
    commits: [{ commit: freshCommit, subject: "second" }],
    nextCursor: expect.any(String),
  });
  if (firstLogPage.nextCursor === null)
    throw new Error("expected a second Git log page");
  const cursor = encodeURIComponent(firstLogPage.nextCursor);
  expect(await readLogPage(`${logPath}&cursor=${cursor}`)).toMatchObject({
    head: freshCommit,
    commits: [{ commit, subject: "first" }],
    nextCursor: null,
  });
  const rangeUrl = `/v1/workspaces/${second.result.workspace.handle}/log?generation=1&base=${commit}&head=${freshCommit}`;
  const commitSet = await addressedRequest(rebooted, rangeUrl);
  expect(commitSet.status).toBe(200);
  const commitSetRef = await commitSet.json() as { object: { objectId: string; sha256: string } };
  const commitSetRead = await addressedRequest(rebooted,
    `/runtime-objects/${commitSetRef.object.objectId}/content`,
  );
  const commitSetBytes = Buffer.from(await commitSetRead.arrayBuffer());
  expect(createHash("sha256").update(commitSetBytes).digest("hex")).toBe(commitSetRef.object.sha256);
  expect(commitSetBytes.toString()).toMatch(/^[0-9a-f]+ second\n$/);
  const foreignCommitSet = await addressedRequest(rebooted, `${workspaceQuery}/log?generation=1&base=${commit}&head=${freshCommit}`);
  expect(foreignCommitSet.status).toBe(409);
  const emptySet = await addressedRequest(rebooted, `${workspaceQuery}/log?generation=1&base=${commit}&head=${commit}`);
  expect(emptySet.status).toBe(200);
  const emptyRef = await emptySet.json() as { object: { objectId: string } };
  const emptyRead = await addressedRequest(rebooted, `/runtime-objects/${emptyRef.object.objectId}/content`);
  expect(emptyRead.status).toBe(200);
  expect(await emptyRead.text()).toBe("");
  const foreignLogPage = await addressedRequest(
    rebooted,
    `${workspaceQuery}/log?generation=1&cursor=${cursor}`,
  );
  expect(foreignLogPage.status).toBe(409);
  expect(await foreignLogPage.json()).toMatchObject({
    details: { reason: "workspace_log_cursor_invalid" },
  });
  const secondCheckout = rebooted.hostState.getWorkspace(second.result.workspace.handle);
  if (!secondCheckout) throw new Error("second checkout was not retained");
  const messagePath = join(root, "long-commit-message.txt");
  await writeFile(messagePath, `${"a".repeat(70_000)}\n`);
  git(secondCheckout.realPath, "commit", "--allow-empty", "-F", messagePath);
  const priorHeadPage = await addressedRequest(rebooted, `${logPath}&cursor=${cursor}`);
  expect(priorHeadPage.status).toBe(409);
  expect(await priorHeadPage.json()).toMatchObject({
    details: { reason: "workspace_log_cursor_invalid" },
  });
  const oversizedLog = await addressedRequest(rebooted, logPath);
  expect(oversizedLog.status).toBe(409);
  expect(await oversizedLog.json()).toMatchObject({
    details: { reason: "workspace_log_too_large" },
  });
}, 30_000);

it("IT-RPC-11 stops the exact checkout before delivery and recovers an existing checkout after lost terminal evidence", async () => {
  const root = await createRuntimeRoot("stage-c-stop-");
  const source = join(root, "source");
  git(root, "init", "-b", "main", source);
  git(source, "commit", "--allow-empty", "-m", "base");
  const commit = git(source, "rev-parse", "HEAD");
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ source }));
  const host = await bootTestHost({ runtimeRoot: root });
  const request = () => ({
    workspaceProtocol: 1,
    command: { id: randomUUID(), kind: "workspace.prepare", issuedAt: new Date().toISOString() },
    owner: { kind: "assignment", hostKey: host.hostState.hostKey, runId: randomUUID(),
      assignmentId: randomUUID(), assignmentEpoch: 1 },
    payload: { mode: "ownWorktree", repositoryId: "source", commit, inputDigest: "a".repeat(64) },
  });
  const before = request();
  const route = "/v1/workspaces/prepare";
  const stopped = await addressedRequest(host, route + "/stop", before);
  expect(stopped.status, await stopped.text()).toBe(202);
  const refusal = await waitForWorkspaceReceipt(host, before.command.id);
  expect(refusal).toMatchObject({ phase: "rejected", refusal: { details: { reason: "addressed_stop_before_workspace_delivery" } } });
  expect((await addressedRequest(host, route, before)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(host, before.command.id)).toEqual(refusal);
  const accepted = request();
  const lost = vi.spyOn(host.hostState, "putReceiptWithRuntimeEvent").mockImplementationOnce(() => {
    throw new Error("Crash after checkout before recording terminal evidence");
  });
  expect((await addressedRequest(host, route, accepted)).status).toBe(202);
  await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce(), { timeout: 10_000 });
  expect(host.hostState.getReceipt(accepted.command.id)?.phase).toBe("accepted");
  await host.stop();
  const restarted = await bootTestHost({ runtimeRoot: root });
  const wrongOwnerStop = await addressedRequest(restarted, route + "/stop", {
    ...accepted, owner: before.owner,
  });
  expect(wrongOwnerStop.status).toBe(409);
  expect(await wrongOwnerStop.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "command_digest_mismatch" },
  });
  expect((await addressedRequest(restarted, route + "/stop", accepted)).status).toBe(202);
  const result = await waitForWorkspaceReceipt(restarted, accepted.command.id) as WorkspacePrepareReceipt;
  if (result.phase !== "completed") throw new Error("Lost checkout has no cleanup handle");
  const entry = restarted.hostState.getWorkspace(result.result.workspace.handle);
  if (!entry) throw new Error("Missing checkout after restart");
  expect(git(entry.realPath, "rev-parse", "HEAD")).toBe(commit);
  expect(await readdir(join(root, ".maister", "managed-workspaces", "runs")))
    .toEqual([workspaceEvidenceDigest([accepted.owner.runId, accepted.command.id])]);
  expect((await addressedRequest(restarted, route + "/stop", accepted)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(restarted, accepted.command.id)).toEqual(result);
}, 30_000);

async function prepareAndRead(
  host: BootedHost,
  payload: WorkspacePrepareInput,
  runId = randomUUID(),
): Promise<WorkspacePrepareReceipt> {
  const id = randomUUID();
  const response = await addressedRequest(host, "/v1/workspaces/prepare", {
    workspaceProtocol: 1,
    command: {
      id,
      kind: "workspace.prepare",
      issuedAt: new Date().toISOString(),
    },
    owner: {
      kind: "assignment",
      hostKey: host.hostState.hostKey,
      runId,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    },
    payload,
  });
  expect(response.status).toBe(202);
  await response.body?.cancel();

  return (await waitForWorkspaceReceipt(host, id)) as WorkspacePrepareReceipt;
}

async function waitForWorkspaceReceipt(host: BootedHost, id: string): Promise<unknown> {
  return vi.waitFor(
    async () => {
      const record = await addressedRequest(host, `/v1/commands/${id}`);
      expect(record.status).toBe(200);
      const receipt = (await record.json()) as { phase: string };
      expect(receipt.phase).not.toBe("accepted");
      return receipt;
    },
    { timeout: 10_000 },
  );
}

it("rejects an oversized addressed body before command admission", async () => {
  const root = await createRuntimeRoot("stage-c-request-limit-");
  const host = await bootTestHost({ runtimeRoot: root });
  const id = randomUUID();
  const response = await host.app.inject({
    method: "POST", url: "/v1/workspaces/prepare",
    headers: { [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey, "content-type": "application/json" },
    payload: JSON.stringify({ command: { id }, pad: "x".repeat(2 * 1024 * 1024) }),
  });
  expect(response.statusCode).toBe(413);
  expect(response.json()).toMatchObject({
    code: "PRECONDITION", details: { reason: "request_too_large" },
  });
  expect(host.hostState.getReceipt(id)).toBeNull();
});

it("retires the authorized workload group when its supervisor disconnects", async () => {
  const gate = spawn(process.execPath, [SESSION_PROCESS_GATE_PATH], {
    env: { ...sessionGateEnvironment(), MAISTER_WORKLOAD_EXIT_ON_DISCONNECT: "1" },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    detached: true,
  });
  const stopped = once(gate, "exit");
  try {
    expect((await once(gate, "message"))[0]).toMatchObject({ kind: "ready" });
    const started = once(gate, "message");
    gate.send({ kind: "execute", binary: "/bin/sleep", arguments: ["30"], environment: {} });
    expect((await started)[0]).toMatchObject({ kind: "execution_started" });
    gate.disconnect();
    expect(await stopped).toEqual([null, "SIGKILL"]);
  } finally {
    if (gate.connected) gate.disconnect();
    if (gate.pid !== undefined && gate.exitCode === null && gate.signalCode === null)
      process.kill(-gate.pid, "SIGKILL");
  }
});

it("applies native read-only protection to an addressed workload", async () => {
  const root = await createRuntimeRoot("stage-c-read-only-workload-");
  const repository = join(root, "source");
  git(root, "init", "-b", "main", repository);
  await writeFile(join(repository, "input.txt"), "approved\n");
  git(repository, "add", "input.txt");
  git(repository, "commit", "-m", "fixture");
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: repository }));
  const host = await bootTestHost({ runtimeRoot: root });
  const inputDigest = "b".repeat(64);
  const prepared = await prepareAndRead(host, {
    mode: "readOnlyCheckout",
    repositoryId: "fixture",
    commit: git(repository, "rev-parse", "HEAD"),
    inputDigest,
  });
  if (prepared.phase !== "completed") throw new Error("read-only checkout was not prepared");
  const { handle, generation } = prepared.result.workspace;
  const workspace = host.hostState.getWorkspace(handle);
  if (!workspace) throw new Error("read-only fixture workspace disappeared");
  const workload = await sealInput(host, prepared.owner, "capability_instructions",
    JSON.stringify([{
      id: "read-check", workload: "check",
      command: "test \"$(cat input.txt)\" = approved && if (printf changed > input.txt); then exit 73; fi",
      timeoutMs: 10_000,
    }]));
  const manifest = await sealInput(host, prepared.owner, "capability_profile", JSON.stringify({
    version: 1,
    workspaceInputDigest: inputDigest,
    files: [{ path: "workload-declarations.json", ...workload }],
  }));
  const command = { id: randomUUID(), kind: "workspace.materialize", issuedAt: new Date().toISOString() };
  const materialize = await addressedRequest(host, `/v1/workspaces/${handle}/materialization`, {
    workspaceProtocol: 1, owner: prepared.owner, command,
    payload: { generation, manifestDigest: manifest.sha256, objects: [manifest, workload] },
  });
  expect(materialize.status).toBe(202);
  await materialize.body?.cancel();
  expect(await waitForWorkspaceReceipt(host, command.id)).toMatchObject({ phase: "completed" });

  const run = { id: randomUUID(), kind: "workspace.run", issuedAt: new Date().toISOString() };
  const submitted = await addressedRequest(host, `/v1/workspaces/${handle}/commands`, {
    workspaceProtocol: 1, owner: prepared.owner, command: run,
    payload: { generation, inputGeneration: 1, inputDigest: manifest.sha256, declarationId: "read-check", workload: "check" },
  });
  expect(submitted.status).toBe(202);
  await submitted.body?.cancel();
  const result = await waitForWorkspaceReceipt(host, run.id);
  expect(await readFile(join(workspace.realPath, "input.txt"), "utf8")).toBe("approved\n");
  if (process.platform === "darwin" || process.env.MAISTER_TEST_ADDRESSED_READ_ONLY === "1") {
    expect(result).toMatchObject({ phase: "completed", result: { exitCode: 0, quiescence: "proved" } });
  } else {
    expect(result).not.toMatchObject({ phase: "completed", result: { exitCode: 73 } });
  }
}, 30_000);

it.each(["push", "merge", "rebase", "remote rejection"] as const)("IT-RPW-06 IT-EDGE-RPW-04 C-10 publishes one retained ref and reconciles its exact receipt after restart (%s)", async (scenario) => {
  const integration = scenario === "merge" || scenario === "rebase" ? scenario : undefined;
  const root = await createRuntimeRoot("stage-c-retained-publish-");
  const remote = join(root, "approved.git");
  const source = join(root, "source");
  git(root, "init", "--bare", "-b", "main", remote);
  git(remote, "config", "core.logAllRefUpdates", "true");
  git(root, "init", "-b", "main", source);
  await writeFile(join(source, "input.txt"), "base\n");
  git(source, "add", "--", "input.txt");
  git(source, "commit", "-m", "base");
  const base = git(source, "rev-parse", "HEAD");
  git(source, "push", "--", remote, "HEAD:refs/heads/main");
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: remote }));
  const host = await bootTestHost({ runtimeRoot: root });
  const prepared = await prepareAndRead(host, { mode: "ownWorktree", repositoryId: "fixture", commit: base, inputDigest: "a".repeat(64) });
  if (prepared.phase !== "completed") throw new Error("publication fixture did not prepare");
  const { handle, generation } = prepared.result.workspace;
  const workspace = host.hostState.getWorkspace(handle);
  if (!workspace) throw new Error("publication fixture has no checkout");
  await writeFile(join(workspace.realPath, "input.txt"), "approved promotion\n");
  git(workspace.realPath, "add", "--", "input.txt");
  git(workspace.realPath, "commit", "-m", "approved promotion");
  const head = git(workspace.realPath, "rev-parse", "HEAD");
  if (integration) {
    await writeFile(join(source, "upstream.txt"), "approved target avance\n");
    git(source, "add", "--", "upstream.txt");
    git(source, "commit", "-m", "advance target independently");
    git(source, "push", "--", remote, "HEAD:refs/heads/main");
  }
  const priorTarget = git(source, "rev-parse", "HEAD");
  const observe = (branch: string) =>
    addressedRequest(host, `/v1/workspaces/${handle}/publication-target?generation=${generation}&remoteId=fixture&targetRef=refs/heads/${branch}`);
  const target = await observe("main");
  expect(target.status).toBe(200);
  const initial = await target.json() as WorkspacePublicationObservation;
  expect(initial).toMatchObject({
    generation, remoteId: "fixture", targetRef: "refs/heads/main", priorTarget,
    workspaceHead: head, reviewDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    observationRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(await (await observe("main")).json()).toEqual(initial);
  expect(await (await observe("absent")).json()).toMatchObject({ priorTarget: null });
  const checkout = workspace.realPath;
  await writeFile(join(checkout, "input.txt"), "stale review\n");
  const changedReview = await (await observe("main")).json() as WorkspacePublicationObservation;
  expect(changedReview.reviewDigest).not.toBe(initial.reviewDigest);
  expect(changedReview.observationRevision).not.toBe(initial.observationRevision);
  git(checkout, "restore", "input.txt");
  git(checkout, "config", "--add", "remote.origin.url", remote);
  const multiOrigin = await observe("main");
  expect(multiOrigin.status).toBe(409);
  expect(await multiOrigin.json()).toMatchObject({
    code: "PRECONDITION",
    details: { reason: "source_ref_unapproved" },
  });
  git(checkout, "config", "--replace-all", "remote.origin.url", remote);
  git(checkout, "config", "remote.origin.url", "alias:target");
  git(checkout, "config", "url." + remote + ".insteadOf", "alias:target");
  const aliasedOrigin = await observe("main");
  expect(aliasedOrigin.status).toBe(409);
  expect(await aliasedOrigin.json()).toMatchObject({
    code: "PRECONDITION",
    details: { reason: "source_ref_unapproved" },
  });
  git(checkout, "config", "--unset", "url." + remote + ".insteadOf");
  git(checkout, "config", "remote.origin.url", remote);
  const command = {
    workspaceProtocol: 1,
    command: { id: randomUUID(), kind: "workspace.publish", issuedAt: new Date().toISOString() },
    owner: { kind: "workspaceOperation", hostKey: host.hostState.hostKey, workspaceHandle: handle, workspaceGeneration: generation, claimId: randomUUID(), fence: 1 },
    payload: { generation, expected: { head, remoteId: "fixture", targetRef: "refs/heads/main", priorTarget }, publication: "promote", ...(integration ? { integration } : {}) },
  };
  const route = `/v1/workspaces/${handle}/publication`;
  if (scenario === "remote rejection") {
    const hook = join(remote, "hooks", "pre-receive");
    await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    try {
      const accepted = await addressedRequest(host, route, command);
      expect(accepted.status).toBe(202);
      await accepted.body?.cancel();
      await vi.waitFor(async () => {
        const response = await addressedRequest(host, `/v1/commands/${command.command.id}`);
        expect(await response.json()).toMatchObject({
          phase: "rejected",
          refusal: { details: { reason: "publication_refused" } },
        });
      }, { timeout: 10_000 });
      expect(git(remote, "rev-parse", "refs/heads/main")).toBe(priorTarget);
      expect(host.hostState.getWorkspaceExecutionState(handle)?.operationClaimId).toBeNull();
    } finally {
      await rm(hook);
    }
    command.command.id = randomUUID();
    command.owner.claimId = randomUUID();
    command.owner.fence += 1;
  }
  vi.spyOn(host.hostState, "putReceiptWithRuntimeEvent").mockImplementationOnce(() => {
    throw new Error("fixture interrupted after the Git push and before the terminal SQLite commit");
  });
  const first = await addressedRequest(host, route, command);
  expect(first.status).toBe(202);
  await first.body?.cancel();
  const observedTarget = await vi.waitFor(() => {
    const observed = git(remote, "rev-parse", "refs/heads/main");
    expect(observed).not.toBe(priorTarget);
    return observed;
  }, { timeout: 5_000 });
  if (integration) {
    expect(git(remote, "show", `${observedTarget}:input.txt`)).toBe("approved promotion");
    expect(git(remote, "show", `${observedTarget}:upstream.txt`)).toBe("approved target avance");
    expect(git(remote, "show", "-s", "--format=%P", observedTarget)).toBe(
      integration === "merge" ? `${priorTarget} ${head}` : priorTarget,
    );
    expect(git(workspace.realPath, "rev-parse", "HEAD")).toBe(head);
  } else expect(observedTarget).toBe(head);
  await host.stop();
  // A successful remote mutation left only the accepted request and the writer fence.
  const persisted = new DatabaseSync(join(host.stateDir, HOST_STATE_FILE), { readOnly: true });
  try {
    expect(persisted.prepare("SELECT phase FROM command_receipts WHERE command_id=?").get(command.command.id)?.phase).toBe("accepted");
  } finally {
    persisted.close();
  }
  const restarted = await bootTestHost({ runtimeRoot: root });
  expect((await addressedRequest(restarted, route, command)).status).toBe(202);
  await vi.waitFor(async () => {
    const response = await addressedRequest(restarted, `/v1/commands/${command.command.id}`);
    expect(await response.json()).toMatchObject({ operationId: "stageCPublish", phase: "completed", owner: command.owner,
      result: { publication: "promote", git: { head, priorTarget, observedTarget, generation } },
    });
  }, { timeout: 5_000 });
  const stale = {
    ...command, command: { ...command.command, id: randomUUID() },
    owner: { ...command.owner, claimId: randomUUID(), fence: command.owner.fence + 1 },
  };
  expect((await addressedRequest(restarted, route, stale)).status).toBe(202);
  await vi.waitFor(async () => {
    const response = await addressedRequest(restarted, `/v1/commands/${stale.command.id}`);
    expect(await response.json()).toMatchObject({ phase: "rejected", refusal: { details: { reason: "target_ref_changed" } } });
  }, { timeout: 5_000 });
  expect(git(remote, "reflog", "show", "--format=%H", "refs/heads/main").split("\n")).toEqual(
    integration ? [observedTarget, priorTarget, base] : [observedTarget, priorTarget],
  );
}, 30_000);

it("C-10 opens one provider PR from the approved retained checkout after a lost receipt", async () => {
  const root = await createRuntimeRoot("stage-c-retained-pr-");
  const repository = join(root, "upstream.git");
  const seed = join(root, "seed");
  git(root, "init", "--bare", "-b", "main", repository);
  git(root, "init", "-b", "main", seed);
  await writeFile(join(seed, "feature.txt"), "base\n");
  git(seed, "add", "--", "feature.txt");
  git(seed, "commit", "-m", "base");
  git(seed, "push", "--", repository, "HEAD:refs/heads/main");
  const base = git(seed, "rev-parse", "HEAD");
  const { source, path, created: providerRecord } = await installLocalPullRequestProvider(root, repository);
  vi.stubEnv("PATH", path);
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: source }));
  const host = await bootTestHost({ runtimeRoot: root });
  const prepared = await prepareAndRead(host, { mode: "ownWorktree", repositoryId: "fixture", commit: base, inputDigest: "a".repeat(64) });
  if (prepared.phase !== "completed") throw new Error("PR fixture did not prepare");
  const { handle, generation } = prepared.result.workspace;
  const checkout = host.hostState.getWorkspace(handle);
  if (!checkout) throw new Error("PR fixture has no worktree");
  await writeFile(join(checkout.realPath, "feature.txt"), "reviewed\n");
  git(checkout.realPath, "commit", "-am", "reviewed");
  const head = git(checkout.realPath, "rev-parse", "HEAD");
  const request = {
    workspaceProtocol: 1,
    command: { kind: "workspace.publish", id: randomUUID(), issuedAt: new Date().toISOString() },
    owner: { kind: "workspaceOperation", hostKey: host.hostState.hostKey,
      workspaceHandle: handle, workspaceGeneration: generation, claimId: randomUUID(), fence: 1 },
    payload: {
      generation, publication: "openPullRequest",
      expected: { head, remoteId: "fixture", targetRef: "refs/heads/feature", priorTarget: null },
      pullRequest: { baseRef: "refs/heads/main", baseCommit: base, title: "Fixture PR", body: "Reviewed", draft: false },
    },
  };
  vi.spyOn(host.hostState, "putReceiptWithRuntimeEvent").mockImplementationOnce(() => {
    throw new Error("fixture stopped after the provider accepted the PR");
  });
  const route = `/v1/workspaces/${handle}/publication`;
  const accepted = await addressedRequest(host, route, request);
  expect(accepted.status).toBe(202);
  await accepted.body?.cancel();
  await vi.waitFor(async () => expect(await readFile(providerRecord, "utf8")).toBe("created\n"), { timeout: 10_000 }).catch(async (cause: unknown) => {
    const receipt = await addressedRequest(host, `/v1/commands/${request.command.id}`);
    throw new Error(`Provider creation was not observed. Command receipt: ${await receipt.text()}`, { cause });
  });
  await host.stop();
  await writeFile(join(seed, "feature.txt"), "new base while offline\n");
  git(seed, "commit", "-am", "advance upstream after PR creation");
  git(seed, "push", "--", repository, "HEAD:refs/heads/main");
  const restarted = await bootTestHost({ runtimeRoot: root });
  expect((await addressedRequest(restarted, route, request)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(restarted, request.command.id)).toMatchObject({
    phase: "completed",
    result: {
      publication: "openPullRequest",
      git: { head, observedTarget: head, priorTarget: null, generation },
      pullRequest: { url: localPullRequestUrl, number: 7, reused: true },
    },
  });
  expect(git(repository, "rev-parse", "refs/heads/feature")).toBe(head);
  expect(await readFile(providerRecord, "utf8")).toBe("created\n");
}, 30_000);

it.each(["lost", "indeterminate"])("C-10 settles an exact retained sync after a %s receipt", async (initial) => {
  const root = await createRuntimeRoot("stage-c-retained-sync-");
  const repo = join(root, "source");
  git(root, "init", "-b", "main", repo);
  await writeFile(join(repo, "input.txt"), "base\n");
  git(repo, "add", "--", "input.txt");
  git(repo, "commit", "-m", "base");
  const head = git(repo, "rev-parse", "HEAD");
  git(repo, "branch", "feature", head);
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: repo }));
  const host = await bootTestHost({ runtimeRoot: root });
  const prepared = await prepareAndRead(host, {
    mode: "ownWorktree", repositoryId: "fixture", commit: head, inputDigest: "a".repeat(64),
  });
  if (prepared.phase !== "completed") throw new Error("sync fixture did not prepare");
  const { handle, generation } = prepared.result.workspace;
  const checkout = host.hostState.getWorkspace(handle);
  if (!checkout) throw new Error("sync fixture has no checkout");
  await writeFile(join(repo, "input.txt"), "upstream advanced\n");
  git(repo, "commit", "-am", "upstream advanced");
  const target = git(repo, "rev-parse", "HEAD");
  const command = {
    workspaceProtocol: 1,
    command: { id: randomUUID(), kind: "workspace.sync", issuedAt: new Date().toISOString() },
    owner: { kind: "workspaceOperation", hostKey: host.hostState.hostKey, workspaceHandle: handle, workspaceGeneration: generation, claimId: randomUUID(), fence: 3 },
    payload: {
      generation,
      expected: { head, remoteId: "fixture", targetRef: "refs/heads/main", priorTarget: target },
      strategy: "fastForward",
      publish: { targetRef: "refs/heads/feature", priorTarget: head },
    },
  };
  const stale = {
    ...command,
    command: { ...command.command, id: randomUUID() },
    owner: { ...command.owner, claimId: randomUUID(), fence: 1 },
    payload: { ...command.payload, expected: { ...command.payload.expected, priorTarget: head } },
  };
  const route = `/v1/workspaces/${handle}/sync`;
  expect((await addressedRequest(host, route, stale)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(host, stale.command.id)).toMatchObject({
    phase: "rejected", refusal: { details: { reason: "target_ref_changed" } },
  });
  const stalePublication = {
    ...command,
    command: { ...command.command, id: randomUUID() },
    owner: { ...command.owner, claimId: randomUUID(), fence: 2 },
    payload: { ...command.payload, publish: { ...command.payload.publish, priorTarget: null } },
  };
  expect((await addressedRequest(host, route, stalePublication)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(host, stalePublication.command.id)).toMatchObject({
    phase: "rejected", refusal: { details: { reason: "target_ref_changed" } },
  });
  expect(git(repo, "rev-parse", "refs/heads/feature")).toBe(head);
  expect(git(checkout.realPath, "rev-parse", "HEAD")).toBe(head);
  const persist = host.hostState.putReceiptWithRuntimeEvent.bind(host.hostState);
  vi.spyOn(host.hostState, "putReceiptWithRuntimeEvent").mockImplementationOnce((row, event) => {
    if (initial === "lost") throw new Error("fixture interrupted before the SQLite commit");
    const outcome = { condition: "effect_unconfirmed" };
    const outcomeSha256 = workspaceEvidenceDigest(outcome);
    const { result: _result, sourceDigest: _source, ...body } = row.body as Record<string, unknown>;
    return persist({
      ...row,
      phase: "rejected",
      body: { ...body, ...outcome, outcomeSha256, workspacePhase: "indeterminate" },
    }, {
      ...event,
      draft: { ...event.draft, payload: { ...event.draft.payload, phase: "indeterminate", outcomeSha256 } },
    });
  });
  expect((await addressedRequest(host, route, command)).status).toBe(202);
  await vi.waitFor(() => expect(git(checkout.realPath, "rev-parse", "HEAD")).toBe(target), { timeout: 5_000 });
  await host.stop();
  const restarted = await bootTestHost({ runtimeRoot: root });
  const receiptUrl = `/v1/commands/${command.command.id}`;
  const original = await (await addressedRequest(restarted, receiptUrl)).json() as {
    phase: string; eventId?: string; outcomeSha256?: string;
  };
  expect(original.phase).toBe(initial === "lost" ? "accepted" : "indeterminate");
  expect((await addressedRequest(restarted, route, command)).status).toBe(202);
  const latest = await vi.waitFor(async () => {
    const receipt = await (await addressedRequest(restarted, receiptUrl)).json() as { eventId?: string };
    expect(receipt).toMatchObject({
      operationId: "stageCSync", phase: "completed", owner: command.owner,
      result: {
        generation, head: target, priorTarget: target, observedTarget: target, behind: 1,
        publication: { targetRef: "refs/heads/feature", priorTarget: head, observedTarget: target },
      },
    });
    return receipt;
  }, { timeout: 10_000 });
  if (original.eventId) {
    expect(latest.eventId).not.toBe(original.eventId);
    const prior = await addressedRequest(restarted, `${receiptUrl}?eventId=${original.eventId}`);
    expect(prior.status).toBe(200);
    expect(await prior.json()).toEqual(original);
  }
  expect(await readFile(join(checkout.realPath, "input.txt"), "utf8")).toBe("upstream advanced\n");
  expect(git(checkout.realPath, "reflog", "show", "--format=%H", "HEAD").split("\n").slice(0, 2)).toEqual([target, head]);
  expect(git(repo, "reflog", "show", "--format=%H", "refs/heads/feature")).toBe(`${target}\n${head}`);
}, 30_000);

it("C-10 prepares one retained resolver conflict across an interrupted host receipt", async () => {
  const root = await createRuntimeRoot("stage-c-resolver-");
  const repo = join(root, "source");
  git(root, "init", "-b", "main", repo);
  await writeFile(join(repo, "input.txt"), "base\n");
  git(repo, "add", "--", "input.txt");
  git(repo, "commit", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "branch", "resolution", base);
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: repo }));
  const host = await bootTestHost({ runtimeRoot: root });
  const prepared = await prepareAndRead(host, {
    mode: "ownWorktree", repositoryId: "fixture", commit: base, inputDigest: "a".repeat(64),
  });
  if (prepared.phase !== "completed") throw new Error("resolver checkout was not prepared");
  const { handle, generation } = prepared.result.workspace;
  const checkout = host.hostState.getWorkspace(handle);
  if (!checkout) throw new Error("resolver checkout was not retained");
  await writeFile(join(checkout.realPath, "input.txt"), "reviewed local\n");
  git(checkout.realPath, "commit", "-am", "reviewed local");
  const local = git(checkout.realPath, "rev-parse", "HEAD");
  await writeFile(join(repo, "input.txt"), "approved upstream\n");
  git(repo, "commit", "-am", "approved upstream");
  const target = git(repo, "rev-parse", "HEAD");
  const command = {
    workspaceProtocol: 1,
    command: { id: randomUUID(), kind: "workspace.sync", issuedAt: new Date().toISOString() },
    owner: { kind: "workspaceOperation", hostKey: host.hostState.hostKey, workspaceHandle: handle,
      workspaceGeneration: generation, claimId: randomUUID(), fence: 1 },
    payload: { generation, expected: { head: local, remoteId: "fixture", targetRef: "refs/heads/main", priorTarget: target },
      strategy: "merge", onConflict: "prepareResolver",
      publish: { targetRef: "refs/heads/resolution", priorTarget: base } },
  };
  const route = `/v1/workspaces/${handle}/sync`;
  vi.spyOn(host.hostState, "putReceiptWithRuntimeEvent").mockImplementationOnce(() => {
    throw new Error("fixture interrupted before the prepared conflict receipt");
  });
  expect((await addressedRequest(host, route, command)).status).toBe(202);
  await vi.waitFor(() => expect(git(checkout.realPath, "rev-parse", "MERGE_HEAD")).toBe(target), { timeout: 5_000 });
  const conflicted = await readFile(join(checkout.realPath, "input.txt"), "utf8");
  expect(conflicted).toMatch(/<<<<<<<[\s\S]*reviewed local[\s\S]*approved upstream[\s\S]*>>>>>>>/u);
  await host.stop();
  const restarted = await bootTestHost({ runtimeRoot: root });
  expect((await addressedRequest(restarted, route, command)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(restarted, command.command.id)).toMatchObject({
    phase: "completed", result: { generation, head: local, observedTarget: target,
      conflictedFiles: ["input.txt"] },
  });
  expect(await readFile(join(checkout.realPath, "input.txt"), "utf8")).toBe(conflicted);
  expect(git(repo, "rev-parse", "refs/heads/main")).toBe(target);
  expect(git(repo, "rev-parse", "refs/heads/resolution")).toBe(base);

  await writeFile(join(checkout.realPath, "input.txt"), "reviewed local\napproved upstream\n");
  git(checkout.realPath, "add", "--", "input.txt");
  git(checkout.realPath, "commit", "-m", "Resolve both inputs");
  const resolution = git(checkout.realPath, "rev-parse", "HEAD");
  const verification = {
    ...command,
    command: { ...command.command, id: randomUUID() },
    owner: { ...command.owner, fence: 2 },
    payload: { ...command.payload, onConflict: undefined, resolver: { commandId: command.command.id, action: "verify" } },
  };
  vi.spyOn(restarted.hostState, "putReceiptWithRuntimeEvent").mockImplementationOnce(() => {
    throw new Error("fixture interrupted after the resolved branch updated");
  });
  expect((await addressedRequest(restarted, route, verification)).status).toBe(202);
  await vi.waitFor(() => expect(git(repo, "rev-parse", "refs/heads/resolution")).toBe(resolution), { timeout: 5_000 });
  await restarted.stop();
  const finalHost = await bootTestHost({ runtimeRoot: root });
  expect((await addressedRequest(finalHost, route, verification)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(finalHost, verification.command.id)).toMatchObject({
    phase: "completed",
    result: { head: resolution, resolverSettlement: "verified", publication: { observedTarget: resolution } },
  });
  expect(git(repo, "reflog", "show", "--format=%H", "refs/heads/resolution")).toBe(`${resolution}\n${base}`);
}, 30_000);

it.each(["ownWorktree", "readOnlyCheckout", "emptyDirectory"] as const)(
  "IT-RPC-12 IT-EDGE-RPC-08 requires positive disposition and verified removal for %s", async (mode) => {
    const root = await createRuntimeRoot("retained-removal-");
    const repository = join(root, "source");
    git(root, "init", "-b", "main", repository);
    await writeFile(join(repository, "tracked.txt"), "base\n");
    git(repository, "add", "--", "tracked.txt");
    git(repository, "commit", "-m", "base");
    const commit = git(repository, "rev-parse", "HEAD");
    vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: repository }));
    const host = await bootTestHost({ runtimeRoot: root });
    const inputDigest = "a".repeat(64);
    const prepared = await prepareAndRead(host, mode === "emptyDirectory"
      ? { mode, inputDigest }
      : { mode, repositoryId: "fixture", commit, inputDigest });
    if (prepared.phase !== "completed") throw new Error("Expected an owned allocation");
    const { handle, generation } = prepared.result.workspace;
    const checkout = host.hostState.getWorkspace(handle);
    if (!checkout) throw new Error("Missing physical checkout");
    const issuedAt = new Date().toISOString();
    const owner = {
      kind: "workspaceOperation", hostKey: host.hostState.hostKey, workspaceHandle: handle,
      workspaceGeneration: generation, claimId: randomUUID(), fence: 1,
    };
    const dispositionId = randomUUID();
    const quiescenceId = randomUUID();
    const disposition = mode === "emptyDirectory" ? "empty_verified"
      : mode === "readOnlyCheckout" ? "clean_verified" : "archive";
    const preserve = {
      workspaceProtocol: 1, owner, command: { id: dispositionId, kind: "workspace.preserve", issuedAt },
      payload: { generation, disposition, quiescenceId },
    };
    if (mode === "ownWorktree") {
      const shared = await prepareAndRead(host, {
        mode: "sharedWorktree", parentHandle: handle, parentGeneration: generation, inputDigest,
      });
      if (shared.phase !== "completed") throw new Error("Missing child reference");
      const blockedId = randomUUID();
      const blocked = await addressedRequest(host, `/v1/workspaces/${handle}/preserve`, {
        ...preserve, owner: { ...owner, claimId: randomUUID() },
        command: { ...preserve.command, id: blockedId },
      });
      expect(blocked.status).toBe(202);
      await blocked.body?.cancel();
      expect(await waitForWorkspaceReceipt(host, blockedId)).toMatchObject({
        phase: "rejected", refusal: { details: { reason: "workspace_writer_active" } },
      });
      expect(host.hostState.releaseWorkspace(shared.result.workspace.handle, issuedAt)).toBe(true);
      expect(git(checkout.repoPath!, "worktree", "list", "--porcelain")).toContain(checkout.realPath);
      expect(await readFile(join(checkout.realPath, "tracked.txt"), "utf8")).toBe("base\n");
    }
    expect(host.hostState.releaseWorkspace(handle, issuedAt)).toBe(false);
    expect((await addressedRequest(host, `/v1/workspaces/${handle}/preserve`, preserve)).status).toBe(202);
    const evidence = await waitForWorkspaceReceipt(host, dispositionId) as { result: { proof: string } };
    expect(evidence).toMatchObject({ phase: "completed", result: {
      dispositionId, disposition, generation, proof: expect.stringMatching(/^[0-9a-f]{64}$/),
      ...(mode === "emptyDirectory" ? { empty: true } : mode === "readOnlyCheckout" ? { baseline: commit }
        : { retainedCommit: expect.any(String), retainedRef: expect.any(String) }),
    } });
    const release = async (proof: string) => {
      const id = randomUUID();
      const response = await fetch(`${host.url}/v1/workspaces/${handle}`, {
        method: "DELETE",
        headers: { [EXECUTION_HOST_KEY_HEADER]: owner.hostKey, "content-type": "application/json" },
        body: JSON.stringify({
          workspaceProtocol: 1, owner, command: { id, kind: "workspace.release", issuedAt },
          payload: { generation, dispositionId, quiescenceId, disposition, proof },
        }),
      });
      expect(response.status).toBe(202);
      await response.body?.cancel();
      return waitForWorkspaceReceipt(host, id);
    };
    expect(await release("0".repeat(64))).toMatchObject({ phase: "rejected", refusal: { details: { reason: "retained_disposition_required" } } });
    const unexpected = join(checkout.realPath, "new-work");
    await writeFile(unexpected, "not preserved");
    expect(await release(evidence.result.proof)).toMatchObject({ phase: "rejected", refusal: { details: { reason: "retained_disposition_required" } } });
    expect(await readFile(unexpected, "utf8")).toBe("not preserved");
    await rm(unexpected);
    expect(await release(evidence.result.proof)).toMatchObject({ phase: "completed", result: {
      handle, generation, dispositionId, disposition, removed: true, proof: evidence.result.proof,
      gitRegistration: mode === "emptyDirectory" ? "never_registered" : "removed",
    } });
    await expect(stat(checkout.realPath)).rejects.toMatchObject({ code: "ENOENT" });
    if (checkout.repoPath) expect(git(checkout.repoPath, "worktree", "list", "--porcelain")).not.toContain(checkout.realPath);
  }, 30_000);

it("IT-EDGE-RPC-08 marks ownWorktree release indeterminate when checkout disappeared without removal proof", async () => {
  const root = await createRuntimeRoot("stage-c-missing-own-wt-");
  const repository = join(root, "source");
  git(root, "init", "-b", "main", repository);
  await writeFile(join(repository, "tracked.txt"), "base\n");
  git(repository, "add", "--", "tracked.txt");
  git(repository, "commit", "-m", "base");
  const commit = git(repository, "rev-parse", "HEAD");
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: repository }));
  const host = await bootTestHost({ runtimeRoot: root });
  const prepared = await prepareAndRead(host, {
    mode: "ownWorktree", repositoryId: "fixture", commit, inputDigest: "a".repeat(64),
  });
  if (prepared.phase !== "completed") throw new Error("fixture was not prepared");
  const { handle, generation } = prepared.result.workspace;
  const checkout = host.hostState.getWorkspace(handle);
  if (!checkout?.repoPath) throw new Error("fixture has no owned checkout");
  const issuedAt = new Date().toISOString();
  const owner = {
    kind: "workspaceOperation", hostKey: host.hostState.hostKey, workspaceHandle: handle,
    workspaceGeneration: generation, claimId: randomUUID(), fence: 1,
  };
  const dispositionId = randomUUID();
  const quiescenceId = randomUUID();
  expect((await addressedRequest(host, `/v1/workspaces/${handle}/preserve`, {
    workspaceProtocol: 1, owner, command: { id: dispositionId, kind: "workspace.preserve", issuedAt },
    payload: { generation, disposition: "archive", quiescenceId },
  })).status).toBe(202);
  const evidence = await waitForWorkspaceReceipt(host, dispositionId) as { phase: string; result: { proof: string } };
  expect(evidence.phase).toBe("completed");
  await rm(checkout.realPath, { recursive: true });
  expect(git(checkout.repoPath, "worktree", "list", "--porcelain")).toContain(checkout.realPath);
  const releaseId = randomUUID();
  const response = await fetch(`${host.url}/v1/workspaces/${handle}`, {
    method: "DELETE",
    headers: { [EXECUTION_HOST_KEY_HEADER]: owner.hostKey, "content-type": "application/json" },
    body: JSON.stringify({
      workspaceProtocol: 1, owner, command: { id: releaseId, kind: "workspace.release", issuedAt },
      payload: { generation, dispositionId, quiescenceId, disposition: "archive", proof: evidence.result.proof },
    }),
  });
  expect(response.status).toBe(202);
  await response.body?.cancel();
  expect(await waitForWorkspaceReceipt(host, releaseId)).toMatchObject({ phase: "indeterminate", condition: "effect_unconfirmed" });
  expect(host.hostState.getWorkspace(handle)?.releasedAt).toBeNull();
}, 30_000);

it.each(["restart", "interrupted-removal", "missing", "concurrent-ref-advance"] as const)("C-10 preserves dirty tracked and untracked files before releasing a retained address (%s)", async (boundary) => {
  const root = await createRuntimeRoot("stage-c-retained-archive-");
  const repository = join(root, "source");
  git(root, "init", "-b", "main", repository);
  await writeFile(join(repository, "tracked.txt"), "base\n");
  git(repository, "add", "--", "tracked.txt");
  git(repository, "commit", "-m", "base");
  const commit = git(repository, "rev-parse", "HEAD");
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: repository }));
  const host = await bootTestHost({ runtimeRoot: root });
  const runId = randomUUID();
  const branchRef = `refs/heads/maister-op/${runId}`;
  const prepared = await prepareAndRead(host, {
    mode: "ownWorktree", repositoryId: "fixture", commit, inputDigest: "a".repeat(64),
    ...(boundary === "concurrent-ref-advance" ? { branch: { ref: branchRef, exclusive: true } } : {}),
  }, runId);
  if (prepared.phase !== "completed") throw new Error("archive fixture was not prepared");
  const { handle, generation } = prepared.result.workspace;
  const checkout = host.hostState.getWorkspace(handle);
  if (!checkout?.repoPath) throw new Error("archive fixture has no owned checkout");
  if (boundary === "concurrent-ref-advance") {
    const publication = await addressedRequest(host,
      `/v1/workspaces/${handle}/publication-target?generation=${generation}&remoteId=fixture&targetRef=refs/heads/main`);

    expect(publication.status).toBe(409);
    expect(await publication.json()).toMatchObject({
      details: { reason: "operational_delivery_forbidden" },
    });
  }
  await writeFile(join(checkout.realPath, "tracked.txt"), "dirty before archive\n");
  await writeFile(join(checkout.realPath, "untracked.txt"), "untracked before archive\n");
  const issuedAt = new Date().toISOString();
  const owner = {
    kind: "workspaceOperation", hostKey: host.hostState.hostKey, workspaceHandle: handle,
    workspaceGeneration: generation, claimId: randomUUID(), fence: 1,
  };
  const preserveId = randomUUID();
  const quiescenceId = randomUUID();
  const preserve = {
    workspaceProtocol: 1, owner, command: { id: preserveId, kind: "workspace.preserve", issuedAt },
    payload: { generation, disposition: "archive", quiescenceId },
  };
  expect((await addressedRequest(host, `/v1/workspaces/${handle}/preserve`, preserve)).status).toBe(202);
  const archived = await vi.waitFor(async () => {
    const body = await (await addressedRequest(host, `/v1/commands/${preserveId}`)).json() as {
      result: { dispositionId: string; retainedCommit: string; retainedRef: string; proof: string };
    };
    expect(body).toMatchObject({ phase: "completed", result: {
      dispositionId: preserveId, retainedCommit: expect.stringMatching(/^[0-9a-f]{40}$/),
    } });
    return body.result;
  }, { timeout: 10_000 });
  const releaseId = randomUUID();
  const remove = {
    workspaceProtocol: 1, owner, command: { id: releaseId, kind: "workspace.release", issuedAt },
    payload: { generation, dispositionId: archived.dispositionId, quiescenceId, disposition: "archive", proof: archived.proof },
  };
  const release = (target: BootedHost, request: typeof remove = remove) => fetch(`${target.url}/v1/workspaces/${handle}`, {
    method: "DELETE",
    headers: { [EXECUTION_HOST_KEY_HEADER]: owner.hostKey, "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  const changed = join(checkout.realPath, "tracked.txt");
  await writeFile(changed, "new work after archive\n");
  const staleReleaseId = randomUUID();
  expect((await release(host, { ...remove, command: { ...remove.command, id: staleReleaseId } })).status).toBe(202);
  await vi.waitFor(async () => {
    const failed = await addressedRequest(host, `/v1/commands/${staleReleaseId}`);
    expect(await failed.json()).toMatchObject({
      phase: "rejected", refusal: { details: { reason: "retained_disposition_required" } },
    });
  }, { timeout: 10_000 });
  expect(await readFile(changed, "utf8")).toBe("new work after archive\n");
  await writeFile(changed, "dirty before archive\n");
  if (boundary === "missing") {
    git(checkout.repoPath, "worktree", "remove", "--force", checkout.realPath);
    expect((await release(host)).status).toBe(202);
    expect(await waitForWorkspaceReceipt(host, releaseId)).toMatchObject({
      phase: "indeterminate", condition: "effect_unconfirmed",
    });
    expect(git(checkout.repoPath, "worktree", "list", "--porcelain")).not.toContain(checkout.realPath);
    expect(host.hostState.getWorkspace(handle)?.releasedAt).toBeNull();
    return;
  }
  let concurrentTip: string | undefined;
  if (boundary === "concurrent-ref-advance") {
    const repo = checkout.repoPath;
    const tree = git(repo, "rev-parse", `${commit}^{tree}`);
    const tip = git(repo, "commit-tree", tree, "-p", commit, "-m", "legitimate Git writer");
    const journal = host.hostState.journalWorkspaceRemoval;

    concurrentTip = tip;
    git(repo, "update-ref", "refs/heads/operator-sibling", tip, "0".repeat(tip.length));
    expect(git(repo, "rev-parse", branchRef)).toBe(commit);
    vi.spyOn(host.hostState, "journalWorkspaceRemoval").mockImplementationOnce((...args) => {
      journal(...args);
      git(repo, "update-ref", "--no-deref", branchRef, tip, commit);
    });
  } else if (boundary === "interrupted-removal") {
    const journal = host.hostState.journalWorkspaceRemoval;
    vi.spyOn(host.hostState, "journalWorkspaceRemoval").mockImplementationOnce((...args) => {
      journal(...args);
      rmSync(checkout.realPath, { recursive: true });
      throw new Error("fixture interrupted before removing Git registration");
    });
  } else {
    vi.spyOn(host.hostState, "putReceiptWithRuntimeEvent").mockImplementationOnce(() => {
      throw new Error("fixture interrupted after physical removal and before the release receipt");
    });
  }
  expect((await release(host)).status).toBe(202);
  await vi.waitFor(async () => await expect(stat(checkout.realPath)).rejects.toMatchObject({ code: "ENOENT" }), { timeout: 10_000 });
  if (concurrentTip) expect(git(checkout.repoPath, "rev-parse", branchRef)).toBe(concurrentTip);
  await host.stop();
  const restarted = await bootTestHost({ runtimeRoot: root });
  expect(restarted.hostState.getReceipt(releaseId)).toMatchObject({ phase: "accepted" });
  if (concurrentTip) {
    const response = await release(restarted);

    expect(response.status).toBe(202);
    await response.body?.cancel();
    await restarted.stop();
    expect(git(checkout.repoPath, "for-each-ref", "--format=%(objectname)", branchRef)).toBe(concurrentTip);
    const persisted = new DatabaseSync(join(restarted.stateDir, HOST_STATE_FILE), { readOnly: true });

    try {
      expect(persisted.prepare("SELECT phase FROM command_receipts WHERE command_id=?").get(releaseId)?.phase).toBe("accepted");
      expect(persisted.prepare("SELECT released_at FROM workspaces WHERE id=?").get(handle)?.released_at).toBeNull();
    } finally {
      persisted.close();
    }

    // for-each-ref omits a dangling symbolic ref, even though the ref still exists.
    const danglingTarget = "refs/heads/missing-operational-target";

    git(checkout.repoPath, "symbolic-ref", branchRef, danglingTarget);
    const dangling = await bootTestHost({ runtimeRoot: root });

    const retried = await release(dangling);

    expect(retried.status).toBe(202);
    await retried.body?.cancel();
    await dangling.stop();
    expect(git(checkout.repoPath, "symbolic-ref", "--quiet", branchRef)).toBe(danglingTarget);
    const unresolved = new DatabaseSync(join(dangling.stateDir, HOST_STATE_FILE), { readOnly: true });

    try {
      expect(unresolved.prepare("SELECT phase FROM command_receipts WHERE command_id=?").get(releaseId)?.phase).toBe("accepted");
      expect(unresolved.prepare("SELECT released_at FROM workspaces WHERE id=?").get(handle)?.released_at).toBeNull();
    } finally {
      unresolved.close();
    }

    git(checkout.repoPath, "update-ref", "--no-deref", branchRef, commit);
    const recovered = await bootTestHost({ runtimeRoot: root });

    const resumed = await release(recovered);

    expect(resumed.status).toBe(202);
    await resumed.body?.cancel();
    expect(await waitForWorkspaceReceipt(recovered, releaseId)).toMatchObject({
      phase: "completed",
      result: { removed: true, gitRegistration: "removed" },
    });
    expect(git(checkout.repoPath, "for-each-ref", "--format=%(objectname)", branchRef)).toBe("");
    expect(git(checkout.repoPath, "rev-parse", "refs/heads/operator-sibling")).toBe(concurrentTip);

    return;
  }
  expect((await release(restarted)).status).toBe(202);
  await vi.waitFor(async () => {
    const response = await addressedRequest(restarted, `/v1/commands/${releaseId}`);
    expect(await response.json()).toMatchObject({
      phase: "completed", result: { handle, generation, dispositionId: preserveId, removed: true, gitRegistration: "removed" },
    });
  }, { timeout: 10_000 });
  await expect(stat(checkout.realPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(git(checkout.repoPath, "worktree", "list", "--porcelain")).not.toContain(checkout.realPath);
  expect(git(checkout.repoPath, "show", archived.retainedCommit + ":tracked.txt")).toBe("dirty before archive");
  expect(git(checkout.repoPath, "show", archived.retainedCommit + ":untracked.txt")).toBe("untracked before archive");
  expect((await release(restarted)).status).toBe(202);
  if (boundary === "restart") {
    const query = {
      repositoryId: "fixture",
      ref: archived.retainedRef,
      pinnedCommit: archived.retainedCommit,
    };
    const resolved = await addressedRequest(restarted, "/v1/repositories/resolve-revision", query);
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toEqual({ ...query, commit: archived.retainedCommit });
    const changed = await addressedRequest(restarted, "/v1/repositories/resolve-revision", {
      ...query, pinnedCommit: commit,
    });
    expect(changed.status).toBe(409);
    const unpinned = await addressedRequest(restarted, "/v1/repositories/resolve-revision", {
      repositoryId: "fixture", ref: archived.retainedRef,
    });
    expect(unpinned.status).toBe(400);
    expect(await prepareAndRead(restarted, {
      mode: "ownWorktree", repositoryId: "fixture", commit,
      retainedRef: archived.retainedRef, inputDigest: "c".repeat(64),
    })).toMatchObject({
      phase: "rejected",
      refusal: { details: { reason: "source_commit_unavailable" } },
    });
    const successor = await prepareAndRead(restarted, {
      mode: "ownWorktree", repositoryId: "fixture", commit: archived.retainedCommit,
      retainedRef: archived.retainedRef, inputDigest: "d".repeat(64),
    });
    expect(successor.phase).toBe("completed");
    if (successor.phase !== "completed") throw new Error("archive restoration failed");
    const restored = restarted.hostState.getWorkspace(successor.result.workspace.handle);
    if (!restored) throw new Error("missing restored checkout");
    expect(await readFile(join(restored.realPath, "tracked.txt"), "utf8")).toBe("dirty before archive\n");
    expect(await readFile(join(restored.realPath, "untracked.txt"), "utf8")).toBe("untracked before archive\n");
  }
}, 30_000);

it("C-06 creates the declared workspace modes and refuses a stale root, missing commit and escaped directory alias", async () => {
  const root = await createRuntimeRoot("stage-c-workspace-modes-");
  const outside = await createRuntimeRoot("stage-c-workspace-outside-");
  const source = join(root, "source");
  const directory = join(root, "approved-directory");
  const alias = join(root, "escaped-directory");
  await mkdir(directory);
  await symlink(outside, alias);
  git(root, "init", "-b", "main", source);
  git(source, "commit", "--allow-empty", "-m", "base");
  const commit = git(source, "rev-parse", "HEAD");
  const inputDigest = "7".repeat(64);
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ source }));
  vi.stubEnv(
    "MAISTER_WORKSPACE_DIRECTORIES",
    JSON.stringify({ directory, alias }),
  );
  const host = await bootTestHost({ runtimeRoot: root });
  const own = await prepareAndRead(host, {
    mode: "ownWorktree",
    repositoryId: "source",
    commit,
    inputDigest,
  });
  if (own.phase !== "completed") throw new Error("root workspace failed");
  const parent = own.result.workspace;

  const shared = await prepareAndRead(host, {
    mode: "sharedWorktree",
    parentHandle: parent.handle,
    parentGeneration: parent.generation,
    inputDigest,
  });
  if (shared.phase !== "completed") throw new Error("shared workspace failed");
  expect(
    host.hostState.getWorkspace(shared.result.workspace.handle)?.realPath,
  ).toBe(host.hostState.getWorkspace(parent.handle)?.realPath);
  expect(
    await prepareAndRead(host, {
      mode: "sharedWorktree",
      parentHandle: parent.handle,
      parentGeneration: parent.generation + 1,
      inputDigest,
    }),
  ).toMatchObject({
    phase: "rejected",
    refusal: { details: { reason: "workspace_rejected" } },
  });
  expect(
    await prepareAndRead(host, {
      mode: "readOnlyCheckout",
      repositoryId: "source",
      commit,
      inputDigest,
    }),
  ).toMatchObject({
    phase: "completed",
    result: { workspace: { mode: "readOnlyCheckout", observedCommit: commit } },
  });
  expect(
    await prepareAndRead(host, { mode: "emptyDirectory", inputDigest }),
  ).toMatchObject({
    phase: "completed",
    result: { workspace: { mode: "emptyDirectory", observedCommit: null } },
  });
  expect(
    await prepareAndRead(host, {
      mode: "directory",
      directoryProfileId: "directory",
      inputDigest,
    }),
  ).toMatchObject({
    phase: "completed",
    result: { workspace: { mode: "directory", observedCommit: null } },
  });
  expect(
    await prepareAndRead(host, {
      mode: "directory",
      directoryProfileId: "directory",
      inputDigest,
    }),
  ).toMatchObject({
    phase: "rejected",
    refusal: { details: { reason: "workspace_rejected" } },
  });
  expect(
    await prepareAndRead(host, {
      mode: "directory",
      directoryProfileId: "alias",
      inputDigest,
    }),
  ).toMatchObject({
    phase: "rejected",
    refusal: { details: { reason: "workspace_rejected" } },
  });
  expect(
    await prepareAndRead(host, {
      mode: "ownWorktree",
      repositoryId: "source",
      commit: "a".repeat(40),
      inputDigest,
    }),
  ).toMatchObject({
    phase: "rejected",
    refusal: { details: { reason: "source_commit_unavailable" } },
  });
}, 30_000);

it("IT-XRB-04: enforces update-existing-only branch push with exact lease, fast-forward check, and pre/post original PR verification without creating duplicate PRs", async () => {
  const root = await createRuntimeRoot("stage-c-xrb04-");
  const repository = join(root, "upstream.git");
  const seed = join(root, "seed");
  const prModeFile = join(root, "pr-mode.txt");
  const prViewCountFile = join(root, "pr-view-count.txt");

  git(root, "init", "--bare", "-b", "main", repository);
  git(root, "init", "-b", "main", seed);
  await writeFile(join(seed, "app.txt"), "base\n");
  git(seed, "add", "--", "app.txt");
  git(seed, "commit", "-m", "base");
  git(seed, "push", "--", repository, "HEAD:refs/heads/main");
  const base = git(seed, "rev-parse", "HEAD");

  // Predecessor published refs/heads/feature/cart@commitA.
  git(seed, "checkout", "-b", "feature/cart");
  await writeFile(join(seed, "cart.txt"), "v1\n");
  git(seed, "add", "--", "cart.txt");
  git(seed, "commit", "-m", "pred cart v1");
  git(seed, "push", "--", repository, "HEAD:refs/heads/feature/cart");
  const commitA = git(seed, "rev-parse", "HEAD");

  const { source, path, created: providerRecord } = await installLocalPullRequestProvider(root, repository);
  const shQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  await writeFile(prModeFile, "dynamic");
  await writeFile(prViewCountFile, "0");
  await writeFile(
    join(root, "bin", "gh"),
    `#!/bin/sh
case "$1 $2" in
  '--version ') printf 'gh fixture\\n' ;;
  'auth token') printf 'fixture-only\\n' ;;
  'pr view')
    test "$3" = "7" && test "$4" = "--repo" && test "$5" = "github.com/stage-c-fixture/repo" || exit 85
    mode=$(cat ${shQuote(prModeFile)})
    count=$(cat ${shQuote(prViewCountFile)})
    next=$((count + 1))
    printf '%s' "$next" > ${shQuote(prViewCountFile)}
    if test "$mode" = "closed"; then
      printf '{"url":"${localPullRequestUrl}","number":7,"state":"CLOSED","baseRefName":"main","headRefName":"feature/cart","isCrossRepository":false,"headRefOid":"%s","mergeable":"UNKNOWN","mergedAt":null,"mergeCommit":null}\\n' "$(git -C ${shQuote(repository)} rev-parse refs/heads/feature/cart)"
      exit 0
    fi
    if test "$mode" = "fork"; then
      printf '{"url":"${localPullRequestUrl}","number":7,"state":"OPEN","baseRefName":"main","headRefName":"feature/cart","isCrossRepository":true,"headRefOid":"%s","mergeable":"MERGEABLE","mergedAt":null,"mergeCommit":null}\\n' "$(git -C ${shQuote(repository)} rev-parse refs/heads/feature/cart)"
      exit 0
    fi
    if test "$mode" = "wrong-head"; then
      printf '{"url":"${localPullRequestUrl}","number":7,"state":"OPEN","baseRefName":"main","headRefName":"feature/other","isCrossRepository":false,"headRefOid":"%s","mergeable":"MERGEABLE","mergedAt":null,"mergeCommit":null}\\n' "$(git -C ${shQuote(repository)} rev-parse refs/heads/feature/cart)"
      exit 0
    fi
    if test "$mode" = "fail-second" && test "$next" -ge 2; then
      echo "simulated post-push provider outage" >&2
      exit 1
    fi
    printf '{"url":"${localPullRequestUrl}","number":7,"state":"OPEN","baseRefName":"main","headRefName":"feature/cart","isCrossRepository":false,"headRefOid":"%s","mergeable":"MERGEABLE","mergedAt":null,"mergeCommit":null}\\n' "$(git -C ${shQuote(repository)} rev-parse refs/heads/feature/cart)"
    ;;
  'pr create')
    printf 'created\\n' >> ${shQuote(providerRecord)}
    printf '%s\\n' '${localPullRequestUrl}'
    ;;
  *) exit 88 ;;
esac
`,
    { mode: 0o755 },
  );

  vi.stubEnv("PATH", path);
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: source }));
  const host = await bootTestHost({ runtimeRoot: root });

  // 1. Happy path: successor prepared from commitA adds commitC, updates existing
  // origin/feature/cart@commitA -> commitC and verifies original open PR #7.
  const prep1 = await prepareAndRead(host, {
    mode: "ownWorktree",
    repositoryId: "fixture",
    commit: commitA,
    inputDigest: "a".repeat(64),
  });
  if (prep1.phase !== "completed") throw new Error("XRB-04 prep1 failed");
  const ws1 = prep1.result.workspace;
  const checkout1 = host.hostState.getWorkspace(ws1.handle)!;
  await writeFile(join(checkout1.realPath, "cart.txt"), "v2 reviewed\n");
  git(checkout1.realPath, "commit", "-am", "cart v2");
  const commitC = git(checkout1.realPath, "rev-parse", "HEAD");

  const updateReq1 = {
    workspaceProtocol: 1 as const,
    command: { kind: "workspace.publish" as const, id: randomUUID(), issuedAt: new Date().toISOString() },
    owner: {
      kind: "workspaceOperation" as const,
      hostKey: host.hostState.hostKey,
      workspaceHandle: ws1.handle,
      workspaceGeneration: ws1.generation,
      claimId: randomUUID(),
      fence: 2,
    },
    payload: {
      generation: ws1.generation,
      publication: "push" as const,
      expected: {
        head: commitC,
        remoteId: "fixture",
        targetRef: "refs/heads/feature/cart",
        priorTarget: commitA,
      },
      updateExisting: {
        mode: "existing_only" as const,
        predecessorRunId: "run-pred-1",
        expectedPriorHead: commitA,
        baseRef: "refs/heads/main",
        baseCommit: git(repository, "rev-parse", "refs/heads/main"),
        pullRequest: {
          number: 7,
          url: localPullRequestUrl,
          baseRef: "refs/heads/main",
        },
      },
    },
  };

  // The base advanced after Review but the feature branch lease is still valid.
  const stale = {
    ...updateReq1,
    command: { ...updateReq1.command, id: randomUUID() },
    owner: { ...updateReq1.owner, claimId: randomUUID(), fence: 1 },
    payload: {
      ...updateReq1.payload,
      updateExisting: { ...updateReq1.payload.updateExisting, baseCommit: commitA },
    },
  };
  expect((await addressedRequest(host, `/v1/workspaces/${ws1.handle}/publication`, stale)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(host, stale.command.id)).toMatchObject({
    phase: "rejected",
    refusal: { details: { reason: "target_ref_changed" } },
  });
  expect(git(repository, "rev-parse", "refs/heads/feature/cart")).toBe(commitA);

  expect((await addressedRequest(host, `/v1/workspaces/${ws1.handle}/publication`, updateReq1)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(host, updateReq1.command.id)).toMatchObject({
    phase: "completed",
    result: {
      publication: "push",
      git: { head: commitC, priorTarget: commitA, observedTarget: commitC, generation: ws1.generation },
      pullRequest: { url: localPullRequestUrl, number: 7, reused: true },
    },
  });
  expect(git(repository, "rev-parse", "refs/heads/feature/cart")).toBe(commitC);
  expect(git(repository, "rev-parse", "refs/heads/main")).toBe(base);
  // Zero duplicate PR was ever created!
  await expect(stat(providerRecord)).rejects.toThrow();

  // 2. Create-on-miss is strictly refused.
  const missingRefReq = {
    ...updateReq1,
    command: { ...updateReq1.command, id: randomUUID() },
    owner: { ...updateReq1.owner, claimId: randomUUID(), fence: 3 },
    payload: {
      ...updateReq1.payload,
      expected: {
        ...updateReq1.payload.expected,
        targetRef: "refs/heads/feature/does-not-exist",
      },
      updateExisting: {
        mode: "existing_only" as const,
        predecessorRunId: "run-pred-1",
        expectedPriorHead: commitA,
        baseRef: "refs/heads/main",
        baseCommit: git(repository, "rev-parse", "refs/heads/main"),
      },
    },
  };
  expect((await addressedRequest(host, `/v1/workspaces/${ws1.handle}/publication`, missingRefReq)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(host, missingRefReq.command.id)).toMatchObject({
    phase: "rejected",
    refusal: { details: { reason: "target_ref_changed" } },
  });
  expect(() => git(repository, "rev-parse", "refs/heads/feature/does-not-exist")).toThrow();

  // 3. Closed PR is refused pre-effect (remote ref untouched).
  const prep2 = await prepareAndRead(host, {
    mode: "ownWorktree",
    repositoryId: "fixture",
    commit: commitC,
    inputDigest: "b".repeat(64),
  });
  if (prep2.phase !== "completed") throw new Error("XRB-04 prep2 failed");
  const ws2 = prep2.result.workspace;
  const checkout2 = host.hostState.getWorkspace(ws2.handle)!;
  await writeFile(join(checkout2.realPath, "cart.txt"), "v3 closed pr\n");
  git(checkout2.realPath, "commit", "-am", "cart v3");
  const commitE = git(checkout2.realPath, "rev-parse", "HEAD");

  await writeFile(prModeFile, "closed");
  await writeFile(prViewCountFile, "0");
  const closedPrReq = {
    workspaceProtocol: 1 as const,
    command: { kind: "workspace.publish" as const, id: randomUUID(), issuedAt: new Date().toISOString() },
    owner: {
      kind: "workspaceOperation" as const,
      hostKey: host.hostState.hostKey,
      workspaceHandle: ws2.handle,
      workspaceGeneration: ws2.generation,
      claimId: randomUUID(),
      fence: 1,
    },
    payload: {
      generation: ws2.generation,
      publication: "push" as const,
      expected: {
        head: commitE,
        remoteId: "fixture",
        targetRef: "refs/heads/feature/cart",
        priorTarget: commitC,
      },
      updateExisting: {
        mode: "existing_only" as const,
        predecessorRunId: "run-pred-2",
        expectedPriorHead: commitC,
        baseRef: "refs/heads/main",
        baseCommit: git(repository, "rev-parse", "refs/heads/main"),
        pullRequest: {
          number: 7,
          url: localPullRequestUrl,
          baseRef: "refs/heads/main",
        },
      },
    },
  };
  expect((await addressedRequest(host, `/v1/workspaces/${ws2.handle}/publication`, closedPrReq)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(host, closedPrReq.command.id)).toMatchObject({
    phase: "rejected",
    refusal: { details: { reason: "publication_refused" } },
  });
  expect(git(repository, "rev-parse", "refs/heads/feature/cart")).toBe(commitC);

  // 4. Non-fast-forward / ancestry-rewriting candidate is refused pre-effect.
  const prepDivergent = await prepareAndRead(host, {
    mode: "ownWorktree",
    repositoryId: "fixture",
    commit: base,
    inputDigest: "c".repeat(64),
  });
  if (prepDivergent.phase !== "completed") throw new Error("XRB-04 prepDivergent failed");
  const wsDiv = prepDivergent.result.workspace;
  const checkoutDiv = host.hostState.getWorkspace(wsDiv.handle)!;
  await writeFile(join(checkoutDiv.realPath, "unrelated.txt"), "divergent\n");
  git(checkoutDiv.realPath, "add", "--", "unrelated.txt");
  git(checkoutDiv.realPath, "commit", "-m", "divergent non-ff");
  const commitDiv = git(checkoutDiv.realPath, "rev-parse", "HEAD");
  const nonFfReq = {
    workspaceProtocol: 1 as const,
    command: { kind: "workspace.publish" as const, id: randomUUID(), issuedAt: new Date().toISOString() },
    owner: {
      kind: "workspaceOperation" as const,
      hostKey: host.hostState.hostKey,
      workspaceHandle: wsDiv.handle,
      workspaceGeneration: wsDiv.generation,
      claimId: randomUUID(),
      fence: 1,
    },
    payload: {
      generation: wsDiv.generation,
      publication: "push" as const,
      expected: {
        head: commitDiv,
        remoteId: "fixture",
        targetRef: "refs/heads/feature/cart",
        priorTarget: commitC,
      },
      updateExisting: {
        mode: "existing_only" as const,
        predecessorRunId: "run-pred-2",
        expectedPriorHead: commitC,
        baseRef: "refs/heads/main",
        baseCommit: git(repository, "rev-parse", "refs/heads/main"),
      },
    },
  };
  expect((await addressedRequest(host, `/v1/workspaces/${wsDiv.handle}/publication`, nonFfReq)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(host, nonFfReq.command.id)).toMatchObject({
    phase: "rejected",
    refusal: { details: { reason: "target_ref_changed" } },
  });
  expect(git(repository, "rev-parse", "refs/heads/feature/cart")).toBe(commitC);

  // 5. Post-push PR verification failure retains observed push on remote while
  // keeping the command receipt unconfirmed (phase="accepted", withholding PR
  // and completion claims); once the PR provider recovers, replaying the exact
  // same command.id confirms the original PR without opening a duplicate.
  await writeFile(prModeFile, "fail-second");
  await writeFile(prViewCountFile, "0");
  const postPrFailReq = {
    ...closedPrReq,
    command: { ...closedPrReq.command, id: randomUUID() },
    owner: { ...closedPrReq.owner, claimId: randomUUID(), fence: 2 },
  };
  expect((await addressedRequest(host, `/v1/workspaces/${ws2.handle}/publication`, postPrFailReq)).status).toBe(202);
  // Wait for remote push to land AND the failing second pr view call to finish.
  await vi.waitFor(async () => {
    expect(git(repository, "rev-parse", "refs/heads/feature/cart")).toBe(commitE);
    expect(Number((await readFile(prViewCountFile, "utf8")).trim())).toBeGreaterThanOrEqual(2);
  }, { timeout: 10_000 });
  // Receipt stays unconfirmed ("accepted") — PR & completion claims withheld!
  const unconfirmedRes = await addressedRequest(host, `/v1/commands/${postPrFailReq.command.id}`);
  expect(await unconfirmedRes.json()).toMatchObject({ phase: "accepted" });
  expect(host.hostState.getWorkspaceExecutionState(ws2.handle)?.operationClaimId).toBe(postPrFailReq.command.id);
  await expect(stat(providerRecord)).rejects.toThrow();

  // Provider recovers -> replaying same command.id reconciles cleanly and confirms PR #7.
  await writeFile(prModeFile, "dynamic");
  expect((await addressedRequest(host, `/v1/workspaces/${ws2.handle}/publication`, postPrFailReq)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(host, postPrFailReq.command.id)).toMatchObject({
    phase: "completed",
    result: {
      publication: "push",
      git: { head: commitE, priorTarget: commitC, observedTarget: commitE, generation: ws2.generation },
      pullRequest: { url: localPullRequestUrl, number: 7, reused: true },
    },
  });
  await expect(stat(providerRecord)).rejects.toThrow();

  // 6. Cross-repository fork PR and wrong head-branch PR are strictly refused
  // pre-effect (leaving remote branch untouched), and temporary prior-head fetch
  // refs are cleaned up after updateExisting runs.
  const prep3 = await prepareAndRead(host, {
    mode: "ownWorktree",
    repositoryId: "fixture",
    commit: commitE,
    inputDigest: "d".repeat(64),
  });
  if (prep3.phase !== "completed") throw new Error("XRB-04 prep3 failed");
  const ws3 = prep3.result.workspace;
  const checkout3 = host.hostState.getWorkspace(ws3.handle)!;
  await writeFile(join(checkout3.realPath, "cart.txt"), "v4 fork/head guard\n");
  git(checkout3.realPath, "commit", "-am", "cart v4");
  const commitF = git(checkout3.realPath, "rev-parse", "HEAD");

  for (const [idx, mode] of (["fork", "wrong-head"] as const).entries()) {
    await writeFile(prModeFile, mode);
    const badPrReq = {
      ...updateReq1,
      command: { ...updateReq1.command, id: randomUUID() },
      owner: {
        ...updateReq1.owner,
        workspaceHandle: ws3.handle,
        workspaceGeneration: ws3.generation,
        claimId: randomUUID(),
        fence: idx + 1,
      },
      payload: {
        ...updateReq1.payload,
        generation: ws3.generation,
        expected: {
          ...updateReq1.payload.expected,
          head: commitF,
          priorTarget: commitE,
        },
        updateExisting: {
          ...updateReq1.payload.updateExisting,
          expectedPriorHead: commitE,
        },
      },
    };
    expect((await addressedRequest(host, `/v1/workspaces/${ws3.handle}/publication`, badPrReq)).status).toBe(202);
    expect(await waitForWorkspaceReceipt(host, badPrReq.command.id)).toMatchObject({
      phase: "rejected",
      refusal: { details: { reason: "publication_refused" } },
    });
    expect(git(repository, "rev-parse", "refs/heads/feature/cart")).toBe(commitE);
    // Verify no leftover `${candidateRef}-prior` temporary ref remains.
    const priorRef = `refs/maister/retained-publish/${ws3.handle}/${ws3.generation}/${badPrReq.command.id}-prior`;
    expect(() => git(checkout3.realPath, "rev-parse", "--verify", priorRef)).toThrow();
  }
}, 30_000);

it("releases a fresh publication when a competitor creates its exact ref after preflight", async () => {
  const root = await createRuntimeRoot("stage-c-fresh-publication-");
  const remote = join(root, "approved.git");
  const seed = join(root, "seed");

  git(root, "init", "--bare", "-b", "main", remote);
  git(root, "init", "-b", "main", seed);
  git(seed, "commit", "--allow-empty", "-m", "base");
  git(seed, "push", "--", remote, "HEAD:refs/heads/main");
  const base = git(seed, "rev-parse", "HEAD");

  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: remote }));
  const host = await bootTestHost({ runtimeRoot: root });
  const prepared = await prepareAndRead(host, {
    mode: "ownWorktree", repositoryId: "fixture", commit: base, inputDigest: "1".repeat(64),
  });
  if (prepared.phase !== "completed") throw new Error("Missing publication checkout");
  const { handle, generation } = prepared.result.workspace;
  const checkout = host.hostState.getWorkspace(handle)!.realPath;

  git(checkout, "commit", "--allow-empty", "-m", "correction");
  const head = git(checkout, "rev-parse", "HEAD");
  const publication = (targetRef: string, fence: number) => ({
    workspaceProtocol: 1,
    command: { kind: "workspace.publish", id: randomUUID(), issuedAt: new Date().toISOString() },
    owner: {
      kind: "workspaceOperation", hostKey: host.hostState.hostKey, workspaceHandle: handle,
      workspaceGeneration: generation, claimId: randomUUID(), fence,
    },
    payload: {
      generation, publication: "push", expected: { head, remoteId: "fixture", targetRef, priorTarget: null },
    },
  });
  const route = `/v1/workspaces/${handle}/publication`;
  const claim = host.hostState.claimWorkspaceGitOperation.bind(host.hostState);

  for (const [index, competitor] of [head, base].entries()) {
    const targetRef = `refs/heads/race-${index}`;
    const request = publication(targetRef, index + 1);
    const race = vi.spyOn(host.hostState, "claimWorkspaceGitOperation")
      .mockImplementationOnce((input) => {
        const claimed = claim(input);
        git(checkout, "push", "--", remote, `${competitor}:${targetRef}`);
        return claimed;
      });

    try {
      expect((await addressedRequest(host, route, request)).status).toBe(202);
      expect(await waitForWorkspaceReceipt(host, request.command.id)).toMatchObject({
        phase: "rejected", refusal: { details: { reason: "publication_refused" } },
      });
      expect(race).toHaveBeenCalledOnce();
      expect(git(remote, "rev-parse", targetRef)).toBe(competitor);
      expect(host.hostState.getWorkspaceExecutionState(handle)?.operationClaimId).toBeNull();
    } finally {
      race.mockRestore();
    }
  }

  const fresh = publication("refs/heads/fresh", 3);
  vi.spyOn(host.hostState, "putReceiptWithRuntimeEvent").mockImplementationOnce(() => {
    throw new Error("Interrupted after branch creation");
  });
  expect((await addressedRequest(host, route, fresh)).status).toBe(202);
  await vi.waitFor(() => {
    expect(git(remote, "rev-parse", "refs/heads/fresh")).toBe(head);
  }, { timeout: 5_000 });
  await host.stop();
  const restarted = await bootTestHost({ runtimeRoot: root });
  expect((await addressedRequest(restarted, route, fresh)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(restarted, fresh.command.id)).toMatchObject({
    phase: "completed", result: { git: { observedTarget: head, priorTarget: null } },
  });
}, 30_000);

it("IT-EDGE-XRB-02: reconciles lost push response strictly against pinned command claim and preserves competing remote advances without rewrite", async () => {
  const root = await createRuntimeRoot("stage-c-edge-xrb02-");
  const repository = join(root, "upstream.git");
  const seed = join(root, "seed");

  git(root, "init", "--bare", "-b", "main", repository);
  git(root, "init", "-b", "main", seed);
  await writeFile(join(seed, "file.txt"), "base\n");
  git(seed, "add", "--", "file.txt");
  git(seed, "commit", "-m", "base");
  git(seed, "push", "--", repository, "HEAD:refs/heads/main");

  git(seed, "checkout", "-b", "feature/edge");
  await writeFile(join(seed, "file.txt"), "pred A\n");
  git(seed, "commit", "-am", "pred A");
  git(seed, "push", "--", repository, "HEAD:refs/heads/feature/edge");
  const commitA = git(seed, "rev-parse", "HEAD");

  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: repository }));
  const host = await bootTestHost({ runtimeRoot: root });

  // 1. Lost push response on pinned command.id: push lands commitC, receipt save
  // throws, restart supervisor, replay EXACT same command.id -> reconciled!
  const prep1 = await prepareAndRead(host, {
    mode: "ownWorktree",
    repositoryId: "fixture",
    commit: commitA,
    inputDigest: "1".repeat(64),
  });
  if (prep1.phase !== "completed") throw new Error("EDGE-XRB-02 prep1 failed");
  const ws1 = prep1.result.workspace;
  const checkout1 = host.hostState.getWorkspace(ws1.handle)!;
  await writeFile(join(checkout1.realPath, "file.txt"), "succ C\n");
  git(checkout1.realPath, "commit", "-am", "succ C");
  const commitC = git(checkout1.realPath, "rev-parse", "HEAD");

  const lostReplyReq = {
    workspaceProtocol: 1 as const,
    command: { kind: "workspace.publish" as const, id: randomUUID(), issuedAt: new Date().toISOString() },
    owner: {
      kind: "workspaceOperation" as const,
      hostKey: host.hostState.hostKey,
      workspaceHandle: ws1.handle,
      workspaceGeneration: ws1.generation,
      claimId: randomUUID(),
      fence: 1,
    },
    payload: {
      generation: ws1.generation,
      publication: "push" as const,
      expected: {
        head: commitC,
        remoteId: "fixture",
        targetRef: "refs/heads/feature/edge",
        priorTarget: commitA,
      },
      updateExisting: {
        mode: "existing_only" as const,
        predecessorRunId: "run-pred-edge-1",
        expectedPriorHead: commitA,
        baseRef: "refs/heads/main",
        baseCommit: git(repository, "rev-parse", "refs/heads/main"),
      },
    },
  };

  vi.spyOn(host.hostState, "putReceiptWithRuntimeEvent").mockImplementationOnce(() => {
    throw new Error("simulated crash after remote push landed");
  });
  expect((await addressedRequest(host, `/v1/workspaces/${ws1.handle}/publication`, lostReplyReq)).status).toBe(202);
  await vi.waitFor(() => {
    expect(git(repository, "rev-parse", "refs/heads/feature/edge")).toBe(commitC);
  }, { timeout: 10_000 });
  await host.stop();

  const restarted = await bootTestHost({ runtimeRoot: root });
  expect((await addressedRequest(restarted, `/v1/workspaces/${ws1.handle}/publication`, lostReplyReq)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(restarted, lostReplyReq.command.id)).toMatchObject({
    phase: "completed",
    result: {
      publication: "push",
      git: { head: commitC, priorTarget: commitA, observedTarget: commitC, generation: ws1.generation },
    },
  });

  // 2. Unowned command cannot blindly attribute a matching remote head!
  // Another fresh command claiming expectedPriorHead=commitA & head=commitC
  // does NOT own the claim and MUST be rejected with target_ref_changed.
  const unownedReq = {
    ...lostReplyReq,
    command: { ...lostReplyReq.command, id: randomUUID() },
    owner: { ...lostReplyReq.owner, claimId: randomUUID(), fence: 2 },
  };
  expect((await addressedRequest(restarted, `/v1/workspaces/${ws1.handle}/publication`, unownedReq)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(restarted, unownedReq.command.id)).toMatchObject({
    phase: "rejected",
    refusal: { details: { reason: "target_ref_changed" } },
  });

  // 3. Competing third-party remote advance after claim (and during lost reply)
  // MUST NOT rewrite remote history and retains indeterminate command evidence.
  const prep2 = await prepareAndRead(restarted, {
    mode: "ownWorktree",
    repositoryId: "fixture",
    commit: commitC,
    inputDigest: "2".repeat(64),
  });
  if (prep2.phase !== "completed") throw new Error("EDGE-XRB-02 prep2 failed");
  const ws2 = prep2.result.workspace;
  const checkout2 = restarted.hostState.getWorkspace(ws2.handle)!;
  await writeFile(join(checkout2.realPath, "file.txt"), "succ E\n");
  git(checkout2.realPath, "commit", "-am", "succ E");
  const commitE = git(checkout2.realPath, "rev-parse", "HEAD");

  // Push lands commitE, receipt write fails (lost reply)...
  const competingReq = {
    workspaceProtocol: 1 as const,
    command: { kind: "workspace.publish" as const, id: randomUUID(), issuedAt: new Date().toISOString() },
    owner: {
      kind: "workspaceOperation" as const,
      hostKey: restarted.hostState.hostKey,
      workspaceHandle: ws2.handle,
      workspaceGeneration: ws2.generation,
      claimId: randomUUID(),
      fence: 1,
    },
    payload: {
      generation: ws2.generation,
      publication: "push" as const,
      expected: {
        head: commitE,
        remoteId: "fixture",
        targetRef: "refs/heads/feature/edge",
        priorTarget: commitC,
      },
      updateExisting: {
        mode: "existing_only" as const,
        predecessorRunId: "run-pred-edge-2",
        expectedPriorHead: commitC,
        baseRef: "refs/heads/main",
        baseCommit: git(repository, "rev-parse", "refs/heads/main"),
      },
    },
  };
  vi.spyOn(restarted.hostState, "putReceiptWithRuntimeEvent").mockImplementationOnce(() => {
    throw new Error("simulated crash before receipt commit");
  });
  expect((await addressedRequest(restarted, `/v1/workspaces/${ws2.handle}/publication`, competingReq)).status).toBe(202);
  await vi.waitFor(() => {
    expect(git(repository, "rev-parse", "refs/heads/feature/edge")).toBe(commitE);
  }, { timeout: 10_000 });
  await restarted.stop();

  // ...meanwhile a third party pushes commitD on top of feature/edge!
  git(seed, "fetch", repository, "refs/heads/feature/edge");
  git(seed, "reset", "--hard", "FETCH_HEAD");
  await writeFile(join(seed, "third-party.txt"), "competing remote advance D\n");
  git(seed, "add", "--", "third-party.txt");
  git(seed, "commit", "-m", "competing remote advance D");
  git(seed, "push", "--", repository, "HEAD:refs/heads/feature/edge");
  const commitD = git(seed, "rev-parse", "HEAD");
  expect(commitD).not.toBe(commitE);

  // Replay original command.id after restart: MUST NOT rewrite commitD and
  // retains unconfirmed command evidence (phase="accepted", never completed)!
  const logger = silentLogger.child({});
  const conflict = vi.spyOn(logger, "error");
  const restarted2 = await bootTestHost({ runtimeRoot: root, logger });
  expect((await addressedRequest(restarted2, `/v1/workspaces/${ws2.handle}/publication`, competingReq)).status).toBe(202);
  await vi.waitFor(() => {
    expect(conflict).toHaveBeenCalledWith(
      expect.objectContaining({ commandId: competingReq.command.id, observedTarget: commitD }),
      expect.any(String),
    );
  }, { timeout: 10_000 });
  const afterCompeting = await addressedRequest(restarted2, `/v1/commands/${competingReq.command.id}`);
  expect(await afterCompeting.json()).toMatchObject({
    phase: "accepted",
  });
  expect(restarted2.hostState.getWorkspaceExecutionState(ws2.handle)?.operationClaimId).toBe(competingReq.command.id);
  // Competing remote advance commitD is 100% preserved!
  expect(git(repository, "rev-parse", "refs/heads/feature/edge")).toBe(commitD);
}, 30_000);

it.each(["retargeted", "advanced"])("F04: interrupted publication refuses a closed PR or integration base drift (%s) before pushing", async (change) => {
  const root = await createRuntimeRoot("stage-c-f04-replay-pr-");
  const repository = join(root, "upstream.git");
  const seed = join(root, "seed");
  const prModeFile = join(root, "pr-mode.txt");
  const hookBlockFile = join(root, "block-push.txt");

  git(root, "init", "--bare", "-b", "main", repository);
  git(root, "init", "-b", "main", seed);
  await writeFile(join(seed, "app.txt"), "base\n");
  git(seed, "add", "--", "app.txt");
  git(seed, "commit", "-m", "base");
  git(seed, "push", "--", repository, "HEAD:refs/heads/main");

  git(seed, "checkout", "-b", "feature/replay-pr");
  await writeFile(join(seed, "cart.txt"), "v1\n");
  git(seed, "add", "--", "cart.txt");
  git(seed, "commit", "-m", "pred v1");
  git(seed, "push", "--", repository, "HEAD:refs/heads/feature/replay-pr");
  const commitA = git(seed, "rev-parse", "HEAD");

  const shQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  // Simulate a transport interruption, distinct from a definitive rejection by
  // the remote's pre-receive hook. Keep readback available over the same SSH fixture.
  const { source, path } = await installLocalPullRequestProvider(root, repository);
  const ssh = join(root, "bin", "ssh");
  await rename(ssh, ssh + "-live");
  await writeFile(hookBlockFile, "block");
  await writeFile(
    ssh,
    `#!/bin/sh
for last do :; done
if test "$last" = "git-receive-pack '/stage-c-fixture/repo.git'" && test "$(cat ${shQuote(hookBlockFile)})" = "block"; then
  exit 255
fi
exec ${shQuote(ssh + "-live")} "$@"
`,
    { mode: 0o755 },
  );

  await writeFile(prModeFile, "open");
  await writeFile(
    join(root, "bin", "gh"),
    `#!/bin/sh
case "$1 $2" in
  '--version ') printf 'gh fixture\\n' ;;
  'auth token') printf 'fixture-only\\n' ;;
  'pr view')
    mode=$(cat ${shQuote(prModeFile)})
    head_sha=$(git -C ${shQuote(repository)} rev-parse refs/heads/feature/replay-pr)
    if test "$mode" = "closed"; then
      printf '{"url":"${localPullRequestUrl}","number":7,"state":"CLOSED","baseRefName":"main","headRefName":"feature/replay-pr","isCrossRepository":false,"headRefOid":"%s","mergeable":"UNKNOWN","mergedAt":null,"mergeCommit":null}\\n' "$head_sha"
      exit 0
    fi
    if test "$mode" = "retargeted"; then
      printf '{"url":"${localPullRequestUrl}","number":7,"state":"OPEN","baseRefName":"release","headRefName":"feature/replay-pr","isCrossRepository":false,"headRefOid":"%s","mergeable":"MERGEABLE","mergedAt":null,"mergeCommit":null}\\n' "$head_sha"
      exit 0
    fi
    printf '{"url":"${localPullRequestUrl}","number":7,"state":"OPEN","baseRefName":"main","headRefName":"feature/replay-pr","isCrossRepository":false,"headRefOid":"%s","mergeable":"MERGEABLE","mergedAt":null,"mergeCommit":null}\\n' "$head_sha"
    ;;
  *) exit 88 ;;
esac
`,
    { mode: 0o755 },
  );

  vi.stubEnv("PATH", path);
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ fixture: source }));
  const logger = silentLogger.child({});
  const interrupted = vi.spyOn(logger, "error");
  const host = await bootTestHost({ runtimeRoot: root, logger });
  const waitForInterruptedPush = async (commandId: string, expectedNewHead: string) => {
    await vi.waitFor(() => {
      expect(interrupted).toHaveBeenCalledWith(
        expect.objectContaining({ commandId, observedTarget: commitA, expectedNewHead }),
        expect.any(String),
      );
    }, { timeout: 10_000 });
  };

  // Case 1: PR closes between failed initial push attempt and replay.
  const prep1 = await prepareAndRead(host, {
    mode: "ownWorktree",
    repositoryId: "fixture",
    commit: commitA,
    inputDigest: "1".repeat(64),
  });
  if (prep1.phase !== "completed") throw new Error("F04 prep1 failed");
  const ws1 = prep1.result.workspace;
  const checkout1 = host.hostState.getWorkspace(ws1.handle)!;
  await writeFile(join(checkout1.realPath, "cart.txt"), "v2 replay closed\n");
  git(checkout1.realPath, "commit", "-am", "v2 replay closed");
  const commitC1 = git(checkout1.realPath, "rev-parse", "HEAD");

  const req1 = {
    workspaceProtocol: 1 as const,
    command: { kind: "workspace.publish" as const, id: randomUUID(), issuedAt: new Date().toISOString() },
    owner: {
      kind: "workspaceOperation" as const,
      hostKey: host.hostState.hostKey,
      workspaceHandle: ws1.handle,
      workspaceGeneration: ws1.generation,
      claimId: randomUUID(),
      fence: 1,
    },
    payload: {
      generation: ws1.generation,
      publication: "push" as const,
      expected: {
        head: commitC1,
        remoteId: "fixture",
        targetRef: "refs/heads/feature/replay-pr",
        priorTarget: commitA,
      },
      updateExisting: {
        mode: "existing_only" as const,
        predecessorRunId: "run-pred-f04-1",
        expectedPriorHead: commitA,
        baseRef: "refs/heads/main",
        baseCommit: git(repository, "rev-parse", "refs/heads/main"),
        pullRequest: {
          number: 7,
          url: localPullRequestUrl,
          baseRef: "refs/heads/main",
        },
      },
    },
  };

  expect((await addressedRequest(host, `/v1/workspaces/${ws1.handle}/publication`, req1)).status).toBe(202);
  await vi.waitFor(() => {
    expect(host.hostState.getWorkspaceExecutionState(ws1.handle)?.operationClaimId).toBe(req1.command.id);
  }, { timeout: 10_000 });
  await waitForInterruptedPush(req1.command.id, commitC1);
  expect(host.hostState.getReceipt(req1.command.id)?.phase).toBe("accepted");
  expect(git(repository, "rev-parse", "refs/heads/feature/replay-pr")).toBe(commitA);
  await host.stop();

  // Unblock push, close PR #7, restart supervisor, and replay exact command.id.
  await writeFile(hookBlockFile, "allow");
  await writeFile(prModeFile, "closed");
  const restarted1 = await bootTestHost({ runtimeRoot: root, logger });
  expect((await addressedRequest(restarted1, `/v1/workspaces/${ws1.handle}/publication`, req1)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(restarted1, req1.command.id)).toMatchObject({
    phase: "rejected",
    refusal: { details: { reason: "publication_refused" } },
  });
  expect(git(repository, "rev-parse", "refs/heads/feature/replay-pr")).toBe(commitA);

  // Case 2: the PR changes base, or its original base advances on the same branch.
  await writeFile(hookBlockFile, "block");
  await writeFile(prModeFile, "open");
  const prep2 = await prepareAndRead(restarted1, {
    mode: "ownWorktree",
    repositoryId: "fixture",
    commit: commitA,
    inputDigest: "2".repeat(64),
  });
  if (prep2.phase !== "completed") throw new Error("F04 prep2 failed");
  const ws2 = prep2.result.workspace;
  const checkout2 = restarted1.hostState.getWorkspace(ws2.handle)!;
  await writeFile(join(checkout2.realPath, "cart.txt"), "v2 replay retargeted\n");
  git(checkout2.realPath, "commit", "-am", "v2 replay retargeted");
  const commitC2 = git(checkout2.realPath, "rev-parse", "HEAD");

  const req2 = {
    workspaceProtocol: 1 as const,
    command: { kind: "workspace.publish" as const, id: randomUUID(), issuedAt: new Date().toISOString() },
    owner: {
      kind: "workspaceOperation" as const,
      hostKey: restarted1.hostState.hostKey,
      workspaceHandle: ws2.handle,
      workspaceGeneration: ws2.generation,
      claimId: randomUUID(),
      fence: 1,
    },
    payload: {
      generation: ws2.generation,
      publication: "push" as const,
      expected: {
        head: commitC2,
        remoteId: "fixture",
        targetRef: "refs/heads/feature/replay-pr",
        priorTarget: commitA,
      },
      updateExisting: {
        mode: "existing_only" as const,
        predecessorRunId: "run-pred-f04-2",
        expectedPriorHead: commitA,
        baseRef: "refs/heads/main",
        baseCommit: git(repository, "rev-parse", "refs/heads/main"),
        pullRequest: {
          number: 7,
          url: localPullRequestUrl,
          baseRef: "refs/heads/main",
        },
      },
    },
  };

  expect((await addressedRequest(restarted1, `/v1/workspaces/${ws2.handle}/publication`, req2)).status).toBe(202);
  await vi.waitFor(() => {
    expect(restarted1.hostState.getWorkspaceExecutionState(ws2.handle)?.operationClaimId).toBe(req2.command.id);
  }, { timeout: 10_000 });
  await waitForInterruptedPush(req2.command.id, commitC2);
  expect(restarted1.hostState.getReceipt(req2.command.id)?.phase).toBe("accepted");
  expect(git(repository, "rev-parse", "refs/heads/feature/replay-pr")).toBe(commitA);
  await restarted1.stop();

  await writeFile(hookBlockFile, "allow");
  if (change === "retargeted") {
    await writeFile(prModeFile, "retargeted");
  } else {
    git(seed, "checkout", "main");
    git(seed, "commit", "--allow-empty", "-m", "main advanced after interruption");
    git(seed, "push", "--", repository, "HEAD:refs/heads/main");
  }
  const restarted2 = await bootTestHost({ runtimeRoot: root });
  expect((await addressedRequest(restarted2, `/v1/workspaces/${ws2.handle}/publication`, req2)).status).toBe(202);
  expect(await waitForWorkspaceReceipt(restarted2, req2.command.id)).toMatchObject({
    phase: "rejected",
    refusal: { details: { reason: "publication_refused" } },
  });
  expect(git(repository, "rev-parse", "refs/heads/feature/replay-pr")).toBe(commitA);
}, 30_000);
