import { createHash } from "node:crypto";

import type { CompletedPart } from "@aws-sdk/client-s3";

import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand,
  GetBucketVersioningCommand, GetObjectCommand, HeadObjectCommand, ListMultipartUploadsCommand,
  ListObjectsV2Command, PutObjectCommand, S3Client, UploadPartCommand,
} from "@aws-sdk/client-s3";

import type { MediaStorageEnvironment, MediaStorageRole, SharedMediaProfile } from "./media-storage-profile.ts";

import { mediaProfileCredentials } from "./media-storage-profile.ts";

export const MAX_SHARED_MEDIA_BYTES = 25 * 1024 * 1024;
const MULTIPART_PART_BYTES = 8 * 1024 * 1024;

export type SharedMediaSeal = Readonly<{
  objectId: string;
  generation: number;
  sha256: string;
  sizeBytes: number;
}>;

export type SharedMediaReceipt = SharedMediaSeal & Readonly<{
  profileId: string;
  fingerprint: string;
  versionId: string;
}>;

export type SharedMediaWrite = SharedMediaSeal & Readonly<{
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  profileId: string;
  fingerprint: string;
}>;

export class SharedMediaError extends Error {
  readonly reason: "shared_media_integrity" | "shared_media_no_version" | "shared_media_unavailable";
  constructor(reason: "shared_media_integrity" | "shared_media_no_version" | "shared_media_unavailable") {
    super(reason);
    this.reason = reason;
    this.name = "SharedMediaError";
  }
}

function validateSeal(seal: SharedMediaSeal): void {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(seal.objectId) ||
      !Number.isSafeInteger(seal.generation) || seal.generation < 1 ||
      !/^[a-f0-9]{64}$/.test(seal.sha256) ||
      !Number.isSafeInteger(seal.sizeBytes) || seal.sizeBytes < 0 || seal.sizeBytes > MAX_SHARED_MEDIA_BYTES)
    throw new SharedMediaError("shared_media_integrity");
}

