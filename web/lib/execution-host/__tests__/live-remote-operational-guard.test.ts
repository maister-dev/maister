import { describe, expect, it } from "vitest";

import { MaisterError } from "@/lib/errors-core";
import {
  assertLiveRemoteHostNotAmbientLocal,
  resolveLiveRemoteOperationalConfig,
} from "../live-remote-operational-guard";

describe("T44 live-remote-operational fail-closed guard", () => {
  it("fails closed when E2E_LIVE_REMOTE_HOST_ID or project slug is missing or budget is invalid", () => {
    expect(() => resolveLiveRemoteOperationalConfig({})).toThrowError(
      MaisterError,
    );
    expect(() =>
      resolveLiveRemoteOperationalConfig({ E2E_LIVE_REMOTE_HOST_ID: "host-b" }),
    ).toThrowError(/E2E_LIVE_REMOTE_PROJECT_SLUG/);
    expect(() =>
      resolveLiveRemoteOperationalConfig({
        E2E_LIVE_REMOTE_HOST_ID: "host-b",
        E2E_LIVE_REMOTE_PROJECT_SLUG: "disposable-proj",
        E2E_LIVE_MAX_COST_USD: "999",
      }),
    ).toThrowError(/E2E_LIVE_MAX_COST_USD/);
    expect(
      resolveLiveRemoteOperationalConfig({
        E2E_LIVE_REMOTE_HOST_ID: "host-b",
        E2E_LIVE_REMOTE_PROJECT_SLUG: "disposable-proj",
        E2E_LIVE_ADAPTER: "codex",
      }),
    ).toMatchObject({
      remoteHostId: "host-b",
      projectSlug: "disposable-proj",
      adapter: "codex",
      maxCostUsd: 2.0,
    });
  });

  it("refuses ambient local host fallback, missing hosts, unready hosts, and hosts without operationalWorkspace v1", () => {
    const localHost = {
      id: "host-local",
      hostKey: "eh_ambient_local",
      kind: "local_direct",
      readiness: "ready",
      operationalWorkspaceVersion: 1,
    };
    const remoteHost = {
      id: "host-b",
      hostKey: "eh_remote_b",
      kind: "outbound",
      readiness: "ready",
      operationalWorkspaceVersion: 1,
    };

    expect(() =>
      assertLiveRemoteHostNotAmbientLocal(null, "eh_ambient_local"),
    ).toThrowError(/refusing local fallback/);

    expect(() =>
      assertLiveRemoteHostNotAmbientLocal(localHost, "eh_ambient_local"),
    ).toThrowError(/ambient local primary supervisor/);

    expect(() =>
      assertLiveRemoteHostNotAmbientLocal(
        { ...localHost, hostKey: "eh_other_direct" },
        "eh_ambient_local",
      ),
    ).toThrowError(/enrolled outbound supervisor/);

    expect(() =>
      assertLiveRemoteHostNotAmbientLocal(
        { ...remoteHost, readiness: "unavailable" },
        "eh_ambient_local",
      ),
    ).toThrowError(/not ready/);

    expect(() =>
      assertLiveRemoteHostNotAmbientLocal(
        { ...remoteHost, operationalWorkspaceVersion: null },
        "eh_ambient_local",
      ),
    ).toThrowError(/operationalWorkspace v1/);

    expect(
      assertLiveRemoteHostNotAmbientLocal(remoteHost, "eh_ambient_local"),
    ).toEqual(remoteHost);
  });
});
