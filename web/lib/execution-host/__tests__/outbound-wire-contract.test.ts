import { randomUUID } from "node:crypto";

import Ajv from "ajv";
import addFormats from "ajv-formats";
import { expect, test } from "vitest";

import schema from "../../../../runtime/execution-host-channel.schema.json";
import {
  executionHostControlTimeoutMs,
  executionHostWssOperations,
  effectiveExecutionHostOperations,
  ledgerCommandId,
  HTTPS_POLL_LEDGER_CAPABILITY,
  permitsExecutionHostControl,
  readWssCommand,
  readWssReply,
  readLedgerFault,
} from "../../../../runtime/execution-host-control";
import { readObjectTransferOffer } from "../../../../runtime/execution-host-object-transfer";
import { WORKSPACE_GIT_RECOVERY } from "../../../../runtime/execution-host-profile";

import { WorkspaceWorkloadPayloadSchema } from "@/lib/execution-host/workspace-prepare-schema";

test("EDGE-HCH-05 codec and published schema agree on commands, replies and separate transfer offers", () => {
  const ajv = addFormats(new Ajv({ strict: false }));
  const compile = (name: string) => ajv.compile({
    $ref: `#/components/schemas/${name}`,
    components: { schemas: schema },
  });
  const toHost = compile("ToHostFrame");
  const toWeb = compile("ToWebFrame");
  const id = "bba6706f-1d31-42d6-b52e-8a6d211a440c";
  const when = "2026-12-04T12:00:00.000Z";
  const sha256 = "d".repeat(64);
  const context = { sessionId: id, generation: "2", correlationId: id };
  const commands = [
    ["acknowledgeRuntimeEvents", [{ streamId: id, throughSequence: "4" }]],
    ["openRuntimeObjectContent", [id, { start: 0, end: 15 }]],
    ["uploadRuntimeObject", [{
      command: { kind: "runtime_object.upload", id, issuedAt: when },
      fence: { hostKey: "owner-host", assignmentId: id, assignmentEpoch: 1, runId: id },
      payload: { objectId: id, generation: 1, sizeBytes: 16, sha256 },
    }]],
  ] as const;

  for (const [operation, args] of commands) {
    const command = readWssCommand({ ...context, kind: "command", payload: { operation, arguments: args } });
    expect(toHost(command), `${operation}: ${ajv.errorsText(toHost.errors)}`).toBe(true);
    expect(toWeb(command)).toBe(false);
    const reply = readWssReply({
      ...context,
      kind: "reply",
      payload: { operation, result: { status: 200, body: null } },
    });
    expect(toWeb(reply), `${operation}: ${ajv.errorsText(toWeb.errors)}`).toBe(true);
    expect(toHost(reply)).toBe(false);
  }

  const offer = readObjectTransferOffer({
    ...context,
    kind: "transfer",
    payload: { transferId: id, operation: "uploadRuntimeObject", direction: "toHost", length: 16, offset: "0", sha256, expiresAt: when },
  });
  expect(toHost(offer), ajv.errorsText(toHost.errors)).toBe(true);
  expect(toWeb(offer)).toBe(false);
  const wrongDirection = { ...offer, payload: { ...offer.payload, direction: "toWeb" } };
  expect(toHost(wrongDirection)).toBe(false);
  expect(() => readObjectTransferOffer(wrongDirection)).toThrow();
  const standalone = { ...context, kind: "eventAck", payload: commands[0][1][0] };
  expect(toHost(standalone)).toBe(false);
  expect(() => readWssCommand(standalone)).toThrow();

  const probe = (args: unknown[]) => readWssCommand({
    ...context,
    kind: "command",
    payload: { operation: "probeProjectFacade", arguments: args },
  }).payload;
  const narrow = ["probeProjectFacade"];
  const proof = { challenge: id, revision: "1", digest: sha256 };
  const proved = probe(["project", proof]);
  expect(permitsExecutionHostControl(narrow, probe(["project"]))).toBe(true);
  expect(permitsExecutionHostControl(narrow, proved)).toBe(false);
  expect(permitsExecutionHostControl([...narrow, "project.facade.https-proof.v1"], proved)).toBe(true);
  expect(() => probe(["project", { ...proof, variant: "workspace.git.v1" }])).toThrow();

  const prepare = {
    command: { kind: "mcp.prepare", id, issuedAt: when },
    fence: {
      hostKey: "owner-host",
      assignmentId: id,
      assignmentEpoch: 1,
      runId: id,
    },
    payload: {
      refId: "approved",
      registryName: "fixture/catalog",
      packageName: "fixture",
      version: "1.0.0",
      runtime: "node",
      executable: "server",
      artifactDigest: sha256,
      integrity: "sha512-" + "A".repeat(86) + "==",
    },
  };
  for (const [operation, kind, token, payload] of [
    [
      "workspacePublication",
      "workspace.publication",
      "workspace.publication.v1",
      {
        action: "open_pr",
        remote: "origin",
        headRef: "refs/heads/flow",
        expectedHead: sha256,
        repoIdentity: "github.com/approved/project",
        baseRef: "refs/heads/main",
        title: "Review",
        body: "",
        draft: true,
      },
    ],
    [
      "observeWaitWorkspaceHead",
      "workspace.observe_head",
      "workspace.wait-head.v1",
      {
        waitId: sha256,
        workspaceGeneration: 1,
        register: true,
      },
    ],
  ] as const) {
    const frame = (body: unknown) =>
      readWssCommand({
        ...context,
        kind: "command",
        payload: {
          operation,
          arguments: [
            "ws_" + "a".repeat(32),
            {
              command: { ...prepare.command, kind },
              fence: prepare.fence,
              payload: body,
            },
          ],
        },
      });
    const valid = frame(payload);
    expect(toHost(valid)).toBe(true);
    expect(ledgerCommandId(valid.payload)).toBe(id);
    for (const mode of ["wss", "httpsPoll"] as const) {
      const base = [operation, HTTPS_POLL_LEDGER_CAPABILITY];
      expect(
        permitsExecutionHostControl(
          effectiveExecutionHostOperations(mode, base),
          valid.payload,
        ),
      ).toBe(false);
      expect(
        permitsExecutionHostControl(
          effectiveExecutionHostOperations(mode, [...base, token]),
          valid.payload,
        ),
      ).toBe(true);
    }
    expect(
      effectiveExecutionHostOperations("httpsPoll", [operation, token]),
    ).not.toContain(operation);
    expect(() => frame({ ...payload, credential: "private" })).toThrow();
    if (operation === "workspacePublication") {
      expect(() => frame({ ...payload, remote: "other" })).toThrow();
    } else {
      expect(() => frame({ ...payload, workspaceGeneration: 0 })).toThrow();
      expect(() => frame({ ...payload, register: false })).toThrow();
    }
  }

  const frameForPreparation = (...args: unknown[]) =>
    readWssCommand({
      ...context,
      kind: "command",
      payload: { operation: "prepareMcp", arguments: args },
    });
  const prepared = frameForPreparation(prepare);
  expect(toHost(prepared)).toBe(true);
  expect(ledgerCommandId(prepared.payload)).toBe(id);
  for (const mode of ["wss", "httpsPoll"] as const) {
    const base = ["prepareMcp", HTTPS_POLL_LEDGER_CAPABILITY];
    expect(
      permitsExecutionHostControl(
        effectiveExecutionHostOperations(mode, base),
        prepared.payload,
      ),
    ).toBe(false);
    expect(
      permitsExecutionHostControl(
        effectiveExecutionHostOperations(mode, [...base, "mcp.prepare.v1"]),
        prepared.payload,
      ),
    ).toBe(true);
  }
  expect(
    effectiveExecutionHostOperations("httpsPoll", [
      "prepareMcp",
      "mcp.prepare.v1",
    ]),
  ).not.toContain("prepareMcp");
  expect(() => frameForPreparation("session", prepare)).toThrow();
  expect(() =>
    frameForPreparation({
      ...prepare,
      payload: { ...prepare.payload, version: "latest" },
    }),
  ).toThrow();
  expect(() =>
    frameForPreparation({
      ...prepare,
      payload: { ...prepare.payload, env: { TOKEN: "secret" } },
    }),
  ).toThrow();
  const operations = [...executionHostWssOperations].sort();
  expect([...schema.HostCommand.properties.payload.properties.operation.enum].sort()).toEqual(operations);
  expect([...schema.HostReply.properties.payload.properties.operation.enum].sort()).toEqual(operations);
});

