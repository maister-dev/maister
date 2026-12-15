import "server-only";

import type { z } from "zod";

import { enrollmentError, enrollmentJson } from "./http";
import { EnrollmentProblem } from "./problem";

import { readBoundedJson } from "@/lib/http/bounded-json";

type BrowserMachineOperation =
  | "browserOptions"
  | "browserBegin"
  | "browserBind"
  | "browserStatus"
  | "browserComplete"
  | "browserCancel";

export async function browserMachinePost<T>(
  request: Request,
  operation: BrowserMachineOperation,
  schema: z.ZodType<T>,
  run: (body: T) => Promise<{ status: number; body: unknown }>,
): Promise<Response> {
  try {
    const input = schema.safeParse(await readBoundedJson(request, 4096));

    if (!input.success)
      throw new EnrollmentProblem(
        400,
        "invalid_enrollment_request",
        "The browser authorization request is invalid",
      );
    const result = await run(input.data);

    return enrollmentJson(result.body, result.status);
  } catch (error) {
    return enrollmentError(error, operation);
  }
}
