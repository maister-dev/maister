import { z } from "zod";

import { getDb } from "@/lib/db/client";
import { enrollmentError } from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/redemption";
import { uploadHttpsObjectRange } from "@/lib/execution-host/transports/https-object-data";

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const id = z.uuid().safeParse((await params).id);
    if (!id.success)
      throw new EnrollmentProblem(
        400,
        "invalid_transfer_id",
        "Provide a valid object transfer ticket ID",
      );
    await uploadHttpsObjectRange(getDb(), request, id.data);
    return new Response(null, {
      status: 204,
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return enrollmentError(error, "transfer");
  }
}
