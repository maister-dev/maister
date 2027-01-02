import { z } from "zod";

import {
  CAPABILITY_PROFILE_HEADER,
  EXECUTION_HOST_KEY_HEADER,
  EXECUTION_HOST_KEY_PATTERN,
  EXECUTION_ISOLATION_HEADER,
} from "../../../runtime/execution-host-address";
import {
  CONVERSATION_DIAGNOSTICS_HEADER,
  ConversationSmokeV1Schema,
  freshConversationSmoke,
} from "../../../runtime/conversation-smoke";
import { runnerSmokeProfileDigest } from "../../../runtime/runner-smoke-profile";

import { prepareConversationJourney } from "./conversation-journey";

const installation = z.strictObject({
  consent: z.literal("single-live-question"),
  port: z.number().int().min(1024).max(65535),
  hostKey: z.string().regex(EXECUTION_HOST_KEY_PATTERN),
  bootId: z.uuid(),
  storeId: z.uuid(),
  runnerId: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/u),
  model: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/u),
});

/** A single already-qualified, disposable loopback supervisor. Never starts
 * a service or writes a probe. Refuse any boot with prior runtime events. */
export async function installedConversationJourney(binding: string) {
  let input: unknown;

  try {
    input = JSON.parse(binding);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error("Disposable supervisor binding must be valid JSON");
  }
  const parsed = installation.safeParse(input);

  if (!parsed.success)
    throw new Error("Invalid disposable supervisor identity or consent");
  const { port, hostKey, bootId, storeId, runnerId, model } = parsed.data;
  const supervisorUrl = "http://127.0.0.1:" + port;
  const read = async (path: string, headers: Record<string, string> = {}) => {
    const response = await fetch(supervisorUrl + path, {
      headers: { [EXECUTION_HOST_KEY_HEADER]: hostKey, ...headers },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok)
      throw new Error(
        "Disposable supervisor " + path + " returned HTTP " + response.status,
      );

    return response.json();
  };
  const identity = { hostKey: z.literal(hostKey), bootId: z.literal(bootId) };

  z.object({
    status: z.literal("ready"),
    host: z.object(identity),
    sessions: z.object({
      live: z.literal(0),
      exited: z.literal(0),
      crashed: z.literal(0),
    }),
    stream: z.object({ headSequence: z.null() }),
  }).parse(await read("/health?includeStream=true"));
  z.object({
    ...identity,
    storeId: z.literal(storeId),
    workspaceProtocol: z.tuple([z.literal(1)]),
    isolation: z.object({
      ...identity,
      storeId: z.literal(storeId),
      os: z.literal("linux"),
      driver: z.literal("linux_bwrap"),
    }),
  }).parse(
    await read("/capabilities", {
      [CAPABILITY_PROFILE_HEADER]: "2",
      [EXECUTION_ISOLATION_HEADER]: "1",
    }),
  );
  const diagnostics = z
    .object({
      adapters: z.array(
        z.object({
          id: z.string(),
          available: z.boolean(),
          version: z.string().nullable(),
          smoke: z.unknown(),
        }),
      ),
    })
    .parse(
      await read("/diagnostics?refresh=true", {
        [CONVERSATION_DIAGNOSTICS_HEADER]: "1",
      }),
    );
  const adapters = diagnostics.adapters.filter(({ id }) => id === "claude");
  const adapter = adapters.length === 1 ? adapters[0] : undefined;

  if (!adapter?.available)
    throw new Error("Disposable Claude adapter is unavailable");
  const { conversationV1: smoke } = z
    .object({
      // Claude does not require the generic read-only session probe.
      status: z.enum(["not_required", "ok"]),
      conversationV1: ConversationSmokeV1Schema,
    })
    .parse(adapter.smoke);
  const expected = runnerSmokeProfileDigest({
    version: 1,
    runnerId,
    model,
    adapter: "claude",
    capabilityAgent: "claude",
    provider: { kind: "anthropic" },
  });

  if (
    smoke.status !== "ok" ||
    smoke.hostKey !== hostKey ||
    smoke.adapterVersion !== adapter.version ||
    smoke.runnerProfileDigest !== expected ||
    !freshConversationSmoke(smoke, new Date())
  )
    throw new Error(
      "The installed conversation probe does not qualify the requested host and runner",
    );

  return {
    scenario: "journey" as const,
    seedScrollFiller: true,
    supervisorUrl,
    hostKey,
    async prepare(seed: Parameters<typeof prepareConversationJourney>[0]) {
      await prepareConversationJourney(seed);
      await seed.pool.query(
        `INSERT INTO platform_acp_runners(id,adapter,capability_agent,model,provider,permission_policy,readiness_status)
      VALUES($1,'claude','claude',$2,'{"kind":"anthropic"}','default','Ready')`,
        [runnerId, model],
      );
      await seed.pool.query(
        "UPDATE projects SET default_runner_id=$1 WHERE id=(SELECT project_id FROM runs WHERE id=$2)",
        [runnerId, seed.runId],
      );
    },
  };
}
