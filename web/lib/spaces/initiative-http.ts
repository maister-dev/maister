import "server-only";

import type { ZodType } from "zod";

import { spaceNotFound } from "./access";
import { spaceUuidSchema } from "./schemas";

import { MaisterError } from "@/lib/errors";

export function validateResourceIds(...ids: string[]): void {
  if (ids.some((id) => !spaceUuidSchema.safeParse(id).success))
    throw spaceNotFound();
}

export function parsePositiveRevision(input: string): number {
  const number = Number(input);

  if (
    !/^[1-9][0-9]*$/.test(input) ||
    !Number.isInteger(number) ||
    number > 2147483647
  ) {
    throw new MaisterError("CONFIG", "Invalid positive integer");
  }

  return number;
}

export function parseProposalRouteBody<T>(
  schema: ZodType<T>,
  value: unknown,
): T {
  const parsed = schema.safeParse(value);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid initiative request body");

  return parsed.data;
}
