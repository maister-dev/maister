import type { ScratchDetail } from "@/lib/scratch-runs/dialog";

import { describe, expect, it, vi } from "vitest";

import {
  SCRATCH_ERROR_REASON_KEYS,
  attachmentSummary,
  canCompose,
  canRecover,
  canSend,
  canSendWhileBusy,
  errorText,
  hasScratchFileReference,
  lifecycleActionsForScratchDetail,
  pendingStartupStage,
  queuedMessageUnsendable,
  recoverErrorText,
  requestUuid,
  stableScratchFilesFingerprint,
} from "@/lib/scratch-runs/dialog";
import enMessages from "@/messages/en.json";
import ruMessages from "@/messages/ru.json";

function detail(over: {
  runStatus?: ScratchDetail["run"]["status"];
  dialogStatus?: ScratchDetail["scratch"]["dialogStatus"];
  preCreateStage?: ScratchDetail["scratch"]["preCreateStage"];
  workspace?: ScratchDetail["workspace"];
}): ScratchDetail {
  return {
    run: {
      id: "run-1",
      projectId: "project-1",
      projectSlug: "project",
      capabilityAgent: "claude",
      runnerSnapshot: { capabilityAgent: "claude" },
      status: over.runStatus ?? "Running",
      currentStepId: null,
      startedAt: "2026-06-16T09:00:00.000Z",
      endedAt: null,
      createdByDisplayName: "Owner",
    },
    scratch: {
      name: "demo",
      workMode: "auto",
      reasoningEffort: "high",
      planMode: "off",
      linkedIssueUrl: null,
      baseBranch: "main",
      baseCommit: "abc1234",
      targetBranch: null,
      dialogStatus: over.dialogStatus ?? "Running",
      ...(over.preCreateStage !== undefined
        ? { preCreateStage: over.preCreateStage }
        : {}),
      errorCode: null,
      errorMessage: null,
    },
    workspace:
      over.workspace === undefined
        ? { branch: "scratch/demo", removedAt: null }
        : over.workspace,
    messages: [],
    attachments: [],
    pendingHitl: null,
    terminalCause: null,
    capabilityProfile: null,
  };
}

describe("scratch dialog status helpers", () => {
  it("canSend only for WaitingForUser", () => {
    expect(canSend("WaitingForUser")).toBe(true);
    expect(canSend("Running")).toBe(false);
    expect(canSend("Crashed")).toBe(false);
  });

  it("canSendWhileBusy only while the agent runs a turn (ADR-182)", () => {
    expect(canSendWhileBusy("Running")).toBe(true);
    expect(canSendWhileBusy("Starting")).toBe(false);
    expect(canSendWhileBusy("WaitingForUser")).toBe(false);
    expect(canSendWhileBusy("NeedsInput")).toBe(false);
    expect(canSendWhileBusy("Crashed")).toBe(false);
  });

  it("canRecover only when the dialog AND the run are Crashed (ADR-175 2026-09-26)", () => {
    expect(canRecover("Crashed", "Crashed")).toBe(true);
    expect(canRecover("WaitingForUser", "Running")).toBe(false);
    // A budget stop keeps a Crashed dialog under a Failed run — not recoverable.
    expect(canRecover("Crashed", "Failed")).toBe(false);
    expect(canRecover("Crashed", undefined)).toBe(false);
  });

  it("canCompose for WaitingForUser, or a Crashed dialog on a Crashed run", () => {
    expect(canCompose("WaitingForUser", "Running")).toBe(true);
    expect(canCompose("Crashed", "Crashed")).toBe(true);
    expect(canCompose("Crashed", "Failed")).toBe(false);
    expect(canCompose("Running", "Running")).toBe(false);
    expect(canCompose("Done", "Done")).toBe(false);
  });

  it("a queued row is unsendable once the dialog ended or the run Failed", () => {
    expect(queuedMessageUnsendable("Review", "Review")).toBe(true);
    expect(queuedMessageUnsendable("Done", "Done")).toBe(true);
    expect(queuedMessageUnsendable("Abandoned", "Abandoned")).toBe(true);
    expect(queuedMessageUnsendable("Crashed", "Failed")).toBe(true);
    // Recover sends a crashed run's queue first — still "Queued".
    expect(queuedMessageUnsendable("Crashed", "Crashed")).toBe(false);
    expect(queuedMessageUnsendable("WaitingForUser", "Running")).toBe(false);
    expect(queuedMessageUnsendable("Running", "Running")).toBe(false);
  });
});

