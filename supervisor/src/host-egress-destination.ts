import type { EffectiveIsolationPolicy } from "../../runtime/isolation-access-policy";

import { createHash } from "node:crypto";
import { BlockList, isIP, SocketAddress } from "node:net";

import { z } from "zod";

import {
  IsolationPolicyError,
  parseEffectiveIsolationPolicy,
} from "../../runtime/isolation-access-policy";

import { SupervisorError } from "./types";

function refuse(): never {
  throw new SupervisorError(
    "PRECONDITION",
    "Isolation policy denied the requested destination",
    {
      details: { reason: "isolation_unavailable" },
    },
  );
}

function canonicalAddress(address: string): string | null {
  if (typeof address !== "string" || address.length > 45) return null;
  const family = isIP(address);

  if (!family || address.includes("%")) return null;
  const normalized = new SocketAddress({
    address,
    family: family === 4 ? "ipv4" : "ipv6",
  }).address;

  return normalized.startsWith("::ffff:") ? null : normalized;
}

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

// Admit IPv6 global unicast only. Exclude special-purpose assignments, tunnels
// and documentation networks even when the host supplies an allowlist entry.
const globalV6 = new BlockList();

globalV6.addSubnet("2000::", 3, "ipv6");
const excluded = new BlockList();

for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  excluded.addSubnet(address, prefix, "ipv4");
excluded.addAddress("168.63.129.16", "ipv4"); // Azure WireServer
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  excluded.addSubnet(address, prefix, "ipv6");

function publicAddress(value: string): string {
  const address = canonicalAddress(value) ?? refuse();
  const family = isIP(address) === 6 ? "ipv6" : "ipv4";

  if (
    excluded.check(address, family) ||
    (family === "ipv6" && !globalV6.check(address, family))
  )
    refuse();

  return address;
}

function canonicalAuthority(value: string): string {
  if (typeof value !== "string") refuse();
  const parts = /^([A-Za-z0-9.-]{1,254}):([1-9][0-9]{0,4})$/u.exec(value);

  if (!parts || Number(parts[2]) > 65535) refuse();
  const name = parts[1].toLowerCase().replace(/\.$/u, "");
  const labels = name.split(".");

  if (
    name.length > 253 ||
    labels.length < 2 ||
    !labels.every((label) => dnsLabel.test(label)) ||
    !/^[a-z]/u.test(labels[labels.length - 1])
  )
    refuse();

  return name + ":" + parts[2];
}

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
const authority = z.string().transform(canonicalAuthority);
const port = z.number().int().min(1).max(65535);
const catalogueSchema = z
  .strictObject({
    destinations: z
      .array(z.strictObject({ id, authority }))
      .max(8192)
      .readonly(),
    services: z
      .array(
        z.strictObject({
          id,
          authority,
          address: z.enum(["127.0.0.1", "::1"]),
        }),
      )
      .max(8192)
      .readonly(),
    protectedEndpoints: z
      .array(
        z.strictObject({
          address: z
            .string()
            .transform((value) => canonicalAddress(value) ?? refuse()),
          port,
        }),
      )
      .min(1)
      .max(8192)
      .readonly(),
    protectedAuthorities: z.array(authority).max(8192).readonly(),
    reservedLocalPorts: z.array(port).min(1).max(65535).readonly(),
  })
  .readonly();

export type HostEgressCatalogue = z.infer<typeof catalogueSchema>;
export type PinnedEgressDestination = Readonly<{
  kind: "destination" | "public" | "service";
  destinationId: string;
  address: string;
  port: number;
}>;

type EgressRequest = Readonly<{
  policy: EffectiveIsolationPolicy;
  catalogue: HostEgressCatalogue;
  authority: string;
  resolve: (host: string) => Promise<readonly string[]>;
}>;

