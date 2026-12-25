import { z } from "zod";

import { browserBase, readBrowserFixtureData } from "./fixtures";

const nativeFixturesSchema = browserBase.extend({
  byKey: z.object({
    scratch: z.object({
      projectId: z.string().uuid(),
      projectSlug: z.string().min(1),
      repoPath: z.string().min(1),
      runnerId: z.string().min(1),
      flowId: z.string().uuid(),
    }),
  }),
});

export function loadNativeCompanyBrainFixtures(): z.infer<
  typeof nativeFixturesSchema
> {
  return nativeFixturesSchema.parse(readBrowserFixtureData());
}