test("IT-RPW-04 IT-EDGE-RPW-03 negotiates separate named runner reads without a mutation identity", () => {
  const scope = {
    hostId: randomUUID(),
    storeId: randomUUID(),
    projectId: randomUUID(),
    grantRevision: "1",
    sourceRevision: "1",
    runnerId: randomUUID(),
    runnerRevision: "c".repeat(64),
    approvedProfile: "d".repeat(64),
  };
  const frame = (operation: string, query: object) => ({
    sessionId: randomUUID(),
    generation: "2",
    correlationId: randomUUID(),
    kind: "command",
    payload: { operation, arguments: [scope.projectId, query] },
  });
  const ajv = addFormats(new Ajv({ strict: false }));
  const toHost = ajv.compile({
    $ref: "#/components/schemas/ToHostFrame",
    components: { schemas: schema },
  });
  for (const [name, query] of [
    ["probeProjectEnvRefs", { ...scope, envRefNames: ["CLOUD_TOKEN"] }],
    ["resolveProjectModels", scope],
  ] as const) {
    const parsed = readWssCommand(frame(name, query));
    expect(toHost(parsed), ajv.errorsText(toHost.errors)).toBe(true);
    const command = parsed.payload;
    for (const channel of ["wss", "httpsPoll"] as const) {
      const effective = effectiveExecutionHostOperations(channel, [
        name,
        "transferProjectWindow",
        "project.remote-source.v1",
        HTTPS_POLL_LEDGER_CAPABILITY,
      ]);
      expect(permitsExecutionHostControl(effective, command)).toBe(true);
      if (name === "resolveProjectModels") {
        const missingTransfer = effectiveExecutionHostOperations(channel, [
          name,
          "project.remote-source.v1",
          HTTPS_POLL_LEDGER_CAPABILITY,
        ]);
        expect(permitsExecutionHostControl(missingTransfer, command)).toBe(
          false,
        );
        const missingSourceToken = effectiveExecutionHostOperations(channel, [
          name,
          "transferProjectWindow",
          HTTPS_POLL_LEDGER_CAPABILITY,
        ]);
        expect(permitsExecutionHostControl(missingSourceToken, command)).toBe(
          false,
        );
      }
    }
    expect(() =>
      readWssCommand(frame(name, { ...query, operationId: randomUUID() })),
    ).toThrow();
    expect(() =>
      readWssCommand(frame(name, { ...query, provider: { kind: "custom" } })),
    ).toThrow();
  }
  expect(() =>
    readWssCommand(
      frame("probeProjectEnvRefs", {
        ...scope,
        envRefNames: ["TOKEN", "TOKEN"],
      }),
    ),
  ).toThrow();
});

