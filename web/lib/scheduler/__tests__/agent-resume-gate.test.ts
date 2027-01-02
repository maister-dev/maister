import { describe, expect, it } from "vitest";

import { evaluateHigherPriorityResumeContention } from "@/lib/scheduler/agent-resume-gate";

describe("evaluateHigherPriorityResumeContention (F17)", () => {
  it("does not defer attachment A when global pool has 2 free slots, A has 1 free slot, and peer B has higher-priority waiters", () => {
    const onePeer = evaluateHigherPriorityResumeContention({
      poolFree: 2,
      myLinkId: "link-a",
      myAttachmentFree: 1,
      higherWaiterGroups: [
        { linkId: "link-b", waiterCount: 1, attachmentFreeSlots: 1 },
      ],
    });

    expect(onePeer).toEqual({
      deferred: false,
      sameAttachmentWaiting: 0,
      effectiveGlobalWaiting: 1,
    });

    // Even 5 higher-priority waiters on B can occupy at most B's 1 free slot.
    const fivePeers = evaluateHigherPriorityResumeContention({
      poolFree: 2,
      myLinkId: "link-a",
      myAttachmentFree: 1,
      higherWaiterGroups: [
        { linkId: "link-b", waiterCount: 5, attachmentFreeSlots: 1 },
      ],
    });

    expect(fivePeers).toEqual({
      deferred: false,
      sameAttachmentWaiting: 0,
      effectiveGlobalWaiting: 1,
    });
  });

  it("defers attachment A when higher-priority waiters on A itself exhaust A's free slots", () => {
    const sameAttachment = evaluateHigherPriorityResumeContention({
      poolFree: 4,
      myLinkId: "link-a",
      myAttachmentFree: 1,
      higherWaiterGroups: [
        { linkId: "link-a", waiterCount: 1, attachmentFreeSlots: 1 },
      ],
    });

    expect(sameAttachment).toEqual({
      deferred: true,
      sameAttachmentWaiting: 1,
      effectiveGlobalWaiting: 1,
    });
  });

  it("defers attachment A when global pool has only 1 free slot and eligible peer B can consume it, but ignores saturated peer B", () => {
    const eligiblePeer = evaluateHigherPriorityResumeContention({
      poolFree: 1,
      myLinkId: "link-a",
      myAttachmentFree: 1,
      higherWaiterGroups: [
        { linkId: "link-b", waiterCount: 1, attachmentFreeSlots: 1 },
      ],
    });

    expect(eligiblePeer.deferred).toBe(true);

    const saturatedPeer = evaluateHigherPriorityResumeContention({
      poolFree: 1,
      myLinkId: "link-a",
      myAttachmentFree: 1,
      higherWaiterGroups: [
        { linkId: "link-b", waiterCount: 3, attachmentFreeSlots: 0 },
      ],
    });

    expect(saturatedPeer).toEqual({
      deferred: false,
      sameAttachmentWaiting: 0,
      effectiveGlobalWaiting: 0,
    });
  });
});
