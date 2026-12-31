import type { IsolationIntent } from "../../runtime/execution-isolation";
import type { HostEgressCatalogue } from "./host-egress-destination";
import type { HostUnixEgressListener } from "./host-egress-listener";
import type { LinuxPeerVerifier } from "./linux-egress-peer";

import { ADDRCONFIG } from "node:dns";
import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";

import {
  CONVERSATION_PROVIDER_DESTINATION,
  isConversationIsolation,
} from "../../runtime/conversation-session";
import { parseIsolationIntent } from "../../runtime/execution-isolation";
import { captureLinuxPeerVerifier } from "./linux-egress-peer";
import { openLinuxOwnedEgress } from "./linux-owned-egress";
import { SupervisorError } from "./types";

type ConversationProviderInput = Omit<
  Parameters<typeof openLinuxOwnedEgress>[0],
  "catalogue" | "resolve"
>;

const host = "api.anthropic.com";
const verifierPath = fileURLToPath(
  new URL("../native/maister-linux-egress-peer", import.meta.url),
);

function unavailable(): never {
  throw new SupervisorError(
    "PRECONDITION",
    "Conversation provider is unavailable",
    {
      details: {
        reason: "isolation_unavailable",
        field: "conversation_provider",
      },
    },
  );
}

/** The assigned grant can authorize this single origin, never remap it to another endpoint. */
export function conversationProviderCatalogue(
  intent: IsolationIntent,
): HostEgressCatalogue {
  if (!isConversationIsolation(intent)) unavailable();
  const interfaces = Object.values(networkInterfaces()).flatMap(
    (entries) => entries ?? [],
  );
  const protectedEndpoints = interfaces.map(({ address }) => ({
    address,
    port: 443,
  }));

  if (!protectedEndpoints.length) unavailable();
  return {
    destinations: [
      { id: CONVERSATION_PROVIDER_DESTINATION, authority: host + ":443" },
    ],
    services: [],
    protectedEndpoints,
    protectedAuthorities: [],
    reservedLocalPorts: [443],
  };
}

export function captureConversationVerifier(): Promise<LinuxPeerVerifier> {
  return captureLinuxPeerVerifier(verifierPath);
}

/** No host credential, proxy credentials or destination configuration pass through this listener. */
export async function openConversationProviderEgress(
  input: ConversationProviderInput,
): Promise<HostUnixEgressListener> {
  const intent = parseIsolationIntent(input.owner.intent);

  if (
    input.verifier.path !== verifierPath ||
    input.workloadUid !== process.getuid?.()
  )
    unavailable();
  return openLinuxOwnedEgress({
    ...input,
    owner: { executionId: input.owner.executionId, intent },
    catalogue: conversationProviderCatalogue(intent),
    async resolve(requestedHost, signal) {
      if (requestedHost !== host) unavailable();
      signal.throwIfAborted();
      let addresses: readonly { address: string }[];

      try {
        addresses = await lookup(host, { all: true, hints: ADDRCONFIG });
        if (!addresses.length) addresses = await lookup(host, { all: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;

        if (code !== "EAI_ADDRFAMILY" && code !== "ENOTFOUND") throw error;
        addresses = await lookup(host, { all: true });
      }

      signal.throwIfAborted();
      return addresses.map(({ address }) => address);
    },
  });
}
