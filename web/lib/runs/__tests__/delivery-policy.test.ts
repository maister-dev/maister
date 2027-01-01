import { describe, expect, it } from "vitest";

import {
  assertDeliveryPolicyRestrictions,
  defaultDeliveryPolicy,
  resolveDeliveryPolicy,
  resolveLayeredDeliveryPolicy,
  switchDeliveryPolicyToManual,
} from "@/lib/runs/delivery-policy";
import { resolvePromotionPolicy } from "@/lib/runs/promote/queries";

describe("delivery policy resolution", () => {
  it("maps null project defaults through the legacy local_merge compatibility mode", () => {
    expect(
      resolveDeliveryPolicy({
        projectDefault: null,
        projectPromotionMode: "local_merge",
        projectMainBranch: "main",
      }),
    ).toEqual({
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
    });
  });

  it("maps legacy pull_request defaults to pull_request strategy", () => {
    expect(
      resolveDeliveryPolicy({
        projectDefault: null,
        projectPromotionMode: "pull_request",
        projectMainBranch: "trunk",
      }),
    ).toEqual({
      strategy: "pull_request",
      push: "never",
      trigger: "manual",
      targetBranch: "trunk",
    });
  });

  it("maps legacy rebase_merge defaults to rebase_merge strategy", () => {
    expect(
      resolveDeliveryPolicy({
        projectDefault: null,
        projectPromotionMode: "rebase_merge",
        projectMainBranch: "release",
      }),
    ).toEqual({
      strategy: "rebase_merge",
      push: "never",
      trigger: "manual",
      targetBranch: "release",
    });
  });

  it("lets launch overrides replace only the specified fields", () => {
    expect(
      resolveDeliveryPolicy({
        projectDefault: {
          strategy: "merge",
          push: "never",
          trigger: "manual",
          targetBranch: "main",
        },
        launchOverride: {
          strategy: "ai_rebase_merge",
          trigger: "auto_on_ready",
        },
        projectMainBranch: "main",
      }),
    ).toEqual({
      strategy: "ai_rebase_merge",
      push: "never",
      trigger: "auto_on_ready",
      targetBranch: "main",
    });
  });

  it("switches only the trigger when cancelling auto delivery", () => {
    expect(
      switchDeliveryPolicyToManual({
        strategy: "rebase_merge",
        push: "on_success",
        trigger: "auto_on_ready",
        targetBranch: "release",
      }),
    ).toEqual({
      strategy: "rebase_merge",
      push: "on_success",
      trigger: "manual",
      targetBranch: "release",
    });
  });
});

describe("defaultDeliveryPolicy", () => {
  it("uses merge/manual/no-push and the project main branch", () => {
    expect(defaultDeliveryPolicy("main")).toEqual({
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
    });
  });
});

describe("mandatory delivery policy restrictions (F02)", () => {
  it("rejects automatic pull_request with push='never' when allowAutoPush is false", () => {
    expect(() =>
      resolveLayeredDeliveryPolicy({
        projectDefault: {
          strategy: "pull_request",
          push: "never",
          trigger: "auto_on_ready",
          targetBranch: "main",
        },
        projectMainBranch: "main",
        projectRestrictions: { allowAutoPush: false },
        isDirectAgent: true,
      }),
    ).toThrow(/Automatic push.*disallowed/i);

    // Manual pull_request remains permitted when allowAutoPush is false.
    expect(
      resolveLayeredDeliveryPolicy({
        projectDefault: {
          strategy: "pull_request",
          push: "never",
          trigger: "manual",
          targetBranch: "main",
        },
        projectMainBranch: "main",
        projectRestrictions: { allowAutoPush: false },
        isDirectAgent: true,
      }).policy,
    ).toMatchObject({
      strategy: "pull_request",
      push: "never",
      trigger: "manual",
    });

    // executionPolicy-triggered autoOnReady also triggers allowAutoPush check on PRs.
    expect(() =>
      assertDeliveryPolicyRestrictions({
        policy: {
          strategy: "pull_request",
          push: "never",
          trigger: "manual",
          targetBranch: "main",
        },
        projectMainBranch: "main",
        projectRestrictions: { allowAutoPush: false },
        effectiveTrigger: "auto_on_ready",
      }),
    ).toThrow(/Automatic push.*disallowed/i);
  });

  it("rejects manual local_merge override and restricted publish_branch snapshots in resolvePromotionPolicy", () => {
    type PolicyInput = Parameters<typeof resolvePromotionPolicy>[0];
    const project: PolicyInput["project"] = {
      mainBranch: "main",
      promotionMode: "pull_request",
      deliveryPolicyDefault: {
        strategy: "pull_request",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
      },
      deliveryPolicyRestrictions: {
        allowedStrategies: ["pull_request"],
        allowAutoPush: false,
      },
    };
    const workspace: PolicyInput["workspace"] = {
      ownershipKind: "legacy_path",
      targetBranch: "main",
      promotionMode: "pull_request",
      branchDelivery: null,
    };

    // Manual local_merge override on PR-only restricted project MUST fail.
    expect(() =>
      resolvePromotionPolicy({
        input: { mode: "local_merge" },
        run: {
          deliveryPolicySnapshot: {
            strategy: "pull_request",
            push: "never",
            trigger: "manual",
            targetBranch: "main",
          },
        },
        workspace,
        project,
      }),
    ).toThrow(/disallowed by project delivery restrictions/i);

    // Pre-existing publish_branch snapshot MUST fail once project forbids publish_branch / autoPush.
    expect(() =>
      resolvePromotionPolicy({
        input: {},
        run: {
          deliveryPolicySnapshot: {
            strategy: "publish_branch",
            push: "on_success",
            trigger: "auto_on_ready",
            targetBranch: "main",
          },
        },
        workspace,
        project,
      }),
    ).toThrow(/disallowed by project delivery restrictions/i);

    // S03: Human-confirmed manual addressed PR/merge promotions require remote
    // push by protocol and remain permitted under allowAutoPush: false.
    expect(() =>
      assertDeliveryPolicyRestrictions({
        policy: {
          strategy: "pull_request",
          push: "on_success",
          trigger: "manual",
          targetBranch: "main",
        },
        projectMainBranch: "main",
        projectRestrictions: { allowAutoPush: false },
        isAddressedWorkspace: true,
      }),
    ).not.toThrow();

    // Automatic addressed PR still fails under allowAutoPush: false.
    expect(() =>
      assertDeliveryPolicyRestrictions({
        policy: {
          strategy: "pull_request",
          push: "on_success",
          trigger: "manual",
          targetBranch: "main",
        },
        projectMainBranch: "main",
        projectRestrictions: { allowAutoPush: false },
        isAddressedWorkspace: true,
        effectiveTrigger: "auto_on_ready",
      }),
    ).toThrow(/Automatic push.*disallowed/i);
  });
});
