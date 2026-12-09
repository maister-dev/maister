import { describe, expect, it } from "vitest";

import { runEventWakeBus } from "../run-wake";

describe("runEventWakeBus launch source wakes", () => {
  it("wakes waitForLaunchSource without prematurely waking waitForProjection", async () => {
    const controller = new AbortController();
    let projectionWoke = false;
    let sourceWoke = false;

    const projectionWait = runEventWakeBus
      .waitForProjection(5_000, controller.signal)
      .then(() => {
        projectionWoke = true;
      });
    const sourceWait = runEventWakeBus
      .waitForLaunchSource(5_000, controller.signal)
      .then(() => {
        sourceWoke = true;
      });

    runEventWakeBus.wakeLaunchSource();
    await sourceWait;

    expect(sourceWoke).toBe(true);
    expect(projectionWoke).toBe(false);

    runEventWakeBus.wakeProjection();
    await projectionWait;

    expect(projectionWoke).toBe(true);
  });

  it("wakes both projection and launch-source waiters on wakeProjection", async () => {
    const controller = new AbortController();
    let projectionWoke = false;
    let sourceWoke = false;

    const projectionWait = runEventWakeBus
      .waitForProjection(5_000, controller.signal)
      .then(() => {
        projectionWoke = true;
      });
    const sourceWait = runEventWakeBus
      .waitForLaunchSource(5_000, controller.signal)
      .then(() => {
        sourceWoke = true;
      });

    runEventWakeBus.wakeProjection();
    await Promise.all([projectionWait, sourceWait]);

    expect(projectionWoke).toBe(true);
    expect(sourceWoke).toBe(true);
  });
});