describe("recoverErrorText", () => {
  it("names the refusal by the run status the route observed", () => {
    const refusal = (status: string, next?: string) => ({
      code: "CONFLICT",
      details: { reason: "scratch_not_recoverable", status, next },
    });

    expect(recoverErrorText(refusal("Failed"))).toBe("recoverRefused.Failed");
    expect(recoverErrorText(refusal("NeedsInputIdle", "respond"))).toBe(
      "recoverRefused.NeedsInputIdle",
    );
    expect(recoverErrorText(refusal("Running"))).toBe("recoverRefused.Live");
    expect(recoverErrorText(refusal("NeedsInput"))).toBe("recoverRefused.Live");
  });

  it("delegates allowlisted reasons to errorText and falls back to generic copy for unknown reasons", () => {
    expect(recoverErrorText(null)).toBe("errorGeneric");
    expect(
      recoverErrorText({ code: "CONFLICT", details: { reason: "busy" } }),
    ).toBe("errors.busy");
    expect(
      recoverErrorText({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "host_unavailable" },
      }),
    ).toBe("errors.host_unavailable");
    expect(
      recoverErrorText({
        code: "CONFLICT",
        details: { reason: "unsafe_to_retry" },
      }),
    ).toBe("errors.unsafe_to_retry");
    expect(
      recoverErrorText({
        code: "UNAUTHORIZED",
        details: { reason: "sender_grant_revoked" },
      }),
    ).toBe("errors.sender_grant_revoked");
    expect(
      recoverErrorText({
        code: "PRECONDITION",
        details: { reason: "scratch_not_recoverable", status: "Failed" },
      }),
    ).toBe("errorGeneric");
    expect(
      recoverErrorText({
        code: "CONFLICT",
        details: { reason: "unrecognized_reason" },
      }),
    ).toBe("errorGeneric");
  });
});