test("IT-RPW-03 IT-EDGE-RPW-02 requires independently negotiated sealed answer files on WSS and HTTPS", () => {
  const payload = {
    generation: 1,
    inputGeneration: 1,
    inputDigest: "a".repeat(64),
    workload: "check",
    declarationId: "node:check",
  };
  const frame = (input: typeof payload) => ({
    sessionId: randomUUID(),
    generation: "1",
    correlationId: randomUUID(),
    kind: "command",
    payload: {
      operation: "sendWorkspaceWorkload",
      arguments: [
        `ws_${randomUUID().replaceAll("-", "")}`,
        {
          workspaceProtocol: 1,
          command: {
            id: randomUUID(),
            kind: "workspace.run",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "assignment",
            hostKey: `eh_${randomUUID().replaceAll("-", "")}`,
            runId: randomUUID(),
            assignmentId: randomUUID(),
            assignmentEpoch: 1,
          },
          payload: input,
        },
      ],
    },
  });

  expect(readWssCommand(frame(payload)).payload.operation).toBe(
    "sendWorkspaceWorkload",
  );
  const files = WorkspaceWorkloadPayloadSchema.parse({ ...payload, artifactKeys: ["1".repeat(64)] });
  const command = readWssCommand(frame(files)).payload;
  const method = "sendWorkspaceWorkload";
  expect(permitsExecutionHostControl([method], command)).toBe(false);
  expect(permitsExecutionHostControl([method, "workspace.artifacts.v1"], command)).toBe(true);
  const duplicate = { ...payload, artifactKeys: ["2".repeat(64), "2".repeat(64)] };
  expect(() => readWssCommand(frame(duplicate))).toThrow();
  const answered = WorkspaceWorkloadPayloadSchema.parse({
    ...payload,
    answerFiles: [
      { alias: "ANSWER", objectId: randomUUID(), sha256: "b".repeat(64) },
    ],
  });

  const decoded = readWssCommand(frame(answered)).payload;
  expect(decoded).toMatchObject({ arguments: [expect.any(String), { payload: answered }] });
  const both = readWssCommand(frame({ ...files, ...answered })).payload;
  const token = "workspace.workload.answer-files.v1";
  for (const mode of ["wss", "httpsPoll"] as const) {
    const negotiate = (...variants: string[]) =>
      effectiveExecutionHostOperations(mode, [HTTPS_POLL_LEDGER_CAPABILITY, method, ...variants]);
    const artifacts = "workspace.artifacts.v1";
    expect(permitsExecutionHostControl(negotiate(artifacts), decoded)).toBe(false);
    expect(permitsExecutionHostControl(negotiate(token), decoded)).toBe(true);
    expect(permitsExecutionHostControl(negotiate(token), both)).toBe(false);
    expect(permitsExecutionHostControl(negotiate(artifacts), both)).toBe(false);
    expect(permitsExecutionHostControl(negotiate(artifacts, token), both)).toBe(true);
  }
  const [valid] = answered.answerFiles!;
  for (const answerFiles of [[], [valid, valid], [{...valid, alias:"../file"}],
      [{...valid, path:"/tmp/x"}], [{...valid, objectId:"local"}], [{...valid, sha256:"invalid"}]]) {
    const invalid = { ...payload, answerFiles };
    expect(() => readWssCommand(frame(invalid))).toThrow();
  }
  expect(() => readWssCommand(frame({ ...answered, workload: "setup" }))).toThrow();
});

