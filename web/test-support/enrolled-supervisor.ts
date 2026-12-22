import type { KeyObject } from "node:crypto";
import type { Db } from "@/lib/execution-host/db";
import type { RealSupervisor } from "./real-supervisor";
import type { StartedPostgresTestDb } from "./pg-container";
import type { TaskLaunchFixture } from "./task-launch-admission";
import type {
  ExecutionHostHello,
  ExecutionHostMode,
} from "../../runtime/execution-host-hello";

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";

import { CAPABILITY_PROFILE_HEADER } from "../../runtime/execution-host-address";
import { canonicalCommandJson } from "../../runtime/command-json";
import {
  enrollmentProofBytes,
  machineCredentialProofBytes,
  parseEnrollmentInvitation,
} from "../../runtime/execution-host-enrollment";
import { deliveryHandoverProofBytes } from "../../runtime/execution-host-http-proof";
import { helloOfferDigest } from "../../runtime/execution-host-hello";
import { parseExecutionHostCapabilities } from "../../runtime/structured-ask-capability";

import { closeTestPool, createTestPool } from "./pg-container";
import { probeFixtureRepository, startRealSupervisor } from "./real-supervisor";
import { requireInvitationRedemption } from "./retained-outbound-host";
import { git } from "./git-fixture";

import * as schema from "@/lib/db/schema";
import { declareWriterCapability } from "@/lib/db/writer-capability";
import { issueInvitation } from "@/lib/execution-host/enrollment/invitations";
import {
  issueEnrollmentChallenge,
  redeemInvitation,
} from "@/lib/execution-host/enrollment/redemption";
import {
  activateDeliverySession,
  attachWssOffer,
} from "@/lib/execution-host/enrollment/session-lease";
import {
  prepareSessionOffer,
  sessionOfferInput,
} from "@/lib/execution-host/enrollment/session-offer";

type PreviousDelivery = Readonly<{
  active: { generation: string; sessionId: string };
  privateKey: KeyObject;
}>;

function keys() {
  const pair = generateKeyPairSync("ed25519");

  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64url"),
  };
}

/** Use the live workload identity and the same invitation and session proofs as the connector. */
export async function enrollFixtureSupervisor<Host extends Pick<RealSupervisor, "url">>(
  db: Db,
  actorId: string,
  host: Host,
  ownerId?: string,
) {
  const response = await fetch(new URL("/capabilities", host.url), {
    headers: { [CAPABILITY_PROFILE_HEADER]: "2" },
    signal: AbortSignal.timeout(10_000),
  });

  assert.equal(response.status, 200);
  const parsed = parseExecutionHostCapabilities(await response.json());

  assert(parsed.ok, "Invalid workload capabilities");
  const { hostKey, storeId, bootId } = parsed.value;

  assert(hostKey && storeId && bootId, "Incomplete workload identity");
  const identity = { hostKey, storeId, bootId };
  const {
    body: { invitation, instanceOrigin },
  } = await issueInvitation(db, actorId, {
    label: "RPE " + hostKey,
    owner: ownerId ? { kind: "personal", userId: ownerId } : { kind: "instance" },
    ttlSeconds: 60,
  });
  const token = parseEnrollmentInvitation(invitation);

  assert(token);
  const { instanceId } = token;
  const attemptId = randomUUID();
  const key = keys();
  const challenge = await issueEnrollmentChallenge(db, {
    instanceId,
    attemptId,
    action: "enroll",
  });
  const registration = {
    instanceId,
    attemptId,
    challengeId: challenge.challengeId,
    hostKey,
    storeId,
    publicKey: key.publicKey,
  };
  const { body: scope } = await redeemInvitation(db, {
    ...registration,
    invitation,
    signature: sign(
      null,
      enrollmentProofBytes({
        ...registration,
        instanceOrigin,
        nonce: challenge.nonce,
        invitationDigest: token.digest,
      }),
      key.privateKey,
    ).toString("base64url"),
  });

  async function proof(web: Db, payloadWitness: string) {
    const attemptId = randomUUID();
    const action = "authenticate";
    const { challengeId, nonce } = await issueEnrollmentChallenge(web, {
      instanceId,
      action,
      attemptId,
    });
    const bytes = machineCredentialProofBytes(scope, {
      instanceOrigin,
      action,
      nonce,
      attemptId,
      challengeId,
      payloadWitness,
    });

    return {
      attemptId,
      challengeId,
      signature: sign(null, bytes, key.privateKey).toString("base64url"),
    };
  }

  async function offer(
    web: Db,
    mode: ExecutionHostMode,
    capabilities: string[],
    versions = [1],
    descriptor?: Pick<
      ExecutionHostHello,
      "supervisor" | "executionEnvironment"
    >,
  ) {
    const hello = {
      helloVersion: 1 as const,
      instanceId,
      ...identity,
      observationId: randomUUID(),
      supportedWireVersions: versions,
      capabilities,
      ownerSlots: 1,
      ...descriptor,
      ...(mode === "httpsPoll"
        ? {
            transportFallback: {
              reason: "upgrade_unavailable_observed" as const,
              observedStatus: 400,
            },
          }
        : {}),
    };

    return prepareSessionOffer(
      web,
      scope,
      sessionOfferInput.parse({
        kind: "offer",
        mode,
        hello,
        ...(await proof(web, helloOfferDigest(mode, hello))),
      }),
    );
  }

  async function activate(
    web: Db,
    mode: ExecutionHostMode,
    offerId: string,
    previous?: PreviousDelivery,
  ) {
    const next = keys();
    const attachment =
      mode === "wss" ? await attachWssOffer(web, offerId, randomUUID()) : null;
    const base = {
      offerId,
      successorPublicKey: next.publicKey,
      ...(attachment && { attachmentId: attachment.attachmentId }),
    };
    const activation = previous
      ? {
          ...base,
          kind: "handover" as const,
          expectedGeneration: previous.active.generation,
          previousProof: sign(
            null,
            deliveryHandoverProofBytes({
              ...base,
              instanceId,
              hostId: scope.hostId,
              current: previous.active,
            }),
            previous.privateKey,
          ).toString("base64url"),
        }
      : { ...base, kind: "activate" as const };
    const digest = createHash("sha256")
      .update(canonicalCommandJson(activation))
      .digest("hex");
    const active = await activateDeliverySession(web, scope, {
      ...activation,
      ...(await proof(web, digest)),
    });

    return { active, attachment, privateKey: next.privateKey };
  }

  return { scope, ...identity, host, offer, activate };
}

