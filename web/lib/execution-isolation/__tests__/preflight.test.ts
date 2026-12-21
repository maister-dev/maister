import { describe, expect, it, vi } from "vitest";

import {
  assertProtectedCompanionPreflight,
  type ProtectedCompanionInventory,
} from "../preflight";

const reviewedOfflineInventory = {
  dependency_setup: "reviewed_preprovisioned",
  runner_smoke: "current_trusted_evidence",
  git_preparation: "trusted_without_project_code",
  flow_setup: "not_required",
  requirement_probe: "not_required",
  flow_command: "not_required",
  platform_mcp: "disabled",
  selected_mcp: "not_required",
  package_code: "not_required",
} satisfies ProtectedCompanionInventory;

describe("IT-EDGE-ISO-17 protected companion preflight", () => {
  it("refuses a mandatory unqualified setup before any process or host dispatch", () => {
    const runSetup = vi.fn();
    const startAdapter = vi.fn();
    const dispatchHost = vi.fn();

    expect(() => {
      assertProtectedCompanionPreflight({
        ...reviewedOfflineInventory,
        dependency_setup: "required",
      });
      runSetup();
      dispatchHost();
      startAdapter();
    }).toThrow(
      expect.objectContaining({
        code: "PRECONDITION",
        details: {
          reason: "isolation_unavailable",
          companion: "dependency_setup",
        },
      }),
    );
    expect(runSetup).not.toHaveBeenCalled();
    expect(dispatchHost).not.toHaveBeenCalled();
    expect(startAdapter).not.toHaveBeenCalled();
  });

  it.each(["reviewed_preprovisioned", "not_required"] as const)(
    "allows offline dispatch with dependency setup %s and retained readiness",
    (dependency_setup) => {
      const continueOwnedLaunch = vi.fn();

      assertProtectedCompanionPreflight({
        ...reviewedOfflineInventory,
        dependency_setup,
      });
      continueOwnedLaunch();

      expect(continueOwnedLaunch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    "runner_smoke",
    "git_preparation",
    "flow_setup",
    "requirement_probe",
    "flow_command",
    "platform_mcp",
    "selected_mcp",
    "package_code",
  ] as const)(
    "refuses a newly required %s at its effect boundary",
    (companion) => {
      assertProtectedCompanionPreflight(reviewedOfflineInventory);

      expect(() =>
        assertProtectedCompanionPreflight({
          ...reviewedOfflineInventory,
          [companion]: "required",
        }),
      ).toThrow(
        expect.objectContaining({
          code: "PRECONDITION",
          details: { reason: "isolation_unavailable", companion },
        }),
      );
    },
  );

  it("fails closed if inventory is missing, unknown, or has an unrecognized companion", () => {
    const { selected_mcp: _selected, ...partial } = reviewedOfflineInventory;
    const cases = [
      { value: undefined, companion: "inventory" },
      { value: partial, companion: "selected_mcp" },
      {
        value: { ...reviewedOfflineInventory, git_preparation: "unknown" },
        companion: "git_preparation",
      },
      {
        value: { ...reviewedOfflineInventory, undeclared: "not_required" },
        companion: "inventory",
      },
    ] as const;

    for (const { value, companion } of cases) {
      expect(() => assertProtectedCompanionPreflight(value)).toThrow(
        expect.objectContaining({
          code: "PRECONDITION",
          details: { reason: "isolation_unavailable", companion },
        }),
      );
    }
  });
});
