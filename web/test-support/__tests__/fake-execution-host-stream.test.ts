import { getEventListeners } from "node:events";

import { expect, it } from "vitest";

import { createFakeExecutionHost } from "../fake-execution-host";

it("releases each session wait on event, close and cancellation", async () => {
  const fake = createFakeExecutionHost();
  const controller = new AbortController();
  const { signal } = controller;
  const listenerCount = (): number => getEventListeners(signal, "abort").length;
  const stream = (id: string) => fake.transport.streamSession(id, { signal });

  const first = stream("first");
  const next = first.next();

  await expect.poll(listenerCount).toBe(1);
  const exit = {
    type: "session.exited",
    sessionId: "first",
    monotonicId: 1,
    exitCode: 0,
  } as const;

  fake.pushEvent("first", exit);
  expect(await next).toEqual({ done: false, value: exit });
  expect((await first.next()).done).toBe(true);
  expect(listenerCount()).toBe(0);

  const closed = stream("second").next();
  const cancelled = stream("third").next();

  await expect.poll(listenerCount).toBe(2);
  fake.endStream("second");
  expect((await closed).done).toBe(true);
  expect(listenerCount()).toBe(1);
  controller.abort();
  expect((await cancelled).done).toBe(true);
  expect(listenerCount()).toBe(0);
});