export type EnrolledHost = Awaited<ReturnType<typeof enrollFixtureSupervisor<RealSupervisor>>>;

async function withEnrolledSupervisorFixture(
  database: StartedPostgresTestDb,
  userId: string,
  check: (fixture: {
    start: (
      sources: Record<string, string>,
      ownerId?: string,
    ) => Promise<EnrolledHost>;
    second: Db;
  }) => Promise<void>,
): Promise<void> {
  const hosts: RealSupervisor[] = [];
  const pool = createTestPool({
    connectionString: database.databaseUrl,
    onConnect: declareWriterCapability,
  });
  const second = drizzle(pool, { schema });
  const start = async (
    sources: Record<string, string>,
    ownerId?: string,
  ): Promise<EnrolledHost> => {
    const host = await startRealSupervisor({
      env: { MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify(sources) },
    });

    hosts.push(host);
    const enrolled = await enrollFixtureSupervisor(
      database.db,
      userId,
      host,
      ownerId,
    );

    await requireInvitationRedemption(pool, enrolled.scope.hostId);

    return enrolled;
  };

  let primaryError: unknown;
  let failed = false;

  try {
    await check({ start, second });
  } catch (error) {
    failed = true;
    primaryError = error;
    throw error;
  } finally {
    const results = await Promise.allSettled([
      closeTestPool(pool),
      ...hosts.map((host) => host.kill()),
    ]);
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );

    if (failures.length) {
      if (failed)
        throw new AggregateError(
          [primaryError, ...failures],
          "Enrolled fixture check and teardown failed",
        );
      throw new AggregateError(failures, "Enrolled fixture teardown failed");
    }
  }
}

/** One signed enrolled supervisor with an addressed fixture repository. */
export async function withEnrolledSupervisor(
  database: StartedPostgresTestDb,
  { userId, projectId, repo }: TaskLaunchFixture,
  check: (fixture: { target: EnrolledHost; second: Db }) => Promise<void>,
): Promise<void> {
  return withEnrolledSupervisorFixture(
    database,
    userId,
    async ({ start, second }) => {
      const target = await start({ [projectId]: repo });

      await check({ target, second });
    },
  );
}

/** Independent Web pools share only PostgreSQL. Only B has the repository mapping. */
export async function withEnrolledSupervisors(
  database: StartedPostgresTestDb,
  { userId, projectId, repo }: TaskLaunchFixture,
  check: (cluster: {
    primary: EnrolledHost;
    target: EnrolledHost;
    peer: EnrolledHost;
    second: Db;
  }) => Promise<void>,
  options: { targetOwnerId?: string } = {},
): Promise<void> {
  return withEnrolledSupervisorFixture(
    database,
    userId,
    async ({ start, second }) => {
      const primary = await start({});
      const target = await start({ [projectId]: repo }, options.targetOwnerId);
      const peer = await start({});
      const enrolled = [primary, target, peer];

      assert.equal(new Set(enrolled.map((entry) => entry.storeId)).size, 3);
      assert.equal(new Set(enrolled.map((entry) => entry.hostKey)).size, 3);
      assert.equal(new Set(enrolled.map(({ host }) => host.stateDir)).size, 3);

      for (const denied of [primary, peer]) {
        const response = await probeFixtureRepository(
          denied.host,
          denied.hostKey,
          projectId,
        );

        assert.equal(response.status, 404);
        assert.equal(
          (await response.json()).details.reason,
          "resource_not_found",
        );
      }
      const approved = await probeFixtureRepository(
        target.host,
        target.hostKey,
        projectId,
      );

      assert.equal(approved.status, 200);
      const revision = await approved.json();

      assert.equal(revision.repositoryId, projectId);
      assert.equal(revision.ref, "refs/heads/main");
      assert.equal(revision.commit, await git(repo, "rev-parse", "HEAD"));
      assert.equal(
        (
          await probeFixtureRepository(
            target.host,
            target.hostKey,
            randomUUID(),
          )
        ).status,
        404,
      );
      await check({ primary, target, peer, second });
    },
  );
}
