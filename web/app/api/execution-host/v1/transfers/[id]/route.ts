import { z } from "zod";

import { getDb } from "@/lib/db/client";
import { enrollmentError } from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import {
  downloadHttpsInputRange,
  uploadHttpsObjectRange,
} from "@/lib/execution-host/transports/https-object-data";

type Context = { params: Promise<{ id: string }> };

async function ticketId(params: Context["params"]): Promise<string> {
  const id = z.uuid().safeParse((await params).id);
  if (!id.success)
    throw new EnrollmentProblem(
      400,
      "invalid_transfer_id",
      "Provide a valid object transfer ticket ID",
    );
  return id.data;
}

export async function GET(
  request: Request,
  { params }: Context,
): Promise<Response> {
  try {
    const { bytes, etag, contentDigest, reprDigest, contentRange } =
      await downloadHttpsInputRange(
        getDb(),
        request,
        await ticketId(params),
      );
    const body =
      bytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : Uint8Array.from(bytes);
    return new Response(body, {
      status: contentRange ? 206 : 200,
      headers: {
        "Cache-Control": "private, no-store, no-transform",
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bytes.byteLength),
        ETag: etag,
        "Content-Digest": contentDigest,
        "Repr-Digest": reprDigest,
        ...(contentRange ? { "Content-Range": contentRange } : {}),
      },
    });
  } catch (error) {
    return enrollmentError(error, "transfer");
  }
}

export async function PUT(
  request: Request,
  { params }: Context,
): Promise<Response> {
  try {
    await uploadHttpsObjectRange(getDb(), request, await ticketId(params));
    return new Response(null, {
      status: 204,
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return enrollmentError(error, "transfer");
  }
}
