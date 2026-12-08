import type { Db } from "../db";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { advanceAddressedWorkspaceAdmission } from "../workspace-dispatch";

const mocks = vi.hoisted(() => ({
  defaultTransport: vi.fn(() => ({ kind: "test-transport" })),
  recoverWorkspaceInputCaptures: vi.fn(async () => undefined),
  recoverWorkspacePreflight: vi.fn(async () => undefined),
  recoverWorkspacePreparation: vi.fn(async () => true),
}));

vi.mock("../default-transport", () => ({
  defaultTransport: mocks.defaultTransport,
}));

vi.mock("../workspace-input-recovery", () => ({
  recoverWorkspaceInputCaptures: mocks.recoverWorkspaceInputCaptures,
  recoverWorkspacePreflight: mocks.recoverWorkspacePreflight,
}));

vi.mock("../workspace-prepare-delivery", () => ({
  recoverWorkspacePreparation: mocks.recoverWorkspacePreparation,
}));

function makeSelectDb(results: readonly unknown[][]): Db {
  let index = 0;
  const next = () => Promise.resolve(results[index++] ?? []);

  return {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(next),
          })),
        })),
        where: vi.fn(() => ({
          orderBy: vi.fn(() => ({
            limit: vi.fn(next),
          })),
        })),
      })),
    })),
  } as unknown as Db;
}

describe("advanceAddressedWorkspaceAdmission", () => {
  beforeEach(() => {
    mocks.defaultTransport.mockClear();
    mocks.recoverWorkspaceInputCaptures
      .mockReset()
      .mockResolvedValue(undefined);
    mocks.recoverWorkspacePreflight.mockReset().mockResolvedValue(undefined);
    mocks.recoverWorkspacePreparation.mockReset().mockResolvedValue(true);
  });

  it("dispatches a queued workspace.prepare without running input-capture or preflight scans", async () => {
    const prepareCommand = {
      id: "cmd-prepare",
      runId: "run-1",
      kind: "workspace.prepare",
      state: "queued",
      attempts: 0,
    };
    const db = makeSelectDb([[], [prepareCommand]]);

    await advanceAddressedWorkspaceAdmission(db, "run-1");

    expect(mocks.recoverWorkspacePreparation).toHaveBeenCalledTimes(1);
    expect(mocks.recoverWorkspacePreparation).toHaveBeenCalledWith(
      db,
      prepareCommand,
      { kind: "test-transport" },
      expect.any(Date),
    );
    expect(mocks.recoverWorkspaceInputCaptures).not.toHaveBeenCalled();
    expect(mocks.recoverWorkspacePreflight).not.toHaveBeenCalled();
  });

  it("still refuses before dispatch when a prior preparation command failed", async () => {
    const db = makeSelectDb([[{ id: "cmd-failed" }]]);

    await expect(
      advanceAddressedWorkspaceAdmission(db, "run-1"),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: {
        reason: "workspace_preparation_refused",
        commandId: "cmd-failed",
      },
    });
    expect(mocks.recoverWorkspacePreparation).not.toHaveBeenCalled();
    expect(mocks.recoverWorkspaceInputCaptures).not.toHaveBeenCalled();
    expect(mocks.recoverWorkspacePreflight).not.toHaveBeenCalled();
  });

  it("falls through to input-capture, preflight, and follow-up command dispatch when no prepare is queued", async () => {
    const materializeCommand = {
      id: "cmd-materialize",
      runId: "run-1",
      kind: "workspace.materialize",
      state: "queued",
      attempts: 0,
    };
    const db = makeSelectDb([[], [], [materializeCommand]]);

    await advanceAddressedWorkspaceAdmission(db, "run-1");

    expect(mocks.recoverWorkspaceInputCaptures).toHaveBeenCalledTimes(1);
    expect(mocks.recoverWorkspacePreflight).toHaveBeenCalledTimes(1);
    expect(mocks.recoverWorkspacePreparation).toHaveBeenCalledTimes(1);
    expect(mocks.recoverWorkspacePreparation).toHaveBeenCalledWith(
      db,
      materializeCommand,
      { kind: "test-transport" },
      expect.any(Date),
    );
  });
});
