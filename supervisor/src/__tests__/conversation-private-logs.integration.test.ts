import { randomUUID } from "node:crypto";

import pino from "pino";
import { expect, it, vi } from "vitest";

import { conversationEnforcementProfile } from "../../../runtime/conversation-session";
import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import {
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";

import { envelope } from "./_fixtures/boot-host";
import {
  conversationIsolationCapability,
  startControlledConversationSupervisor,
} from "./_fixtures/controlled-conversation-supervisor";
import {
  conversationPolicy as policy,
  conversationRunner as runner,
} from "./_fixtures/conversation-runner";
import {
  addressedRequest,
  materializeEmptyDirectory,
} from "./_fixtures/prepare-workspace";

it("keeps debug logs private through session creation, ACP prompt, rejected replay and deletion", async () => {
  const lines: string[] = [];
  const logger = pino(
    { level: "debug" },
    { write: (line) => lines.push(line) },
  );
  const controlled = await startControlledConversationSupervisor({
    fixture: "mock-acp-guardrail.mjs",
    fixtureArgs: ["--scenario", "conversation_answer"],
    logger,
  });
  const { host, hostKey, storeId, bootId } = controlled;

  try {
    // Host boot emits its own operator-selected state directory before
    // this private workspace or any of its identifiers exist.
    lines.length = 0;
    const { handle, generation, assignment, manifest, materializeId } =
      await materializeEmptyDirectory(host);
    const { runId, assignmentId, assignmentEpoch } = assignment;
    const commandId = randomUUID();
    const policyDigest = isolationPolicyDigest(policy);
    const capability = conversationIsolationCapability(
      host.hostState,
      "fixture-build",
    );
    const isolationIntent = parseIsolationIntent({
      version: 1,
      owner: {
        kind: "acp_session",
        commandId,
        slot: "default",
        runId,
        assignmentId,
        assignmentEpoch,
      },
      target: {
        hostKey,
        storeId,
        bootId,
        workspace: { id: handle, generation },
        capabilityDigest: isolationCapabilityDigest(capability),
      },
      authorityDigest: "f".repeat(64),
      policy,
      policyDigest,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    await controlled.writeConversationSmoke({
      runner,
      isolationPolicyDigest: policyDigest,
    });
    const create = await addressedRequest(
      host,
      "/sessions",
      envelope(
        "session.create",
        assignment,
        {
          executionWorkspaceId: handle,
          stepId: "agent",
          purpose: "project_agent_conversation",
          agentKind: "code_delivery",
          reapOnEndTurn: true,
          executor: { agent: "claude", model: runner.model },
          runner,
          enforcementProfile: conversationEnforcementProfile(),
          isolationIntent,
        },
        commandId,
      ),
    );
    const result = (await create.json()) as {
      sessionId: string;
      acpSessionId: string;
      isolationApplied: { executionId: string };
    };

    expect(create.status).toBe(201);
    const {
      sessionId,
      acpSessionId,
      isolationApplied: { executionId },
    } = result;
    const sentinel = "PRIVATE-PROMPT-" + randomUUID();
    const prompt = {
      ...envelope("session.prompt", assignment, {
        stepId: "agent",
        prompt: sentinel,
        isolationBinding: {
          version: 1,
          createCommandId: commandId,
          executionId,
          policyDigest,
        },
      }),
      requestVersion: 2,
      target: { hostSessionId: sessionId },
    };
    const route = "/sessions/" + sessionId;
    const sent = await addressedRequest(host, route + "/prompts", prompt);

    expect(sent.status).toBe(202);
    await sent.body?.cancel();
    await vi.waitFor(
      () => {
        expect(host.hostState.getReceipt(prompt.command.id)?.phase).toBe(
          "completed",
        );
        expect(host.registry.get(sessionId)?.record.terminalPublished).toBe(
          true,
        );
      },
      { timeout: 10_000 },
    );
    const replay = await addressedRequest(host, route + "/prompts", {
      ...prompt,
      payload: { ...prompt.payload, prompt: "PRIVATE-ERROR-" + sentinel },
    });

    expect(replay.status).toBe(409);
    await replay.body?.cancel();
    const remove = envelope("session.delete", assignment);
    const deletion = await host.app.inject({
      method: "DELETE",
      url: route,
      headers: { [EXECUTION_HOST_KEY_HEADER]: hostKey },
      payload: remove,
    });
    expect(deletion.statusCode).toBe(204);
    const logs = lines.join("");

    expect(logs).toContain("acp prompt-sent");
    expect(logs).toContain("http DELETE /sessions/:id");
    for (const value of [
      sentinel,
      handle,
      assignmentId,
      runId,
      materializeId,
      manifest.objectId,
      commandId,
      executionId,
      sessionId,
      acpSessionId,
      prompt.command.id,
      remove.command.id,
      host.runtimeRoot,
      "PRIVATE_MODEL_SENTINEL",
      "different request",
      '"err":',
      '"len":',
      '"blocks":',
      '"promptBytes":',
      '"worktreePath":',
    ])
      expect(logs).not.toContain(value);
  } finally {
    await controlled.stop();
  }
}, 30_000);
