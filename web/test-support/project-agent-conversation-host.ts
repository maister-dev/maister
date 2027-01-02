import type { StartedPostgresTestDb } from "./pg-container";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { onTestFinished, vi } from "vitest";

import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { executionHosts, platformAcpRunners } from "@/lib/db/schema";
import { setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import {
  primeResolverForTests,
  resetResolverForTests,
} from "@/lib/execution-host/resolver";

import { controlledConversationCapabilities } from "./controlled-conversation-host";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
} from "./fake-execution-host";

/** Direct host and runner metadata only. The fixture cannot generate a conversation probe. */
export async function seedConversationHost(
  database: StartedPostgresTestDb,
  runnerId: string,
) {
  const { db } = database;
  const storeId = randomUUID();
  const fake = createFakeExecutionHost({ storeId });

  onTestFinished(() => {
    setDefaultTransportForTests(null);
    resetResolverForTests();
  });
  const { host: initial, hosts } = await fakeExecutionHosts(db, { fake });
  const { bootId } = fake.identity;
  const [runner] = await db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, runnerId));
  const observedAt = new Date().toISOString();
  const controlled = await controlledConversationCapabilities(fake, storeId);
  const isolation = controlled.isolation;
  const wire = vi
    .spyOn(fake.transport, "capabilities")
    .mockResolvedValue(controlled);

  onTestFinished(() => {
    wire.mockRestore();
  });
  const [host] = await db
    .update(executionHosts)
    .set({
      capabilities: {
        ...initial.capabilities,
        workspaceProtocol: [1],
        directProjectRunners: {
          checkedAt: observedAt,
          revisions: { [runnerId]: projectRunnerRevision(runner) },
        },
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          storeId,
          bootId,
          observedAt,
        },
        isolation,
      },
    })
    .where(eq(executionHosts.id, initial.id))
    .returning();

  primeResolverForTests(host);

  return { host, fake, hosts };
}

export { completeConversationWorkspace } from "./controlled-conversation-host";
