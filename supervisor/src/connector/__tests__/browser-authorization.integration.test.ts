import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import {
  advanceConnectorBrowserAuthorization,
  beginConnectorBrowserAuthorization,
  cancelConnectorBrowserAuthorization,
} from "../browser-authorization";
import { generateEnrollmentKey } from "../enrollment";
import { rotateConnectorCredential } from "../rotation";
import { readConnectorState, saveConnectorState } from "../state";
import { unpairConnector } from "../unpair";

const manual = { mode: "manual", previousLaunchGeneration: null } as const;
const origin = "https://browser-resume.example.test";

it(
  "IT-HBA-11 restarts pending rotation and records a protected unpair tombstone for a browser host",
  { skip: process.platform === "win32" },
  async () => {
    const fixture = await browserConnectorFixture();
    const successor = {
      ...fixture.receipt,
      credentialId: randomUUID(),
      credentialGeneration: "2",
    };
    let confirmations = 0;

    try {
      await saveConnectorState(fixture.directory, {
        version: 1,
        slots: 1,
        paused: false,
        enrollment: {
          kind: "browser",
          origin,
          instanceId: fixture.receipt.instanceId,
          attemptId: randomUUID(),
          hostKey: fixture.identity.hostKey,
          storeId: fixture.identity.storeId,
          ...generateEnrollmentKey(),
          credential: fixture.receipt,
        },
      });
      fixture.intercept((path, body) => {
        if (path === "credentials/unpair")
          return Response.json({ kind: "unpaired" });
        if (path === "credentials/rotate" && body.kind === "begin") {
          return Response.json({
            kind: "pending",
            attemptId: body.attemptId,
            credentialId: successor.credentialId,
            credentialGeneration: successor.credentialGeneration,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
        }
        if (path === "credentials/rotate" && body.kind === "confirm") {
          confirmations++;

          return confirmations === 1
            ? Response.json({ reason: "fixture_interrupted" }, { status: 409 })
            : Response.json({ kind: "active", credential: successor });
        }
        throw new Error("Unexpected fixture request");
      });
      await expect(
        rotateConnectorCredential(fixture.directory),
      ).rejects.toThrow("fixture_interrupted");
      const pending = await readConnectorState(fixture.directory);

      expect(pending.rotation?.pending).toMatchObject({
        credentialId: successor.credentialId,
      });
      expect(await rotateConnectorCredential(fixture.directory)).toEqual(
        successor,
      );
      const active = await readConnectorState(fixture.directory);

      expect(active.enrollment).toMatchObject({
        kind: "browser",
        credential: successor,
      });
      expect(active.enrollment?.publicKey === pending.rotation?.publicKey).toBe(
        true,
      );
      expect(active.rotation).toBeUndefined();
      expect(await unpairConnector(fixture.directory)).toEqual({
        kind: "unpaired",
      });
      expect(await unpairConnector(fixture.directory)).toEqual({
        kind: "unpaired",
      });
      const unpaired = await readConnectorState(fixture.directory);

      expect(unpaired.enrollment).toBeUndefined();
      expect(unpaired.unpaired).toEqual({ origin, hostId: successor.hostId });
      expect(
        fixture.requests.filter(
          ({ path, body }) =>
            path === "credentials/rotate" && body.kind === "begin",
        ),
      ).toHaveLength(1);
      expect(
        fixture.requests.filter(({ path }) => path === "credentials/unpair"),
      ).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  },
);

async function browserConnectorFixture() {
  const directory = await mkdtemp(join(tmpdir(), "maister-browser-resume-"));
  const socket = join(directory, "workload.sock");
  const identity = {
    hostKey: "fixture-host",
    storeId: randomUUID(),
    bootId: randomUUID(),
  };
  const server = createServer((_request, response) =>
    response.end(JSON.stringify(identity)),
  );

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  vi.stubEnv("MAISTER_WORKLOAD_SOCKET", socket);
  const instanceId = randomUUID();
  const authorizationId = randomUUID();
  const receipt = {
    instanceId,
    hostId: randomUUID(),
    credentialId: randomUUID(),
    credentialGeneration: "1",
  };
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  const requests: { path: string; body: Record<string, unknown> }[] = [];

  function intercept(
    route: (path: string, body: Record<string, unknown>) => Response,
    options?: Response,
  ): void {
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
      const path = input.pathname.split("/v1/")[1];
      const body: Record<string, unknown> = JSON.parse(String(init.body));

      requests.push({ path, body });
      if (path === "browser/options")
        return (
          options ??
          Response.json({
            protocolVersion: 1,
            instanceId,
            instanceOrigin: origin,
            pollIntervalSeconds: 5,
            ttlSeconds: 600,
            policyRevision: "1",
            serverTime: new Date().toISOString(),
          })
        );
      if (path === "challenge")
        return Response.json({
          instanceId,
          challengeId: randomUUID(),
          nonce: randomBytes(32).toString("base64url"),
          expiresAt,
        });

      return route(path, body);
    });
  }
  function presentation(loopback: boolean): Response {
    return Response.json(
      {
        authorizationId,
        publicLaunchRef: loopback
          ? randomBytes(32).toString("base64url")
          : null,
        userCode: "ABCD-EFGH-JKLM",
        expiresAt,
        pollIntervalSeconds: 5,
        state: "pending",
        presentationGeneration: loopback ? 1 : 2,
      },
      { status: 201 },
    );
  }
  async function close(): Promise<void> {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(directory, { recursive: true, force: true });
  }

  return {
    directory,
    identity,
    receipt,
    intercept,
    requests,
    presentation,
    close,
  };
}

it(
  "IT-EDGE-HBA-03 replays uncertain begin before replacing its presentation, and recovers a lost completion",
  { skip: process.platform === "win32" },
  async () => {
    const fixture = await browserConnectorFixture();
    const loopback = {
      mode: "loopback",
      previousLaunchGeneration: null,
      loopbackPort: 34567,
      launchGeneration: randomBytes(32).toString("base64url"),
    } as const;
    let begins = 0;
    let status: "pending" | "approved" | "committed" = "pending";

    try {
      fixture.intercept((path, body) => {
        if (path === "browser/begin") {
          begins++;
          if (begins === 1 || begins === 3)
            throw new TypeError(
              "fixture dropped the successful presentation reply",
            );

          return fixture.presentation(
            (body.presentation as typeof loopback).mode === "loopback",
          );
        }
        if (path === "browser/status") {
          return Response.json(
            status === "pending"
              ? { state: status, pollIntervalSeconds: 5 }
              : status === "approved"
                ? {
                    state: status,
                    decisionWitness: randomBytes(32).toString("base64url"),
                  }
                : { state: status, credential: fixture.receipt },
          );
        }
        if (path === "browser/complete") {
          status = "committed";

          return Response.json(
            {},
            { status: 502, headers: { "Retry-After": "17" } },
          );
        }
        throw new Error("Unexpected fixture request");
      });
      expect(
        await beginConnectorBrowserAuthorization(
          fixture.directory,
          origin,
          loopback,
        ),
      ).toEqual({ state: "retry", pollIntervalSeconds: 5 });
      const first = await readConnectorState(fixture.directory);

      expect(
        await beginConnectorBrowserAuthorization(
          fixture.directory,
          origin,
          manual,
        ),
      ).toEqual({ state: "retry", pollIntervalSeconds: 5 });
      const resumed = await beginConnectorBrowserAuthorization(
        fixture.directory,
        origin,
        manual,
      );

      expect(resumed).toMatchObject({
        state: "present",
        publicLaunchRef: null,
      });
      const startRequests = fixture.requests.filter(
        ({ path }) => path === "browser/begin",
      );

      expect(startRequests).toHaveLength(4);
      expect(
        startRequests.every(
          ({ body }) => body.attemptId === first.enrollment?.attemptId,
        ),
      ).toBe(true);
      expect(startRequests[1].body.presentation).toEqual(loopback);
      expect(startRequests[2].body.presentation).toEqual({
        mode: "manual",
        previousLaunchGeneration: loopback.launchGeneration,
      });
      expect(startRequests[3].body.presentation).toEqual(
        startRequests[2].body.presentation,
      );

      status = "approved";
      expect(
        await advanceConnectorBrowserAuthorization(fixture.directory, origin),
      ).toEqual({
        state: "retry",
        pollIntervalSeconds: 17,
        approvalConfirmed: true,
      });
      expect(
        await advanceConnectorBrowserAuthorization(fixture.directory, origin),
      ).toEqual({ state: "enrolled", credential: fixture.receipt });
      expect(
        fixture.requests.filter(({ path }) => path === "browser/complete"),
      ).toHaveLength(1);

      const originalStore = fixture.identity.storeId;

      fixture.identity.storeId = randomUUID();
      const previousRequests = fixture.requests.length;

      await expect(
        advanceConnectorBrowserAuthorization(fixture.directory, origin),
      ).rejects.toThrow("another instance or workload store");
      expect(fixture.requests).toHaveLength(previousRequests);
      fixture.identity.storeId = originalStore;
    } finally {
      await fixture.close();
    }
  },
);

it(
  "IT-EDGE-HBA-07 a disabled or older Web reports the invitation alternative without creating machine state",
  { skip: process.platform === "win32" },
  async () => {
    const fixture = await browserConnectorFixture();

    try {
      for (const [response, message] of [
        [
          new Response("<title>Old Web</title>", { status: 404 }),
          /This Web version does not support browser authorization/u,
        ],
        [
          new Response("<title>Method not supported</title>", { status: 405 }),
          /This Web version does not support browser authorization/u,
        ],
        [
          Response.json(
            { reason: "browser_auth_protocol_unsupported" },
            { status: 426 },
          ),
          /This Web version does not support browser authorization/u,
        ],
        [
          Response.json(
            { reason: "personal_registration_disabled" },
            { status: 403 },
          ),
          /Personal registration is disabled/u,
        ],
      ] as const) {
        fixture.intercept(() => {
          throw new Error(
            "Discovery refusal should never reach a signed route",
          );
        }, response);
        const attempt = beginConnectorBrowserAuthorization(
          fixture.directory,
          origin,
          manual,
        );

        await expect(attempt).rejects.toThrow(message);
        await expect(attempt).rejects.toThrow("--invitation-stdin");
        expect(
          (await readConnectorState(fixture.directory)).enrollment,
        ).toBeUndefined();
      }
      expect(fixture.requests.map(({ path }) => path)).toEqual(
        Array(4).fill("browser/options"),
      );
    } finally {
      await fixture.close();
    }
  },
);

it(
  "retains the accepted browser presentation when an uncertain replacement meets an active review",
  { skip: process.platform === "win32" },
  async () => {
    const fixture = await browserConnectorFixture();
    const loopback = {
      mode: "loopback",
      previousLaunchGeneration: null,
      loopbackPort: 34567,
      launchGeneration: randomBytes(32).toString("base64url"),
    } as const;
    let beginCount = 0;
    let approved = false;

    try {
      fixture.intercept((path) => {
        if (path === "browser/begin") {
          beginCount++;
          if (beginCount === 1) return fixture.presentation(true);
          if (beginCount === 2) return Response.json({}, { status: 502 });

          return Response.json(
            { reason: "authorization_conflict" },
            { status: 409 },
          );
        }
        if (path === "browser/status")
          return Response.json(
            approved
              ? {
                  state: "approved",
                  decisionWitness: randomBytes(32).toString("base64url"),
                }
              : { state: "pending", pollIntervalSeconds: 5 },
          );
        if (path === "browser/complete")
          return Response.json(fixture.receipt, { status: 201 });
        throw new Error("Unexpected fixture request");
      });
      await beginConnectorBrowserAuthorization(
        fixture.directory,
        origin,
        loopback,
      );
      const initial = (await readConnectorState(fixture.directory)).enrollment;

      expect(
        await beginConnectorBrowserAuthorization(
          fixture.directory,
          origin,
          manual,
        ),
      ).toEqual({ state: "retry", pollIntervalSeconds: 5 });
      expect(
        (await readConnectorState(fixture.directory)).enrollment,
      ).toMatchObject({ browser: { presentation: loopback } });
      expect(
        await beginConnectorBrowserAuthorization(
          fixture.directory,
          origin,
          manual,
        ),
      ).toEqual({ state: "pending", pollIntervalSeconds: 5 });
      expect((await readConnectorState(fixture.directory)).enrollment).toEqual(
        initial,
      );
      expect(
        fixture.requests
          .filter(({ path }) => path === "browser/begin")
          .map(({ body }) => body.presentation),
      ).toEqual([
        loopback,
        { mode: "manual", previousLaunchGeneration: loopback.launchGeneration },
        { mode: "manual", previousLaunchGeneration: loopback.launchGeneration },
      ]);
      const saved = await readConnectorState(fixture.directory);
      const enrollment = saved.enrollment;

      if (!enrollment || !("kind" in enrollment) || !enrollment.browser)
        throw new Error("Missing pending browser fixture");
      // Builds before this fix stored an unacknowledged replacement in the accepted field.
      await saveConnectorState(fixture.directory, {
        ...saved,
        enrollment: {
          ...enrollment,
          browser: {
            ...enrollment.browser,
            presentation: {
              mode: "manual",
              previousLaunchGeneration: loopback.launchGeneration,
            },
            presentationPending: true,
          },
        },
      });
      expect(
        await beginConnectorBrowserAuthorization(
          fixture.directory,
          origin,
          manual,
        ),
      ).toEqual({ state: "pending", pollIntervalSeconds: 5 });
      approved = true;
      expect(
        await advanceConnectorBrowserAuthorization(fixture.directory, origin),
      ).toEqual({ state: "enrolled", credential: fixture.receipt });
      expect(
        (await readConnectorState(fixture.directory)).enrollment?.publicKey ===
          initial?.publicKey,
      ).toBe(true);
    } finally {
      await fixture.close();
    }
  },
);

it(
  "IT-EDGE-HBA-07 restarts an uncertain cancellation without issuing another begin",
  { skip: process.platform === "win32" },
  async () => {
    const fixture = await browserConnectorFixture();
    let cancellations = 0;

    try {
      fixture.intercept((path) => {
        if (path === "browser/begin") return fixture.presentation(false);
        if (path === "browser/cancel") {
          cancellations++;

          return cancellations === 1
            ? Response.json(
                {},
                { status: 503, headers: { "Retry-After": "000120" } },
              )
            : Response.json({ state: "policy_invalid" });
        }
        throw new Error("Unexpected fixture request");
      });
      await beginConnectorBrowserAuthorization(
        fixture.directory,
        origin,
        manual,
      );
      expect(
        await cancelConnectorBrowserAuthorization(fixture.directory, origin),
      ).toEqual({ state: "retry", pollIntervalSeconds: 60 });
      expect(
        (await readConnectorState(fixture.directory)).enrollment,
      ).toMatchObject({ browser: { cancelRequested: true } });
      expect(
        await beginConnectorBrowserAuthorization(
          fixture.directory,
          origin,
          manual,
        ),
      ).toEqual({
        state: "terminal",
        reason: "personal_registration_disabled",
      });
      expect(
        (await readConnectorState(fixture.directory)).enrollment,
      ).toBeUndefined();
      expect(
        fixture.requests.filter(({ path }) => path === "browser/begin"),
      ).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  },
);

it(
  "allows a fresh enrollment after Web settles a retired authorization",
  { skip: process.platform === "win32" },
  async () => {
    const fixture = await browserConnectorFixture();
    let retired = false;
    let begins = 0;

    try {
      fixture.intercept((path) => {
        if (path === "browser/begin" && (++begins === 1 || retired))
          return fixture.presentation(false);
        if (path.startsWith("browser/") && !retired)
          return Response.json(
            { reason: "authorization_conflict" },
            { status: 409 },
          );
        if (path === "browser/status")
          return Response.json({
            state: "terminal",
            reason: "authorization_expired",
          });
        throw new Error("Unexpected fixture request");
      });
      await beginConnectorBrowserAuthorization(
        fixture.directory,
        origin,
        manual,
      );
      const original = (await readConnectorState(fixture.directory)).enrollment;

      await expect(
        beginConnectorBrowserAuthorization(fixture.directory, origin, manual),
      ).rejects.toThrow("authorization_conflict");
      expect((await readConnectorState(fixture.directory)).enrollment).toEqual(
        original,
      );
      retired = true;
      expect(
        await beginConnectorBrowserAuthorization(
          fixture.directory,
          origin,
          manual,
        ),
      ).toEqual({ state: "terminal", reason: "authorization_expired" });
      expect(
        (await readConnectorState(fixture.directory)).enrollment,
      ).toBeUndefined();
      expect(
        await beginConnectorBrowserAuthorization(
          fixture.directory,
          origin,
          manual,
        ),
      ).toMatchObject({ state: "present" });
      expect(
        (await readConnectorState(fixture.directory)).enrollment?.attemptId,
      ).not.toBe(original?.attemptId);
    } finally {
      await fixture.close();
    }
  },
);

it(
  "IT-HBA-07 retains a protected pending browser identity across reads and prevents malformed replacement",
  {
    skip: process.platform === "win32",
  },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "maister-browser-state-"));
    const path = join(directory, "state.json");
    const state = {
      version: 1,
      slots: 1,
      paused: false,
      enrollment: {
        kind: "browser",
        origin: "https://fixture.example.test",
        instanceId: randomUUID(),
        attemptId: randomUUID(),
        hostKey: "fixture-host",
        storeId: randomUUID(),
        ...generateEnrollmentKey(),
        browser: {
          discoveryAt: new Date().toISOString(),
          policyRevision: "1",
          protocolVersion: 1,
          label: "Fixture computer",
          platform: "darwin",
          arch: "arm64",
          presentation: { mode: "manual", previousLaunchGeneration: null },
          cancelRequested: true,
        },
      },
    } as const;

    try {
      await saveConnectorState(directory, state);
      const first = await readFile(path, "utf8");

      expect(first.includes("invitationDigest")).toBe(false);
      expect(first.includes("userCode")).toBe(false);
      expect(Buffer.byteLength(first)).toBeLessThanOrEqual(4096);
      expect((await stat(path)).mode & 0o077).toBe(0);
      const resumed = await readConnectorState(directory);

      expect(resumed.enrollment?.attemptId).toBe(state.enrollment.attemptId);
      expect(
        resumed.enrollment?.privateKey === state.enrollment.privateKey,
      ).toBe(true);
      expect(await readFile(path, "utf8")).toBe(first);

      await expect(
        saveConnectorState(directory, {
          ...state,
          enrollment: { ...state.enrollment, browser: undefined },
        }),
      ).rejects.toThrow("invalid connector state");
      expect(await readFile(path, "utf8")).toBe(first);
      await writeFile(path, " ".repeat(4097));
      await expect(readConnectorState(directory)).rejects.toThrow(
        "owner-only regular file",
      );
      expect((await stat(path)).size).toBe(4097);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["cancelled", "committed"] as const)(
  "IT-EDGE-HBA-01 settles an unacknowledged begin after a policy change as %s",
  async (outcome) => {
    const fixture = await browserConnectorFixture();
    let sent = false;

    try {
      fixture.intercept((path, body) => {
        if (path === "browser/begin") {
          if (sent)
            return Response.json(
              { reason: "personal_registration_disabled" },
              { status: 403 },
            );
          sent = true;
          throw new TypeError(
            "fixture connection lost before Web received begin",
          );
        }
        if (path === "browser/status")
          return Response.json(
            { reason: "authorization_conflict" },
            { status: 409 },
          );
        if (path === "browser/cancel" && body.authorizationId === null)
          return Response.json(
            outcome === "committed" ? fixture.receipt : { state: "cancelled" },
          );
        throw new Error("Unexpected fixture operation");
      });
      expect(
        await beginConnectorBrowserAuthorization(
          fixture.directory,
          origin,
          manual,
        ),
      ).toMatchObject({ state: "retry" });
      const saved = await readConnectorState(fixture.directory);

      expect(
        await beginConnectorBrowserAuthorization(
          fixture.directory,
          origin,
          manual,
        ),
      ).toEqual(
        outcome === "committed"
          ? { state: "enrolled", credential: fixture.receipt }
          : { state: "terminal", reason: "personal_registration_disabled" },
      );
      expect(fixture.requests.at(-1)?.body.attemptId).toBe(
        saved.enrollment?.attemptId,
      );
      expect(fixture.requests.at(-1)?.path).toBe("browser/cancel");
      const { enrollment } = await readConnectorState(fixture.directory);

      if (outcome === "committed")
        expect(enrollment).toMatchObject({
          attemptId: saved.enrollment?.attemptId,
          credential: fixture.receipt,
        });
      else expect(enrollment).toBeUndefined();
    } finally {
      await fixture.close();
    }
  },
);
