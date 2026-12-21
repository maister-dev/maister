import { expect, it } from "vitest";

import { parseEffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import {
  matchesHostEgressPeer,
  resolveHostEgressDestination,
} from "../host-egress-destination";

const authority = "api.vendor.example:443";
const catalogue = {
  destinations: [{ id: "provider", authority }],
  services: [
    {
      id: "local",
      authority: "model.maister.invalid:8443",
      address: "127.0.0.1",
    },
  ],
  reservedLocalPorts: [17777],
  protectedEndpoints: [{ address: "8.8.4.4", port: 443 }],
  protectedAuthorities: ["manager.vendor.example:443"],
} as const;
const policy = parseEffectiveIsolationPolicy({
  version: 1,
  workspace: "none",
  network: "allowlist",
  destinationIds: ["provider"],
  serviceIds: ["local"],
  toolIds: [],
  mcpIds: [],
  readOnlyRootIds: [],
  writableRootIds: [],
  hardLimits: [],
  limits: {
    timeoutMs: 60_000,
    memoryBytes: 1_073_741_824,
    processes: 16,
    cpuMillicores: 1_000,
  },
});
const refusal = {
  code: "PRECONDITION",
  details: { reason: "isolation_unavailable" },
};
const publicPolicy = parseEffectiveIsolationPolicy({
  ...policy,
  network: "public",
  destinationIds: [],
});
const local = catalogue.services[0];
const direct = { policy, catalogue, authority };

function recordedLookup(): Readonly<{
  names: readonly string[];
  resolve: (host: string) => Promise<readonly string[]>;
}> {
  const names: string[] = [];

  return {
    names,
    resolve: async (host: string) => {
      names.push(host);

      return ["8.8.8.8"];
    },
  };
}

it("IT-ISO-07 refuses the whole approved destination if even one answer is reserved", async () => {
  const resolve = async (_host: string) => ["8.8.8.8", "169.254.169.254"];
  const decision = resolveHostEgressDestination({
    policy,
    catalogue,
    authority,
    resolve,
  });

  await expect(decision).rejects.toMatchObject(refusal);
});

it("IT-ISO-07 resolves each new CONNECT and pins the peer including the TCP port", async () => {
  const names: string[] = [];
  const resolve = async (host: string) => {
    names.push(host);

    return names.length === 1
      ? ["2606:4700:4700:0:0:0:0:1111", "8.8.8.8"]
      : ["::1"];
  };
  const pinned = await resolveHostEgressDestination({
    ...direct,
    authority: "API.vendor.example.:443",
    resolve,
  });

  expect(pinned).toEqual({
    kind: "destination",
    destinationId: "provider",
    address: "2606:4700:4700::1111",
    port: 443,
  });
  expect(Object.isFrozen(pinned)).toBe(true);
  await expect(
    resolveHostEgressDestination({ ...direct, resolve }),
  ).rejects.toMatchObject(refusal);
  expect(names).toEqual(["api.vendor.example", "api.vendor.example"]);
  const peer = {
    remoteAddress: "2606:4700:4700:0:0:0:0:1111",
    remotePort: 443,
  };

  expect(matchesHostEgressPeer(pinned, peer)).toBe(true);
  expect(matchesHostEgressPeer(pinned, { ...peer, remotePort: 8443 })).toBe(
    false,
  );
  expect(
    matchesHostEgressPeer(pinned, { ...peer, remoteAddress: "8.8.8.8" }),
  ).toBe(false);
  expect(
    matchesHostEgressPeer(pinned, {
      ...peer,
      remoteAddress: "2606:4700:4700::1111%en0",
    }),
  ).toBe(false);
  expect(matchesHostEgressPeer(pinned, {})).toBe(false);
});

it("denies absent grants, wrong ports, new redirect authorities and malformed names before DNS", async () => {
  const { names, resolve } = recordedLookup();
  const none = parseEffectiveIsolationPolicy({
    ...policy,
    network: "none",
    destinationIds: [],
    serviceIds: [],
  });

  for (const override of [
    { policy: none },
    { policy: none, authority: local.authority },
    { policy: { ...none, serviceIds: ["local"] }, authority: local.authority },
    { policy: { ...policy, destinationIds: [] } },
    { authority: "api.vendor.example:8443" },
    { authority: "redirect.vendor.example:443" },
    { authority: "x.api.vendor.example:443" },
  ])
    await expect(
      resolveHostEgressDestination({ ...direct, ...override, resolve }),
    ).rejects.toMatchObject(refusal);
  for (const name of [
    "metadata.goog:443",
    "METADATA.GOOGLE.INTERNAL.:443",
    "a.localhost:80",
    "HOME.ARPA.:443",
    "a.home.arpa:443",
    "manager.vendor.EXAMPLE.:443",
    "api.vendor.example:0",
    "api.vendor.example:65536",
    "api.vendor.example:0443",
    "https://api.vendor.example:443",
    "api.vendor.example:443/path",
    "a@api.vendor.example:443",
    "api..example:443",
    "*.vendor.example:443",
    "a.\u212Aom:443",
    "127.0.0.1:443",
    "0x7f.0x1:80",
    "8.8.8.8:443",
    "[::1]:443",
    "localhost:443",
    "www.vendor.example:443\n",
  ])
    await expect(
      resolveHostEgressDestination({
        ...direct,
        policy: publicPolicy,
        authority: name,
        resolve,
      }),
    ).rejects.toMatchObject(refusal);
  expect(names).toEqual([]);
});

it("allows only an explicitly granted service at its literal loopback endpoint without DNS", async () => {
  const { names, resolve } = recordedLookup();
  const request = { ...direct, authority: local.authority, resolve };

  for (const address of ["127.0.0.1", "::1"] as const) {
    const granted = { ...catalogue, services: [{ ...local, address }] };

    await expect(
      resolveHostEgressDestination({ ...request, catalogue: granted }),
    ).resolves.toEqual({
      kind: "service",
      destinationId: "local",
      address,
      port: 8443,
    });
  }
  for (const override of [
    { policy: { ...publicPolicy, serviceIds: [] } },
    { policy: { ...policy, serviceIds: [] } },
    { policy: publicPolicy, authority: "model.maister.invalid:443" },
    { catalogue: { ...catalogue, reservedLocalPorts: [8443] } },
    ...["127.0.0.1", "0.0.0.0", "::"].map((address) => ({
      catalogue: {
        ...catalogue,
        protectedEndpoints: [{ address, port: 8443 }],
      },
    })),
    {
      catalogue: {
        ...catalogue,
        protectedAuthorities: ["MODEL.maister.invalid.:8443"],
      },
    },
  ])
    await expect(
      resolveHostEgressDestination({ ...request, ...override }),
    ).rejects.toMatchObject(refusal);
  expect(names).toEqual([]);
});

it("refuses ambiguous catalogues, missing exclusions and non-loopback services", async () => {
  const { names, resolve } = recordedLookup();

  for (const override of [
    { reservedLocalPorts: [] },
    { protectedEndpoints: [] },
    { protectedAuthorities: undefined },
    { services: [{ ...local, address: "169.254.169.254" }] },
    { services: [{ ...local, address: "::ffff:127.0.0.1" }] },
    { services: [{ ...local, authority: "API.vendor.example.:443" }] },
    {
      destinations: [
        ...catalogue.destinations,
        { id: "provider", authority: "new.vendor.example:443" },
      ],
    },
    {
      destinations: [
        ...catalogue.destinations,
        { id: "different", authority: "API.vendor.example.:443" },
      ],
    },
  ]) {
    const invalid = {
      ...catalogue,
      ...override,
    } as unknown as typeof catalogue;

    await expect(
      resolveHostEgressDestination({ ...direct, catalogue: invalid, resolve }),
    ).rejects.toMatchObject(refusal);
  }
  expect(names).toEqual([]);
});

it("excludes infrastructure, private and special IPv4/IPv6 answers even in public mode", async () => {
  const request = {
    ...direct,
    policy: publicPolicy,
    authority: "new.vendor.example:8443",
  };
  const resolve = async () => ["8.8.4.4"];
  const pinned = await resolveHostEgressDestination({ ...request, resolve });

  expect(pinned).toEqual({
    kind: "public",
    destinationId: expect.stringMatching(/^[a-f0-9]{64}$/u),
    address: "8.8.4.4",
    port: 8443,
  });
  await expect(
    resolveHostEgressDestination({
      ...request,
      authority: "NEW.VENDOR.EXAMPLE.:8443",
      resolve,
    }),
  ).resolves.toEqual(pinned);
  const other = await resolveHostEgressDestination({
    ...request,
    authority: "another.vendor.example:8443",
    resolve,
  });

  expect(other.destinationId).not.toBe(pinned.destinationId);
  const samePort = { ...request, authority: "new.vendor.example:443" };

  for (const address of [
    "8.8.4.4",
    "0.0.0.0",
    "10.1.2.3",
    "100.100.100.200",
    "127.0.0.1",
    "168.63.129.16",
    "169.254.169.254",
    "172.16.0.1",
    "192.0.0.2",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.1.1",
    "198.19.0.10",
    "198.51.100.1",
    "203.0.113.3",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fe80::1",
    "fe80::1%lo0",
    "fc00::1",
    "fd00:ec2::254",
    "fd20:ce::254",
    "ff02::1",
    "2001::1",
    "2001:db8::1",
    "2002::1",
    "3fff::1",
    "64:ff9b::7f00:1",
    "0:0:0:0:0:ffff:0808:0808",
    "::ffff:127.0.0.1",
    "not-an-address",
  ])
    await expect(
      resolveHostEgressDestination({
        ...samePort,
        resolve: async () => ["8.8.8.8", address],
      }),
      address,
    ).rejects.toMatchObject(refusal);
  for (const answers of [[], Array<string>(65).fill("8.8.8.8")]) {
    await expect(
      resolveHostEgressDestination({
        ...request,
        resolve: async () => answers,
      }),
    ).rejects.toMatchObject(refusal);
  }
  await expect(
    resolveHostEgressDestination({
      ...request,
      resolve: async () => {
        throw new Error("private DNS response");
      },
    }),
  ).rejects.toMatchObject({
    ...refusal,
    message: expect.not.stringContaining("private DNS response"),
  });
});