describe("errorText", () => {
  it("returns a localized fallback key when payload is null", () => {
    expect(errorText(null)).toBe("errorGeneric");
  });

  it("does not surface server messages or codes", () => {
    expect(errorText({ message: "boom" })).toBe("errorGeneric");
    expect(errorText({ code: "PRECONDITION" })).toBe("errorGeneric");
  });

  it("maps every SCRATCH_ERROR_REASON_KEYS entry to an exact localized EN/RU key", () => {
    const expected: Record<string, string> = {
      workspace_protocol_unsupported: "errors.workspace_protocol_unsupported",
      multi_window_upload_unsupported: "errors.multi_window_upload_unsupported",
      workspace_file_ref_unsupported: "errors.workspace_protocol_unsupported",
      data_plane_unsupported: "errors.data_plane_unsupported",
      runner_unqualified: "errors.runner_unqualified",
      launch_runner_readiness_required: "errors.runner_unqualified",
      file_limit_exceeded: "errors.file_limit_exceeded",
      payload_too_large: "errors.payload_too_large",
      json_body_too_large: "errors.payload_too_large",
      knowledge_body_too_large: "errors.payload_too_large",
      invalid_media: "errors.invalid_media",
      decoder_busy: "errors.decoder_busy",
      invalid_file_reference: "errors.invalid_file_reference",
      transfer_interrupted: "errors.transfer_interrupted",
      pending_recovery: "errors.pending_recovery",
      addressed_stop_pending: "errors.addressed_stop_pending",
      unsafe_to_retry: "errors.unsafe_to_retry",
      workspace_input_changed: "errors.workspace_input_changed",
      launch_workspace_changed: "errors.launch_workspace_changed",
      request_id_conflict: "errors.request_id_conflict",
      launch_key_conflict: "errors.launch_key_conflict",
      capacity_exhausted: "errors.capacity_exhausted",
      launch_execution_host_capacity: "errors.capacity_exhausted",
      host_pressured: "errors.host_pressured",
      host_unavailable: "errors.host_unavailable",
      launch_execution_host_unavailable: "errors.host_unavailable",
      launch_execution_host_draining: "errors.host_unavailable",
      project_binding_required: "errors.host_unavailable",
      facade_web_unreachable: "errors.host_unavailable",
      evidence_stale_or_missing: "errors.evidence_stale_or_missing",
      outbound_lease_inactive: "errors.outbound_lease_inactive",
      host_ineligible: "errors.host_ineligible",
      invalid_placement: "errors.invalid_placement",
      launch_interactive_origin_required:
        "errors.launch_interactive_origin_required",
      context_exhausted: "errors.context_exhausted",
      busy: "errors.busy",
      validation_error: "errors.validation_error",
      answer_media_delivery_unavailable:
        "errors.answer_media_delivery_unavailable",
      sender_grant_revoked: "errors.sender_grant_revoked",
      run_unavailable: "errors.run_unavailable",
      linked_task_requires_project_visibility:
        "errors.linked_task_requires_project_visibility",
      private_scratch_managed_branch: "errors.private_scratch_managed_branch",
      project_git_source_unavailable: "errors.project_git_source_unavailable",
      pre_create_deadline_exceeded: "errors.pre_create_deadline_exceeded",
    };

    expect(Object.keys(SCRATCH_ERROR_REASON_KEYS)).toHaveLength(44);
    expect(SCRATCH_ERROR_REASON_KEYS).toEqual(expected);

    const enErrors = enMessages.scratch.errors as Record<string, string>;
    const ruErrors = ruMessages.scratch.errors as Record<string, string>;

    for (const [reason, targetKey] of Object.entries(expected)) {
      expect(errorText({ code: "CONFLICT", details: { reason } })).toBe(
        targetKey,
      );
      expect(errorText({ reason })).toBe(targetKey);
      expect(targetKey.startsWith("errors.")).toBe(true);
      const leaf = targetKey.slice("errors.".length);

      expect(Object.hasOwn(enErrors, leaf)).toBe(true);
      expect(enErrors[leaf]?.trim().length).toBeGreaterThan(0);
      expect(Object.hasOwn(ruErrors, leaf)).toBe(true);
      expect(ruErrors[leaf]?.trim().length).toBeGreaterThan(0);
    }
  });

  it("falls back to errorGeneric for prototype keys and unknown reasons", () => {
    for (const reason of [
      "toString",
      "__proto__",
      "constructor",
      "hasOwnProperty",
      "valueOf",
      "completely_unknown_reason",
      "",
    ]) {
      expect(errorText({ details: { reason } })).toBe("errorGeneric");
      expect(errorText({ reason })).toBe("errorGeneric");
    }
  });
});

describe("requestUuid", () => {
  it("falls back to crypto.getRandomValues RFC 4122 v4 UUID when randomUUID is unavailable", () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
    const getRandomValuesSpy = vi
      .spyOn(globalThis.crypto, "getRandomValues")
      .mockImplementation((arr) => {
        if (arr instanceof Uint8Array) {
          for (let i = 0; i < arr.length; i += 1) arr[i] = i;
        }

        return arr;
      });

    Object.defineProperty(globalThis.crypto, "randomUUID", {
      value: undefined,
      configurable: true,
    });
    try {
      const id = requestUuid();

      expect(getRandomValuesSpy).toHaveBeenCalledOnce();
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(id).toBe("00010203-0405-4607-8809-0a0b0c0d0e0f");
    } finally {
      getRandomValuesSpy.mockRestore();
      if (desc) {
        Object.defineProperty(globalThis.crypto, "randomUUID", desc);
      } else {
        delete (globalThis.crypto as { randomUUID?: unknown }).randomUUID;
      }
    }
  });
});