test("IT-RPC-08 negotiates owner-scoped file inspection and attachment capture with both channels", () => {
  const methods = ["getWorkspaceRepositoryFiles", "getWorkspaceChangePreview", "getWorkspaceFileMedia", "captureWorkspaceAttachment"];
  const id = randomUUID();
  const handle = "ws_" + randomUUID().replaceAll("-", "");
  const base = "f".repeat(40);
  const sourceWitness = "a".repeat(64);
  const frame = (operation: string, query: object) => ({
    kind: "command", sessionId: id, generation: "1", correlationId: id,
    payload: { operation, arguments: [handle, query] },
  });
  const ajv = addFormats(new Ajv({ strict: false }));
  const toHost = ajv.compile({
    $ref: "#/components/schemas/ToHostFrame",
    components: { schemas: schema },
  });
  for (const mode of ["wss", "httpsPoll"] as const) {
    const advertised = [HTTPS_POLL_LEDGER_CAPABILITY, ...methods];
    expect(effectiveExecutionHostOperations(mode, advertised)).toEqual(expect.arrayContaining(methods));
    const withoutMethods = effectiveExecutionHostOperations(mode, [
      HTTPS_POLL_LEDGER_CAPABILITY,
    ]);
    for (const method of methods) {
      expect(withoutMethods).not.toContain(method);
    }
  }
  for (const method of methods) {
    expect(
      effectiveExecutionHostOperations("httpsPoll", [method]),
    ).not.toContain(method);
  }
  const range = { generation: 2, base };
  const selected = { ...range, sourceWitness, path: "docs/page.md" };
  const capture = {
    commandId: id, assignmentId: randomUUID(), assignmentEpoch: 3, runId: randomUUID(),
    payload: { intentKey: "fixture", workspaceGeneration: 2, base, witness: sourceWitness, path: selected.path, side: "worktree" },
  };
  const retainedCapture = {
    ...capture,
    retained: {
      fence: 1,
      claimId: randomUUID(),
      storeId: randomUUID(),
      expiresAt: "2026-12-04T12:00:00.000Z",
    },
  };
  const retainedReceiptOnlyCapture = {
    ...retainedCapture,
    receiptOnly: true as const,
  };
  const declaredCapture = {
    ...capture,
    payload: { ...capture.payload, declaredOutput: true as const },
  };
  const baseEffective = effectiveExecutionHostOperations("wss", methods);
  const retainedEffective = effectiveExecutionHostOperations("wss", [
    ...methods,
    "sendRetainedWorkspaceCommand",
    "workspace.retained.v1",
  ]);
  for (const request of [
    frame(methods[0], range), frame(methods[1], { ...range, mode: "changes", includeIndexWitness: true }),
    frame(methods[1], { ...selected, mode: "file" }), frame(methods[2], { ...selected, side: "base" }),
    frame(methods[3], capture),
    frame(methods[3], declaredCapture),
  ]) {
    const parsed = readWssCommand(request);
    expect(parsed).toEqual(request);
    expect(toHost(parsed), ajv.errorsText(toHost.errors)).toBe(true);
    expect(permitsExecutionHostControl(baseEffective, parsed.payload)).toBe(
      true,
    );
    if (request.payload.operation === "captureWorkspaceAttachment") {
      expect(ledgerCommandId(parsed.payload)).toBe(id);
    }
  }
  for (const retainedReq of [
    frame(methods[3], retainedCapture),
    frame(methods[3], retainedReceiptOnlyCapture),
  ]) {
    const parsedRetained = readWssCommand(retainedReq);
    expect(toHost(parsedRetained), ajv.errorsText(toHost.errors)).toBe(true);
    expect(ledgerCommandId(parsedRetained.payload)).toBe(id);
    expect(
      permitsExecutionHostControl(baseEffective, parsedRetained.payload),
    ).toBe(false);
    expect(
      permitsExecutionHostControl(retainedEffective, parsedRetained.payload),
    ).toBe(true);
  }
  for (const request of [
    frame(methods[0], { ...range, base: "main" }), frame(methods[1], { ...range, mode: "file" }),
    frame(methods[1], { ...selected, mode: "literal", cursor: "x" }),
    frame(methods[1], { ...range, mode: "changes", limit: 51 }),
    frame(methods[2], { ...selected, side: "index" }), frame(methods[2], { ...selected, side: "base", path: ".env" }),
    frame(methods[3], { ...capture, assignmentEpoch: 0 }),
    frame(methods[3], { ...capture, payload: { ...capture.payload, path: "../secret" } }),
    frame(methods[3], {
      ...retainedCapture,
      payload: { ...retainedCapture.payload, declaredOutput: true },
    }),
    frame(methods[3], {
      ...capture,
      payload: { ...capture.payload, declaredOutput: true, side: "base" },
    }),
    frame(methods[3], { ...retainedCapture, receiptOnly: false }),
  ]) expect(() => readWssCommand(request)).toThrow();
});

