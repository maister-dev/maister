import "server-only";

import { z } from "zod";

import { InvalidKeysetCursorError, parseCursorPayload, signCursorPayload } from "@/lib/keyset-cursor";

const namespace = "execution-host-project-page.v1";
const cursor = z.strictObject({
  actorId: z.string().min(1),
  projectId: z.string().min(1),
  audience: z.enum(["settings", "launch"]),
  id: z.string().min(1).max(128),
  displayName: z.string().max(256).optional(),
});
type Cursor = z.infer<typeof cursor>;
type Scope = Pick<Cursor, "actorId" | "projectId" | "audience">;
type Position = Pick<Cursor, "id" | "displayName">;

export const projectHostPageLimit = 100;

export function readProjectHostCursor(url: string, scope: Scope): Position | undefined {
  const values = new URL(url).searchParams.getAll("cursor");
  if (values.length === 0) return undefined;
  const parsed = values.length === 1 ? cursor.safeParse(parseCursorPayload(namespace, values[0])) : null;
  if (!parsed?.success || parsed.data.actorId !== scope.actorId || parsed.data.projectId !== scope.projectId ||
    parsed.data.audience !== scope.audience || scope.audience === "launch" && parsed.data.displayName === undefined)
    throw new InvalidKeysetCursorError("The execution host cursor does not match this project and reader");
  return parsed.data;
}

export function signProjectHostCursor(scope: Scope, position: Position) {
  return signCursorPayload(namespace, { ...scope, ...position });
}