describe("pendingStartupStage", () => {
  it("maps pre-create stages and blocked startup with or without errorCode", () => {
    expect(
      pendingStartupStage({
        runStatus: "Pending",
        dialogStatus: "Starting",
        preCreateStage: "pending_workspace",
      }),
    ).toBe("preparing_workspace");
    expect(
      pendingStartupStage({
        runStatus: "Pending",
        dialogStatus: "Starting",
        preCreateStage: "pending_inputs",
      }),
    ).toBe("publishing_attachments");
    expect(
      pendingStartupStage({
        runStatus: "Pending",
        dialogStatus: "Starting",
        preCreateStage: "ready_for_create",
      }),
    ).toBe("waiting_for_slot");
    expect(
      pendingStartupStage({
        runStatus: "Pending",
        dialogStatus: "Starting",
        preCreateStage: "claimed_for_create",
      }),
    ).toBe("waiting_for_slot");
    expect(
      pendingStartupStage({
        runStatus: "Pending",
        dialogStatus: "Starting",
        preCreateStage: "blocked",
        errorCode: null,
      }),
    ).toBe("blocked");
    expect(
      pendingStartupStage({
        runStatus: "Pending",
        dialogStatus: "Starting",
        preCreateStage: "pending_inputs",
        errorCode: "EXECUTOR_UNAVAILABLE",
      }),
    ).toBe("blocked");
    expect(
      pendingStartupStage({
        runStatus: "Pending",
        dialogStatus: "Starting",
        preCreateStage: "create_issued",
        errorCode: null,
      }),
    ).toBe("starting_session");
    expect(
      pendingStartupStage({
        runStatus: "Running",
        dialogStatus: "Starting",
        preCreateStage: null,
      }),
    ).toBe("starting_session");
  });

  it("returns null for terminal and non-Starting dialog statuses across all preCreateStage values", () => {
    const allPreCreateStages = [
      null,
      "pending_workspace",
      "pending_inputs",
      "ready_for_create",
      "claimed_for_create",
      "create_issued",
      "blocked",
    ] as const;

    for (const dialogStatus of [
      "Review",
      "Crashed",
      "Done",
      "Abandoned",
    ] as const) {
      for (const preCreateStage of allPreCreateStages) {
        expect(
          pendingStartupStage({
            runStatus: dialogStatus,
            dialogStatus,
            preCreateStage,
            errorCode: preCreateStage === "blocked" ? "PRECONDITION" : null,
          }),
        ).toBeNull();
      }
    }
    for (const dialogStatus of [
      "WaitingForUser",
      "Running",
      "NeedsInput",
    ] as const) {
      for (const preCreateStage of allPreCreateStages) {
        expect(
          pendingStartupStage({
            runStatus: "Running",
            dialogStatus,
            preCreateStage,
          }),
        ).toBeNull();
      }
    }
    for (const terminalRunStatus of [
      "Failed",
      "Crashed",
      "Done",
      "Abandoned",
    ] as const) {
      for (const preCreateStage of allPreCreateStages) {
        expect(
          pendingStartupStage({
            runStatus: terminalRunStatus,
            dialogStatus: "Starting",
            preCreateStage,
          }),
        ).toBeNull();
      }
    }
  });
});

describe("hasScratchFileReference", () => {
  it("returns true only for non-blank file_path entries", () => {
    expect(hasScratchFileReference(null)).toBe(false);
    expect(hasScratchFileReference(undefined)).toBe(false);
    expect(hasScratchFileReference([])).toBe(false);
    expect(hasScratchFileReference([null, { kind: "text_note", value: "a" }])).toBe(
      false,
    );
    expect(
      hasScratchFileReference([{ kind: "issue_url", value: "https://x/1" }]),
    ).toBe(false);
    expect(
      hasScratchFileReference([{ kind: "file_path", value: "   " }]),
    ).toBe(false);
    expect(
      hasScratchFileReference([{ kind: "file_path", value: 123 }]),
    ).toBe(false);
    expect(
      hasScratchFileReference([
        { kind: "text_note", value: "note" },
        { kind: "file_path", value: " src/index.ts " },
      ]),
    ).toBe(true);
  });
});