function validateCatalogue(value: HostEgressCatalogue): HostEgressCatalogue {
  const parsed = catalogueSchema.safeParse(value);

  if (!parsed.success) refuse();
  const { services, destinations } = parsed.data;
  const entries = [...services, ...destinations];

  if (
    new Set(entries.map((entry) => entry.authority)).size !== entries.length ||
    [services, destinations].some(
      (routes) =>
        new Set(routes.map((entry) => entry.id)).size !== routes.length,
    )
  )
    refuse();

  return parsed.data;
}

function validatedPolicy(
  policy: EffectiveIsolationPolicy,
): EffectiveIsolationPolicy {
  try {
    return parseEffectiveIsolationPolicy(policy);
  } catch (error) {
    if (error instanceof IsolationPolicyError) refuse();
    throw error;
  }
}

async function publicAddresses(
  host: string,
  resolve: EgressRequest["resolve"],
): Promise<readonly string[]> {
  let answers: readonly string[];

  try {
    answers = await resolve(host);
  } catch {
    // Resolver diagnostics may contain private hostnames. Keep the refusal bounded.
    refuse();
  }
  if (!Array.isArray(answers) || !answers.length || answers.length > 64)
    refuse();

  return Array.from(answers, publicAddress);
}

/** Resolve every CONNECT afresh. The host resolver supplies all A and AAAA records. */
export async function resolveHostEgressDestination(
  request: EgressRequest,
): Promise<PinnedEgressDestination> {
  const policy = validatedPolicy(request.policy);

  if (policy.network === "none") refuse();
  const catalogue = validateCatalogue(request.catalogue);
  const requested = canonicalAuthority(request.authority);
  const [host, portText] = requested.split(":");
  const port = Number(portText);

  if (
    catalogue.protectedAuthorities.includes(requested) ||
    host === "metadata.goog" ||
    host.endsWith(".metadata.goog") ||
    /(?:^|\.)(?:local|localhost|internal|home\.arpa)$/u.test(host)
  )
    refuse();

  const protectedAddresses = new Set(
    catalogue.protectedEndpoints
      .filter((endpoint) => endpoint.port === port)
      .map((endpoint) => endpoint.address),
  );

  // Wildcard listeners must be expanded by the host into concrete addresses.
  // A bare wildcard cannot establish that this port belongs to another peer.
  if (protectedAddresses.has("0.0.0.0") || protectedAddresses.has("::"))
    refuse();
  const service = catalogue.services.find(
    (entry) => entry.authority === requested,
  );

  if (service) {
    if (
      !policy.serviceIds.includes(service.id) ||
      catalogue.reservedLocalPorts.includes(port) ||
      protectedAddresses.has(service.address)
    )
      refuse();

    return Object.freeze({
      kind: "service",
      destinationId: service.id,
      address: service.address,
      port,
    });
  }
  // A service alias cannot be reinterpreted as a DNS destination at a different port.
  if (
    host.endsWith(".invalid") ||
    catalogue.services.some((entry) => entry.authority.startsWith(host + ":"))
  )
    refuse();
  const destination = catalogue.destinations.find(
    (entry) => entry.authority === requested,
  );

  if (
    policy.network === "allowlist" &&
    (!destination || !policy.destinationIds.includes(destination.id))
  )
    refuse();
  const answers = await publicAddresses(host, request.resolve);

  if (answers.some((address) => protectedAddresses.has(address))) refuse();

  return Object.freeze({
    kind: destination ? "destination" : "public",
    destinationId:
      destination?.id ?? createHash("sha256").update(requested).digest("hex"),
    address: answers[0],
    port,
  });
}

export function matchesHostEgressPeer(
  pinned: PinnedEgressDestination,
  peer: Readonly<{ remoteAddress?: string; remotePort?: number }>,
): boolean {
  return (
    peer.remotePort === pinned.port &&
    peer.remoteAddress !== undefined &&
    canonicalAddress(peer.remoteAddress) === pinned.address
  );
}