function abortSignal(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(30_000);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

function isConditionalConflict(error: unknown): boolean {
  return error instanceof Error &&
    (error.name === "PreconditionFailed" || error.name === "ConditionalRequestConflict");
}

function isAbsent(error: unknown): boolean {
  return error instanceof Error && ["NotFound", "NoSuchKey", "404"].includes(error.name);
}

export function s3MediaStore(profile: SharedMediaProfile, role: MediaStorageRole, env: MediaStorageEnvironment) {
  const client = new S3Client({
    endpoint: profile.endpoint, region: profile.region, forcePathStyle: profile.forcePathStyle,
    credentials: mediaProfileCredentials(profile, role, env), maxAttempts: 3,
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
  });
  const address = (seal: SharedMediaSeal) => {
    validateSeal(seal);
    return { Bucket: profile.bucket, Key: `${profile.prefix}/v1/${seal.objectId}/${seal.generation}` };
  };
  const validateReceipt = (receipt: SharedMediaReceipt): void => {
    if (receipt.profileId !== profile.id || receipt.fingerprint !== profile.fingerprint ||
        !receipt.versionId || receipt.versionId === "null" || receipt.versionId.length > 1024)
      throw new SharedMediaError("shared_media_no_version");
  };

  async function check(signal?: AbortSignal): Promise<void> {
    const result = await client.send(new GetBucketVersioningCommand({ Bucket: profile.bucket }), {
      abortSignal: abortSignal(signal),
    });
    if (result.Status !== "Enabled") throw new SharedMediaError("shared_media_no_version");
  }

  async function readInto(
    receipt: SharedMediaReceipt,
    onChunk: (chunk: Uint8Array, offset: number) => Promise<void> | void,
    signal?: AbortSignal,
  ): Promise<void> {
    validateReceipt(receipt);
    const deadline = abortSignal(signal);
    const result = await client.send(new GetObjectCommand({
      ...address(receipt), VersionId: receipt.versionId,
    }), { abortSignal: deadline });
    const body = result.Body;
    if (!body) throw new SharedMediaError("shared_media_unavailable");
    const hash = createHash("sha256");
    let length = 0;
    const reader = body.transformToWebStream().getReader();
    const stop = () => { void reader.cancel(deadline.reason).catch(() => undefined); };
    deadline.addEventListener("abort", stop, { once: true });
    try {
      deadline.throwIfAborted();
      if (result.VersionId !== receipt.versionId || result.ContentLength !== receipt.sizeBytes)
        throw new SharedMediaError("shared_media_integrity");
      for (;;) {
        const chunk = await reader.read();
        deadline.throwIfAborted();
        if (chunk.done) break;
        const nextLength = length + chunk.value.byteLength;
        if (nextLength > receipt.sizeBytes) throw new SharedMediaError("shared_media_integrity");
        hash.update(chunk.value);
        await onChunk(chunk.value, length);
        length = nextLength;
      }
      if (length !== receipt.sizeBytes || hash.digest("hex") !== receipt.sha256)
        throw new SharedMediaError("shared_media_integrity");
    } finally {
      deadline.removeEventListener("abort", stop);
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  async function read(receipt: SharedMediaReceipt, signal?: AbortSignal): Promise<Buffer> {
    validateReceipt(receipt);
    validateSeal(receipt);
    const bytes = Buffer.allocUnsafe(receipt.sizeBytes);
    await readInto(receipt, (chunk, offset) => {
      bytes.set(chunk, offset);
    }, signal);
    return bytes;
  }

  async function publish(seal: SharedMediaSeal, bytes: Buffer, signal?: AbortSignal): Promise<SharedMediaReceipt> {
    const target = address(seal);
    if (bytes.length !== seal.sizeBytes || createHash("sha256").update(bytes).digest("hex") !== seal.sha256)
      throw new SharedMediaError("shared_media_integrity");
    await check(signal);
    let versionId: string | undefined;
    try {
      versionId = bytes.length > MULTIPART_PART_BYTES ? await multipart(target, bytes, signal) : (await client.send(new PutObjectCommand({
        ...target, Body: bytes, ContentLength: bytes.length, ContentType: "application/octet-stream",
        IfNoneMatch: "*", ChecksumSHA256: Buffer.from(seal.sha256, "hex").toString("base64"),
      }), { abortSignal: abortSignal(signal) })).VersionId;
    } catch (error) {
      if (!isConditionalConflict(error)) throw error;
      const metadata = await client.send(new HeadObjectCommand(target), { abortSignal: abortSignal(signal) });
      versionId = metadata.VersionId;
    }
    const receipt = { ...seal, profileId: profile.id, fingerprint: profile.fingerprint, versionId: versionId ?? "" };
    validateReceipt(receipt);
    await readInto(receipt, () => undefined, signal);
    return receipt;
  }

  async function multipart(
    target: { Bucket: string; Key: string }, bytes: Buffer, signal?: AbortSignal,
  ): Promise<string | undefined> {
    const open = await client.send(new CreateMultipartUploadCommand({
      ...target, ContentType: "application/octet-stream", ChecksumAlgorithm: "SHA256",
    }), { abortSignal: abortSignal(signal) });
    if (!open.UploadId) throw new SharedMediaError("shared_media_unavailable");
    const upload = { ...target, UploadId: open.UploadId };
    let completed = false;
    try {
      const parts: CompletedPart[] = [];
      for (let offset = 0; offset < bytes.length; offset += MULTIPART_PART_BYTES) {
        const body = bytes.subarray(offset, offset + MULTIPART_PART_BYTES);
        const part = {
          PartNumber: parts.length + 1,
          ChecksumSHA256: createHash("sha256").update(body).digest("base64"),
        };
        const sent = await client.send(new UploadPartCommand({
          ...upload, ...part, Body: body, ContentLength: body.length,
        }), { abortSignal: abortSignal(signal) });
        if (!sent.ETag || sent.ChecksumSHA256 !== part.ChecksumSHA256)
          throw new SharedMediaError("shared_media_integrity");
        parts.push({ ...part, ETag: sent.ETag });
      }
      const response = await client.send(new CompleteMultipartUploadCommand({
        ...upload, IfNoneMatch: "*", MultipartUpload: { Parts: parts },
      }), { abortSignal: abortSignal(signal) });
      completed = true;
      return response.VersionId;
    } finally {
      if (!completed) {
        try {
          await client.send(new AbortMultipartUploadCommand(upload), { abortSignal: abortSignal() });
        } catch (error) {
          if (!isAbsent(error) && (!(error instanceof Error) || error.name !== "NoSuchUpload"))
            throw new SharedMediaError("shared_media_unavailable");
        }
      }
    }
  }

  async function retirePartialUploads(seal: SharedMediaSeal, startedBefore: Date, signal?: AbortSignal) {
    const target = address(seal);
    const listing = await client.send(new ListMultipartUploadsCommand({
      Bucket: target.Bucket, Prefix: target.Key, MaxUploads: 100,
    }), { abortSignal: abortSignal(signal) });
    let retired = 0;
    let pending = 0;
    for (const upload of listing.Uploads ?? []) {
      if (upload.Key !== target.Key || !upload.UploadId) continue;
      if (!upload.Initiated || upload.Initiated >= startedBefore) {
        pending++;
        continue;
      }
      try {
        await client.send(new AbortMultipartUploadCommand({ ...target, UploadId: upload.UploadId }), {
          abortSignal: abortSignal(signal),
        });
        retired++;
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "NoSuchUpload") throw error;
      }
    }
    return { retired, pending, more: listing.IsTruncated === true };
  }

  async function recover(seal: SharedMediaSeal, signal?: AbortSignal): Promise<SharedMediaReceipt | null> {
    const target = address(seal);
    const listing = await client.send(new ListObjectsV2Command({
      Bucket: target.Bucket, Prefix: target.Key, MaxKeys: 1,
    }), { abortSignal: abortSignal(signal) });
    if (listing.Contents?.[0]?.Key !== target.Key) return null;
    let versionId: string | undefined;
    try {
      const metadata = await client.send(new HeadObjectCommand(target), { abortSignal: abortSignal(signal) });
      versionId = metadata.VersionId;
    } catch (error) {
      if (isAbsent(error)) return null;
      throw error;
    }
    const receipt = { ...seal, profileId: profile.id, fingerprint: profile.fingerprint, versionId: versionId ?? "" };
    await readInto(receipt, () => undefined, signal);
    return receipt;
  }

  async function retire(receipt: SharedMediaReceipt, signal?: AbortSignal): Promise<void> {
    validateReceipt(receipt);
    await client.send(new DeleteObjectCommand({
      ...address(receipt), VersionId: receipt.versionId,
    }), { abortSignal: abortSignal(signal) });
  }

  return { check, publish, read, readInto, recover, retire, retirePartialUploads, close: () => client.destroy() };
}