test("IT-RPW-06 IT-EDGE-RPW-04 IT-RPC-07 IT-RPC-12 accepts scoped reviews and exact publication targets on W and H", () => {
  const publication = "getWorkspacePublicationTarget";
  const pull = "getWorkspacePullRequest";
  const summary = "getWorkspaceChangeSummary";
  const fingerprint = "getWorkspaceReviewFingerprint";
  const id = randomUUID();
  const handle = "ws_" + randomUUID().replaceAll("-", "");
  const base = "f".repeat(40);
  const pr = {
    generation: 2,
    remoteId: id,
    number: 35,
    url: "https://github.com/organization/project/pull/35",
    baseRef: "refs/heads/main",
  };
  const frame = (operation: string, query: object) => ({
    kind: "command", sessionId: id, generation: "1", correlationId: id,
    payload: { operation, arguments: [handle, query] },
  });
  const validate = addFormats(new Ajv({ strict: false })).compile({
    $ref: "#/components/schemas/ToHostFrame", components: { schemas: schema },
  });
  const validCommands = [
    frame(pull, pr),
    frame(publication, { generation: 2, remoteId: id, targetRef: "refs/heads/main" }),
    frame(summary, { generation: 2 }),
    frame(summary, { generation: 2, checkpointId: id }),
    frame(summary, { generation: 2, fingerprint: "current" }),
    frame(summary, { generation: 2, fingerprint: "writable" }),
    frame(summary, { generation: 2, checkpointId: id, fingerprint: "restart" }),
    frame(summary, { generation: 2, base, fingerprint: "review" }),
    frame(fingerprint, { generation: 2, base }),
  ];
  for (const command of validCommands) {
    expect(readWssCommand(command)).toEqual(command);
    expect(validate(command)).toBe(true);
  }
  for (const mode of ["wss", "httpsPoll"] as const) {
    const profile = mode === "wss" ? [] : [HTTPS_POLL_LEDGER_CAPABILITY];
    const negotiated = effectiveExecutionHostOperations(mode, [
      ...profile,
      summary,
      fingerprint,
      publication,
      pull,
    ]);
    expect(negotiated).toEqual(
      expect.arrayContaining([summary, fingerprint, publication, pull]),
    );
    for (const command of validCommands) {
      expect(
        permitsExecutionHostControl(negotiated, readWssCommand(command).payload),
      ).toBe(true);
    }
  }
  for (const op of [summary, fingerprint, publication, pull]) {
    expect(effectiveExecutionHostOperations("httpsPoll", [op])).not.toContain(
      op,
    );
  }
  for (const command of [
    frame(publication, { generation: 2, remoteId: id, targetRef: "HEAD" }),
    frame(publication, { generation: 2, remoteId: "file:///tmp", targetRef: "refs/heads/main" }),
    frame(publication, { generation: 2, remoteId: id, targetRef: "refs/heads/main", priorTarget: base }),
    frame(summary, { generation: 2, base, checkpointId: id }),
    frame(summary, { generation: 2, checkpointId: id, fingerprint: "review" }),
    frame(summary, { generation: 2, fingerprint: "review" }),
    frame(summary, { generation: 2, fingerprint: "restart" }),
    frame(summary, { generation: 2, base, fingerprint: "current" }),
    frame(summary, { generation: 2, base, fingerprint: "writable" }),
    frame(summary, { generation: 2, checkpointId: id, fingerprint: "writable" }),
    frame(summary, { generation: 2, base, head: base }),
    frame(summary, { generation: -1, base }),
    frame(pull, {
      ...pr,
      url: "https://actor:secret@github.com/organization/project/pull/35",
    }),
    frame(pull, { ...pr, url: pr.url + "?key=token" }),
    frame(pull, { ...pr, number: 36 }),
    frame(pull, { ...pr, baseRef: "../invalid" }),
    frame(pull, { ...pr, token: "unknown" }),
    frame(fingerprint, { generation: 1, base: "HEAD" }),
    frame(fingerprint, { generation: 1, base, path: "file" }),
  ]) expect(() => readWssCommand(command)).toThrow();
});