describe("stableScratchFilesFingerprint", () => {
  it("is deterministic, order-sensitive, and immune to delimiter collisions", () => {
    expect(stableScratchFilesFingerprint([])).toBe("");

    const a = new File(["ab"], "a.txt", { type: "text/plain", lastModified: 10 });
    const b = new File(["cd"], "b.txt", { type: "text/plain", lastModified: 20 });

    expect(stableScratchFilesFingerprint([a, b])).toBe(
      stableScratchFilesFingerprint([a, b]),
    );
    expect(stableScratchFilesFingerprint([a, b])).not.toBe(
      stableScratchFilesFingerprint([b, a]),
    );

    // Delimiters like `:`, `|`, `,`, `"` in name/type cannot collide across fields or items.
    const f1 = new File(["x"], "a:1:b", { type: "c", lastModified: 5 });
    const f2 = new File(["x"], "a", { type: "1:b:c", lastModified: 5 });
    const f3 = new File(["x"], "a|b", { type: "text/plain", lastModified: 1 });
    const f4 = new File(["x"], "a", { type: "text/plain", lastModified: 1 });
    const f5 = new File(["x"], "b", { type: "text/plain", lastModified: 1 });
    const f6 = new File(["x"], 'a",1,"', { type: "b", lastModified: 2 });
    const f7 = new File(["x"], "a", { type: '",1,"b', lastModified: 2 });

    expect(stableScratchFilesFingerprint([f1])).not.toBe(
      stableScratchFilesFingerprint([f2]),
    );
    expect(stableScratchFilesFingerprint([f3])).not.toBe(
      stableScratchFilesFingerprint([f4, f5]),
    );
    expect(stableScratchFilesFingerprint([f6])).not.toBe(
      stableScratchFilesFingerprint([f7]),
    );
  });
});

describe("attachmentSummary", () => {
  it("formats an uploaded file with a short hash", () => {
    expect(
      attachmentSummary({
        id: "a1",
        runId: "run-1",
        messageId: null,
        kind: "uploaded_file",
        label: null,
        value: "ref",
        fileName: "notes.txt",
        mimeType: "text/plain",
        byteSize: 12,
        sha256: "deadbeefcafebabe",
        artifactRef: "ref",
      }),
    ).toBe("notes.txt · text/plain · 12 bytes · deadbeefca");
  });

  it("formats a labelled attachment as label: value", () => {
    expect(
      attachmentSummary({
        id: "a2",
        runId: "run-1",
        messageId: null,
        kind: "issue_url",
        label: "Issue",
        value: "https://example.com/1",
        fileName: null,
        mimeType: null,
        byteSize: null,
        sha256: null,
        artifactRef: null,
      }),
    ).toBe("Issue: https://example.com/1");
  });
});

describe("lifecycleActionsForScratchDetail", () => {
  it("offers only stop while the dialog is live", () => {
    expect(
      lifecycleActionsForScratchDetail(detail({ dialogStatus: "Running" })),
    ).toEqual(["stop"]);
  });

  it("forwards preCreateStage so Stop is hidden during create_issued while Starting", () => {
    expect(
      lifecycleActionsForScratchDetail(
        detail({
          runStatus: "Pending",
          dialogStatus: "Starting",
          preCreateStage: "pending_inputs",
        }),
      ),
    ).toEqual(["stop"]);
    expect(
      lifecycleActionsForScratchDetail(
        detail({
          runStatus: "Pending",
          dialogStatus: "Starting",
          preCreateStage: "create_issued",
        }),
      ),
    ).toEqual([]);
    expect(
      lifecycleActionsForScratchDetail(
        detail({
          runStatus: "Running",
          dialogStatus: "WaitingForUser",
          preCreateStage: "create_issued",
        }),
      ),
    ).toEqual(["stop"]);
  });

  it("offers worktree actions (not stop) for a terminal run with a workspace", () => {
    const actions = lifecycleActionsForScratchDetail(
      detail({ runStatus: "Done", dialogStatus: "Done" }),
    );

    expect(actions).not.toContain("stop");
    expect(actions).toContain("archive");
    expect(actions).toContain("drop");
  });

  // ADR-181 D10: a removed worktree offers exactly the way back.
  it("offers only reattach when the workspace is gone", () => {
    expect(
      lifecycleActionsForScratchDetail(
        detail({
          runStatus: "Done",
          dialogStatus: "Done",
          workspace: {
            branch: "scratch/demo",
            removedAt: "2026-06-16T10:00:00.000Z",
          },
        }),
      ),
    ).toEqual(["reattach"]);
  });
});
