import path from "node:path";
import { fileURLToPath } from "node:url";

import { ESLint } from "eslint";
import { expect, it } from "vitest";

const webRoot = fileURLToPath(new URL("../../", import.meta.url));

it("allows only the named forwarding route to import the DB client and only types from schema modules", async () => {
  const eslint = new ESLint({ cwd: webRoot });

  async function rejectedLines(route: string): Promise<number[]> {
    const schema = path.posix.relative(
      path.posix.dirname(route),
      "lib/db/schema",
    );
    const source = [
      'import { getDb } from "@/lib/db/client";',
      'import { runs } from "@/lib/db/schema/runs-core";',
      `import { tasks } from "${schema}";`,
      'import type { Run } from "@/lib/db/schema";',
      'import type { Task } from "@/lib/db/schema/tasks";',
    ].join("\n");

    const [result] = await eslint.lintText(source, {
      filePath: path.join(webRoot, route),
    });

    return result.messages
      .filter(
        ({ ruleId }) => ruleId === "@typescript-eslint/no-restricted-imports",
      )
      .map(({ line }) => line);
  }

  expect(
    await rejectedLines("app/(app)/knowledge/[recordId]/page.tsx"),
  ).toEqual([2, 3]);
  expect(await rejectedLines("app/(app)/knowledge/proposals/page.tsx")).toEqual(
    [1, 2, 3],
  );
  expect(await rejectedLines("app/(app)/scratch-runs/new/page.tsx")).toEqual([
    1, 2, 3,
  ]);
  expect(await rejectedLines("components/runs/detail/preview.tsx")).toEqual([
    1, 2, 3,
  ]);
});