test("IT-RPC-11 IT-EDGE-RPC-07 W and H require an exact retained claim and negotiated capability", () => {
  const operation = "sendRetainedWorkspaceCommand";
  const token = "workspace.retained.v1";
  const id = randomUUID();
  const owner = {
    kind: "workspaceOperation", hostKey: "owner-host", claimId: randomUUID(), fence: 3,
    workspaceHandle: "ws_" + randomUUID().replaceAll("-", ""), workspaceGeneration: 2,
  };
  const expected = { head: "a".repeat(40), remoteId: randomUUID(), targetRef: "refs/heads/main", priorTarget: null };
  const release = { generation: 2, dispositionId: randomUUID(), quiescenceId: randomUUID(), disposition: "archive", proof: "c".repeat(64) };
  const frame = (kind: string, payload: object, claim: object = owner) => ({
    sessionId: randomUUID(), generation: "1", correlationId: randomUUID(), kind: "command",
    payload: { operation, arguments: [{
      workspaceProtocol: 1, owner: claim, command: { kind, id, issuedAt: new Date().toISOString() }, payload,
    }] },
  });
  const ajv = addFormats(new Ajv({ strict: false }));
  const toHost = ajv.compile({ $ref: "#/components/schemas/ToHostFrame", components: { schemas: schema } });
  for (const mode of ["wss", "httpsPoll"] as const) {
    const capabilities = mode === "wss" ? [] : [HTTPS_POLL_LEDGER_CAPABILITY];
    expect(effectiveExecutionHostOperations(mode, [...capabilities, operation])).not.toContain(operation);
    expect(effectiveExecutionHostOperations(mode, [...capabilities, token])).not.toContain(token);
    const effective = effectiveExecutionHostOperations(mode, [...capabilities, operation, token]);
    expect(effective).toContain(operation);
    for (const command of [
      frame("workspace.sync", { generation: 2, expected, strategy: "fastForward" }),
      frame("workspace.publish", { generation: 2, expected, publication: "push" }),
      frame("workspace.preserve", { generation: 2, quiescenceId: release.quiescenceId, disposition: "archive" }),
      frame("workspace.release", release),
    ]) {
      const parsed = readWssCommand(command);
      expect(toHost(parsed), ajv.errorsText(toHost.errors)).toBe(true);
      expect(ledgerCommandId(parsed.payload)).toBe(id);
      expect(permitsExecutionHostControl(effective, parsed.payload)).toBe(true);
      expect(permitsExecutionHostControl([operation], parsed.payload)).toBe(false);
    }
  }
  for (const invalid of [
    frame("workspace.release", { generation: 2 }),
    frame("workspace.release", { ...release, proof: undefined }),
    frame("workspace.release", { ...release, disposition: "unknown" }),
    frame("workspace.release", release, { ...owner, kind: "assignment" }),
    frame("workspace.release", release, { ...owner, fence: 0 }),
    frame("workspace.release", release, { ...owner, workspaceGeneration: 3 }),
    frame("workspace.publish", { generation: 2, expected, publication: "push", path: "/private" }),
    frame("workspace.sync", { generation: 2, expected, strategy: "reset" }),
    frame("workspace.preserve", { generation: 2, quiescenceId: id, disposition: "ignore" }),
    frame("workspace.prepare", release),
  ]) expect(() => readWssCommand(invalid)).toThrow();
});

