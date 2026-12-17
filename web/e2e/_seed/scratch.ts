import type { APIRequestContext } from "@playwright/test";

import { expect } from "@playwright/test";

// Real launches retain command evidence until the isolated lane database is dropped.
export async function stopScratchFixture(
  request: APIRequestContext,
  origin: string,
  runId: string,
): Promise<void> {
  const response = await request.post(`/api/scratch-runs/${runId}/stop`, {
    headers: { origin },
  });

  expect(response.status(), await response.text()).toBe(200);
  expect(await response.json()).toMatchObject({ runId });
}
