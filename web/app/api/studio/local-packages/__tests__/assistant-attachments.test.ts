import type { NextRequest } from "next/server";

import { beforeEach, describe, expect, it, vi } from "vitest";

const { launchMock, sendMock, assertLockMock } = vi.hoisted(() => ({
  launchMock: vi.fn(),
  sendMock: vi.fn(),
  assertLockMock: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireGlobalRole: async () => ({ id: "user-1", role: "member" }),
  };
});

vi.mock("@/lib/local-packages/service", () => ({
  getLocalPackage: async (id: string) => ({ id, status: "active" }),
}));

vi.mock("@/lib/local-packages/lock", () => ({
  assertHoldsLock: (...args: unknown[]) => assertLockMock(...args),
}));

vi.mock("@/lib/scratch-runs/service", () => ({
  launchLocalPackageAssistantStaged: (...args: unknown[]) => launchMock(...args),
  sendLocalPackageAssistantMessage: (...args: unknown[]) => sendMock(...args),
}));

import { POST as launchPost } from "@/app/api/studio/local-packages/[id]/assistant/route";
import { POST as messagePost } from "@/app/api/studio/local-packages/[id]/assistant/[runId]/messages/route";

describe("IT-CLIP-06 Flow Studio AI Assistant multipart launch and follow-up uploads", () => {
  beforeEach(() => {
    assertLockMock.mockClear();
    launchMock.mockReset();
    sendMock.mockReset();
  });

  it("IT-CLIP-06 forwards multipart uploadedFiles on launch and image-only follow-up while rejecting cross-site multipart", async () => {
    launchMock.mockImplementation(async function* () {
      yield { type: "scratch.launch_progress", stage: "precondition" };

      return {
        runId: "run-studio-1",
        status: { dialogStatus: "WaitingForUser" },
        actionResult: null,
      };
    });

    const launchForm = new FormData();

    launchForm.set(
      "payload",
      JSON.stringify({
        sessionId: "lock-1",
        prompt: "Update flow layout from screenshot",
        intent: "auto",
      }),
    );
    launchForm.append(
      "files",
      new File([new Uint8Array([137, 80, 78, 71])], "pasted-image-1.png", {
        type: "image/png",
      }),
    );

    const launchRes = await launchPost(
      new Request("http://localhost:3000/api/studio/local-packages/pkg-1/assistant", {
        method: "POST",
        headers: { origin: "http://localhost:3000" },
        body: launchForm,
      }) as NextRequest,
      { params: Promise.resolve({ id: "pkg-1" }) },
    );

    expect(launchRes.status).toBe(200);
    expect(launchMock).toHaveBeenCalledTimes(1);
    expect(launchMock.mock.calls[0]?.[0]?.uploadedFiles).toHaveLength(1);
    expect(launchMock.mock.calls[0]?.[0]?.uploadedFiles?.[0]?.fileName).toBe(
      "pasted-image-1.png",
    );

    // Image-only follow-up message with multipart file
    sendMock.mockResolvedValueOnce({
      messageId: "msg-1",
      sequence: 2,
      dialogStatus: "WaitingForUser",
      delivery: "prompted",
      actionResult: null,
    });

    const msgForm = new FormData();

    msgForm.set(
      "payload",
      JSON.stringify({
        sessionId: "lock-1",
        content: "",
        intent: "auto",
      }),
    );
    msgForm.append(
      "files",
      new File([new Uint8Array([137, 80, 78, 71])], "pasted-image-2.png", {
        type: "image/png",
      }),
    );

    const msgRes = await messagePost(
      new Request(
        "http://localhost:3000/api/studio/local-packages/pkg-1/assistant/run-studio-1/messages",
        {
          method: "POST",
          headers: { origin: "http://localhost:3000" },
          body: msgForm,
        },
      ) as NextRequest,
      { params: Promise.resolve({ id: "pkg-1", runId: "run-studio-1" }) },
    );

    expect(msgRes.status).toBe(200);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0]?.[0]?.uploadedFiles).toHaveLength(1);

    // Cross-site multipart request is refused before lock/service
    const evilForm = new FormData();

    evilForm.set(
      "payload",
      JSON.stringify({ sessionId: "lock-1", content: "hi", intent: "auto" }),
    );
    evilForm.append(
      "files",
      new File([new Uint8Array([137, 80, 78, 71])], "evil.png", {
        type: "image/png",
      }),
    );

    const locksBeforeEvil = assertLockMock.mock.calls.length;
    const sendsBeforeEvil = sendMock.mock.calls.length;
    const evilRes = await messagePost(
      new Request(
        "http://localhost:3000/api/studio/local-packages/pkg-1/assistant/run-studio-1/messages",
        {
          method: "POST",
          headers: {
            origin: "https://evil.example",
            "sec-fetch-site": "cross-site",
          },
          body: evilForm,
        },
      ) as NextRequest,
      { params: Promise.resolve({ id: "pkg-1", runId: "run-studio-1" }) },
    );

    expect(evilRes.status).toBe(403);
    expect(assertLockMock).toHaveBeenCalledTimes(locksBeforeEvil);
    expect(sendMock).toHaveBeenCalledTimes(sendsBeforeEvil);

    // Cross-site multipart launch is also refused with 403 before lock/service
    const evilLaunchForm = new FormData();
    evilLaunchForm.set(
      "payload",
      JSON.stringify({ sessionId: "lock-1", prompt: "hi", intent: "auto" }),
    );
    evilLaunchForm.append(
      "files",
      new File([new Uint8Array([137, 80, 78, 71])], "evil.png", {
        type: "image/png",
      }),
    );
    const launchesBeforeEvil = launchMock.mock.calls.length;
    const evilLaunchRes = await launchPost(
      new Request(
        "http://localhost:3000/api/studio/local-packages/pkg-1/assistant",
        {
          method: "POST",
          headers: {
            origin: "https://evil.example",
            "sec-fetch-site": "cross-site",
          },
          body: evilLaunchForm,
        },
      ) as NextRequest,
      { params: Promise.resolve({ id: "pkg-1" }) },
    );
    expect(evilLaunchRes.status).toBe(403);
    expect(assertLockMock).toHaveBeenCalledTimes(locksBeforeEvil);
    expect(launchMock).toHaveBeenCalledTimes(launchesBeforeEvil);

    // Invalid JSON body on follow-up maps to 422 CONFIG (matching launch route)
    const badRes = await messagePost(
      new Request(
        "http://localhost:3000/api/studio/local-packages/pkg-1/assistant/run-studio-1/messages",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost:3000",
          },
          body: JSON.stringify({ sessionId: "lock-1", content: "" }),
        },
      ) as NextRequest,
      { params: Promise.resolve({ id: "pkg-1", runId: "run-studio-1" }) },
    );
    expect(badRes.status).toBe(422);

    // Lost lock returns 409 CONFLICT
    const { MaisterError } = await import("@/lib/errors");
    assertLockMock.mockRejectedValueOnce(
      new MaisterError("CONFLICT", "lock held by another session"),
    );
    const conflictForm = new FormData();
    conflictForm.set(
      "payload",
      JSON.stringify({ sessionId: "stale-lock", content: "", intent: "auto" }),
    );
    conflictForm.append(
      "files",
      new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
        type: "image/png",
      }),
    );
    const conflictRes = await messagePost(
      new Request(
        "http://localhost:3000/api/studio/local-packages/pkg-1/assistant/run-studio-1/messages",
        {
          method: "POST",
          headers: { origin: "http://localhost:3000" },
          body: conflictForm,
        },
      ) as NextRequest,
      { params: Promise.resolve({ id: "pkg-1", runId: "run-studio-1" }) },
    );
    expect(conflictRes.status).toBe(409);
  });
});