test("project settlement and environment probes retain their negotiated control budgets", () => {
  expect(executionHostControlTimeoutMs("settleProjectOperation")).toBe(30_000);
  expect(executionHostControlTimeoutMs("probeProjectEnvRefs")).toBe(10_000);
  expect(effectiveExecutionHostOperations("wss", ["resolveProjectModels"])).not.toContain("resolveProjectModels");
});

test("IT-RPC-05 requires both Git capabilities and accepts only addressed checkpoint and restore requests on W and H", () => {
  const operation = "sendWorkspaceGitCommand";
  const token = "workspace.git.v1";
  const id = randomUUID();
  const handle = `ws_${randomUUID().replaceAll("-", "")}`;
  const owner = {
    kind: "assignment", hostKey: "owner-host", runId: randomUUID(), assignmentId: randomUUID(), assignmentEpoch: 1,
  };
  const frame = (kind: string, payload: object) => ({
    sessionId: randomUUID(), generation: "1", correlationId: randomUUID(), kind: "command",
    payload: { operation, arguments: [handle, {
      workspaceProtocol: 1, owner, command: { kind, id, issuedAt: new Date().toISOString() }, payload,
    }] },
  });
  const ajv = addFormats(new Ajv({ strict: false }));
  const toHost = ajv.compile({ $ref: "#/components/schemas/ToHostFrame", components: { schemas: schema } });
  for (const mode of ["wss", "httpsPoll"] as const) {
    const capabilities = mode === "wss" ? [] : [HTTPS_POLL_LEDGER_CAPABILITY];
    expect(effectiveExecutionHostOperations(mode, [...capabilities, operation])).not.toContain(operation);
    expect(effectiveExecutionHostOperations(mode, [...capabilities, token])).not.toContain(token);
    const effective = effectiveExecutionHostOperations(mode, [...capabilities, operation, token]);
    expect(effective).toContain(operation);
    const checkpointId = randomUUID();
    for (const command of [
      frame("workspace.checkpoint", { generation: 1 }),
      frame("workspace.restore", { generation: 1, checkpointId }),
      frame("workspace.restore", { generation: 1, checkpointId, policy: "fresh-attempt" }),
    ]) {
      const parsed = readWssCommand(command);
      expect(toHost(parsed), ajv.errorsText(toHost.errors)).toBe(true);
      expect(ledgerCommandId(parsed.payload)).toBe(id);
      expect(permitsExecutionHostControl(effective, parsed.payload)).toBe(true);
      expect(permitsExecutionHostControl([operation], parsed.payload)).toBe(false);
    }
    const effectiveWithRecovery = effectiveExecutionHostOperations(mode, [
      ...capabilities,
      operation,
      token,
      WORKSPACE_GIT_RECOVERY,
    ]);
    const recoveryIdentity = {
      variant: WORKSPACE_GIT_RECOVERY,
      actorId: randomUUID(),
      claimId: randomUUID(),
      fence: 1,
      runId: owner.runId,
      assignmentId: owner.assignmentId,
      assignmentEpoch: owner.assignmentEpoch,
      hostId: randomUUID(),
      storeId: randomUUID(),
      checkpointId,
      expectedTree: "a".repeat(40),
    };
    const recoveryObserved = {
      ...recoveryIdentity,
      expectedHead: "b".repeat(40),
      indexDigest: "c".repeat(64),
    };
    for (const recoveryCmd of [
      frame("workspace.checkpoint", {
        generation: 1,
        recovery: { ...recoveryObserved, action: "dirty_resolution", choice: "commit" },
      }),
      frame("workspace.checkpoint", {
        generation: 1,
        recovery: { ...recoveryObserved, action: "gate_chat_baseline" },
      }),
      frame("workspace.restore", {
        generation: 1,
        checkpointId,
        recovery: { ...recoveryIdentity, action: "restart" },
      }),
      frame("workspace.restore", {
        generation: 1,
        checkpointId,
        recovery: { ...recoveryIdentity, action: "gate_chat_rollback" },
      }),
    ]) {
      const parsed = readWssCommand(recoveryCmd);
      expect(toHost(parsed), ajv.errorsText(toHost.errors)).toBe(true);
      expect(permitsExecutionHostControl(effective, parsed.payload)).toBe(false);
      expect(
        permitsExecutionHostControl(effectiveWithRecovery, parsed.payload),
      ).toBe(true);
    }
    for (const invalid of [
      frame("workspace.checkpoint", { generation: 1, checkpointId }),
      frame("workspace.restore", { generation: 1, checkpointId, recovery: {} }),
      frame("workspace.restore", { generation: 0, checkpointId }),
      frame("workspace.restore", { generation: 2, checkpointId: "refs/heads/main" }),
      frame("workspace.restore", { generation: 1, checkpointId, policy: "keep" }),
      frame("workspace.publish", { generation: 1 }),
    ]) expect(() => readWssCommand(invalid)).toThrow();
  }
  expect(effectiveExecutionHostOperations("httpsPoll", [operation, token])).not.toContain(operation);
});

