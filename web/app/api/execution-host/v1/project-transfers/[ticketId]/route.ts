import { z } from "zod";

import { getDb } from "@/lib/db/client";
import { enrollmentError } from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import { redeemProjectWindow } from "@/lib/execution-host/project-transfers";

type Context = { params: Promise<{ ticketId: string }> };

async function transfer(
  request: Request,
  { params }: Context,
): Promise<Response> {
  try {
    const ticket = z.uuid().safeParse((await params).ticketId);
    if (!ticket.success)
      throw new EnrollmentProblem(
        400,
        "invalid_transfer_id",
        "A project transfer ticket ID is required",
      );
    return await redeemProjectWindow(getDb(), request, ticket.data);
  } catch (error) {
    return enrollmentError(error, "transfer");
  }
}

export { transfer as GET, transfer as PUT };
