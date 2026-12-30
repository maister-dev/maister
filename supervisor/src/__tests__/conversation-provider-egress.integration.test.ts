import { once } from "node:events";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";
import { startConversationProxy } from "../../native/maister-conversation-proxy.cjs";
import { conversationProviderCatalogue } from "../conversation-provider-egress";
import { resolveHostEgressDestination } from "../host-egress-destination";
import { egressInput } from "./_fixtures/host-egress";

const provider = "api.anthropic.com:443";

it("binds the admitted conversation destination to one public provider without a service, alias or local remap", async () => {
  const {
    owner: { intent },
  } = egressInput(new AbortController().signal, 8443);
  const policy = {
    ...intent.policy,
    limits: { ...intent.policy.limits, timeoutMs: 300_000 },
    workspace: "none" as const,
    destinationIds: ["anthropic-api"],
    serviceIds: [],
  };
  const approved = parseIsolationIntent({
    ...intent,
    policy,
    policyDigest: isolationPolicyDigest(policy),
  });
  const catalogue = conversationProviderCatalogue(approved);
  const request = {
    policy,
    catalogue,
    authority: provider,
    resolve: async () => ["8.8.8.8"],
  };
  const refusal = { details: { reason: "isolation_unavailable" } };

  await expect(resolveHostEgressDestination(request)).resolves.toMatchObject({
    kind: "destination",
    destinationId: "anthropic-api",
    address: "8.8.8.8",
    port: 443,
  });
  await expect(
    resolveHostEgressDestination({
      ...request,
      authority: "remapped.example:443",
    }),
  ).rejects.toMatchObject(refusal);
  await expect(
    resolveHostEgressDestination({
      ...request,
      resolve: async () => ["8.8.8.8", "127.0.0.1"],
    }),
  ).rejects.toMatchObject(refusal);
  for (const denied of [
    { ...policy, limits: { ...policy.limits, timeoutMs: 300_001 } },
    { ...policy, destinationIds: [] },
    { ...policy, destinationIds: ["another", "anthropic-api"] },
    { ...policy, serviceIds: ["loopback"] },
    { ...policy, network: "public" as const, destinationIds: [] },
  ]) {
    const invalid = parseIsolationIntent({
      ...intent,
      policy: denied,
      policyDigest: isolationPolicyDigest(denied),
    });
    expect(() => conversationProviderCatalogue(invalid)).toThrowError(
      expect.objectContaining({
        code: "PRECONDITION",
        details: { ...refusal.details, field: "conversation_provider" },
      }),
    );
  }
});

it("the namespace proxy forwards only a canonical provider CONNECT to its private socket and closes every tunnel", async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "pac-"));
  const path = join(directory, "e.sock");
  const seen: string[] = [];
  const server = createServer((client) => {
    client.on("data", (bytes: Buffer) => {
      seen.push(bytes.toString("ascii"));
      if (seen.join("").endsWith("probe")) client.write("ok");
    });
  });
  onTestFinished(async () => {
    if (server.listening)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(path);
  await once(server, "listening");
  await chmod(path, 0o666);
  await expect(startConversationProxy(path)).rejects.toThrow();
  await chmod(path, 0o600);
  const proxy = await startConversationProxy(path);
  onTestFinished(proxy.close);
  const address = new URL(proxy.url);

  expect(address.hostname).toBe("127.0.0.1");
  const connect = () =>
    createConnection({ host: address.hostname, port: Number(address.port) });
  for (const request of [
    "CONNECT remapped.example:443 HTTP/1.1\r\nHost: remapped.example:443",
    "CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: remapped.example:443",
    "GET http://api.anthropic.com/v1/messages HTTP/1.1\r\nHost: api.anthropic.com",
  ]) {
    const client = connect();
    client.write(request + "\r\n\r\n");
    client.resume();
    await once(client, "close");
  }
  expect(seen).toEqual([]);
  const client = connect();
  const canonical = "CONNECT " + provider + " HTTP/1.1\r\nHost: " + provider;

  client.write(canonical + "\r\nProxy-Connection: keep-alive\r\n\r\nprobe");
  const [response] = await once(client, "data");
  expect(response.toString()).toBe("ok");
  expect(seen.join("")).toBe(canonical + "\r\n\r\nprobe");
  const closed = once(client, "close");
  await proxy.close();
  await closed;
  await expect(once(connect(), "connect")).rejects.toMatchObject({
    code: "ECONNREFUSED",
  });
});