test("IT-RPC-03 accepts a command disposition only for the negotiated delivery and exact relay", () => {
  const commandId = randomUUID();
  const correlationId = randomUUID();
  const effective = ["sendWorkspacePreparation", "delivery.command-outcome.v1"];
  const body = { commandId, correlationId, outcome: "unknown", reason: "effect_unconfirmed" };
  const notSentBody = {
    commandId,
    correlationId,
    outcome: "not_sent",
    reason: "workload_admission_refused",
  };
  const result = { status: 503, body };

  expect(readLedgerFault(result, effective, correlationId, commandId)).toEqual(body);
  expect(
    readLedgerFault(
      { status: 503, body: notSentBody },
      effective,
      correlationId,
      commandId,
    ),
  ).toEqual(notSentBody);
  expect(
    effectiveExecutionHostOperations("wss", ["delivery.command-outcome.v1"]),
  ).not.toContain("delivery.command-outcome.v1");
  expect(
    effectiveExecutionHostOperations("wss", [
      "sendWorkspacePreparation",
      "delivery.command-outcome.v1",
    ]),
  ).toContain("delivery.command-outcome.v1");
  expect(() => readLedgerFault(result, [], correlationId, commandId)).toThrow();
  expect(() => readLedgerFault(result, effective, randomUUID(), commandId)).toThrow();
  expect(() => readLedgerFault(result, effective, correlationId, randomUUID())).toThrow();
  expect(() => readLedgerFault(result, effective, correlationId, undefined)).toThrow();
  expect(() => readLedgerFault({ status: 200, body }, effective, correlationId, commandId)).toThrow();
  expect(readLedgerFault({ status: 200, body: { outcome: "unknown" } }, effective, correlationId, undefined)).toBeNull();
  for (const patch of [{ outcome: "not_sent" }, { message: "private" }, { reason: "workload_admission_refused" }]) {
    expect(() => readLedgerFault({ ...result, body: { ...body, ...patch } }, effective, correlationId, commandId)).toThrow();
  }
});
