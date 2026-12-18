import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import type { SharedMediaProfile } from "../media-storage-profile.ts";
import {
  MAX_SHARED_MEDIA_BYTES,
  SharedMediaError,
  s3MediaStore,
  type SharedMediaReceipt,
} from "../s3-media-store.ts";

const PROFILE: SharedMediaProfile = {
  id: "primary",
  endpoint: "http://127.0.0.1:1",
  bucket: "maister-media",
  prefix: "objects",
  region: "us-east-1",
  forcePathStyle: true,
  fingerprint: "fp-test-1234",
  credentials: {
    managerRead: {
      accessKeyIdEnv: "TEST_S3_KEY",
      secretAccessKeyEnv: "TEST_S3_SECRET",
    },
    supervisorWrite: {
      accessKeyIdEnv: "TEST_S3_KEY",
      secretAccessKeyEnv: "TEST_S3_SECRET",
    },
  },
};

const ENV = {
  TEST_S3_KEY: "test-access-key",
  TEST_S3_SECRET: "test-secret-key",
};

const OBJECT_ID = "11111111-1111-4111-8111-111111111111";

function baseReceipt(overrides: Partial<SharedMediaReceipt> = {}): SharedMediaReceipt {
  return {
    objectId: OBJECT_ID,
    generation: 1,
    sha256: createHash("sha256").update("").digest("hex"),
    sizeBytes: 0,
    profileId: PROFILE.id,
    fingerprint: PROFILE.fingerprint,
    versionId: "v1",
    ...overrides,
  };
}

test("s3MediaStore.read validates receipt and seal before Buffer.allocUnsafe", async (t) => {
  const store = s3MediaStore(PROFILE, "managerRead", ENV);
  const requestedSizes: number[] = [];
  const origAllocUnsafe = Buffer.allocUnsafe;
  t.after(() => {
    Buffer.allocUnsafe = origAllocUnsafe;
    store.close();
  });
  Buffer.allocUnsafe = ((size: number) => {
    requestedSizes.push(size);
    return origAllocUnsafe(size);
  }) as typeof Buffer.allocUnsafe;

  for (const [label, receipt, reason] of [
    ["negative sizeBytes", baseReceipt({ sizeBytes: -1 }), "shared_media_integrity"],
    ["oversized sizeBytes", baseReceipt({ sizeBytes: MAX_SHARED_MEDIA_BYTES + 1 }), "shared_media_integrity"],
    ["huge sizeBytes", baseReceipt({ sizeBytes: 10 ** 12 }), "shared_media_integrity"],
    ["fractional sizeBytes", baseReceipt({ sizeBytes: 1.5 }), "shared_media_integrity"],
    ["NaN sizeBytes", baseReceipt({ sizeBytes: Number.NaN }), "shared_media_integrity"],
    ["wrong profileId", baseReceipt({ profileId: "other", sizeBytes: 10 ** 12 }), "shared_media_no_version"],
    ["wrong fingerprint", baseReceipt({ fingerprint: "bad", sizeBytes: 10 ** 12 }), "shared_media_no_version"],
    ["missing versionId", baseReceipt({ versionId: "", sizeBytes: 10 ** 12 }), "shared_media_no_version"],
  ] as const) {
    await assert.rejects(
      () => store.read(receipt),
      (err: unknown) => err instanceof SharedMediaError && err.reason === reason,
      label,
    );
  }

  assert.deepEqual(requestedSizes, []);
});

test("s3MediaStore.readInto ignores reader.cancel rejection on integrity failure", async (t) => {
  const store = s3MediaStore(PROFILE, "managerRead", ENV);
  const origSend = S3Client.prototype.send;
  t.after(() => {
    S3Client.prototype.send = origSend;
    store.close();
  });

  S3Client.prototype.send = (async () => ({
    VersionId: "v1",
    ContentLength: 4,
    Body: {
      transformToWebStream: () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from("abcd"));
            controller.close();
          },
          cancel() {
            return Promise.reject(new Error("cancel failed"));
          },
        }),
    },
  })) as typeof S3Client.prototype.send;

  await assert.rejects(
    () =>
      store.readInto(
        baseReceipt({ sizeBytes: 99, sha256: createHash("sha256").update("abcd").digest("hex") }),
        () => undefined,
      ),
    (err: unknown) => err instanceof SharedMediaError && err.reason === "shared_media_integrity",
  );
});

test("s3MediaStore.publish and recover verify via readInto without allocating a verification buffer", async (t) => {
  const payload = Buffer.alloc(131_072, 0x42);
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const seal = { objectId: OBJECT_ID, generation: 1, sha256, sizeBytes: payload.length };
  const store = s3MediaStore(PROFILE, "supervisorWrite", ENV);
  const origSend = S3Client.prototype.send;
  const origAllocUnsafe = Buffer.allocUnsafe;
  const largeAllocs: number[] = [];

  t.after(() => {
    S3Client.prototype.send = origSend;
    Buffer.allocUnsafe = origAllocUnsafe;
    store.close();
  });

  S3Client.prototype.send = (async (command: unknown) => {
    if (command instanceof GetBucketVersioningCommand) return { Status: "Enabled" };
    if (command instanceof PutObjectCommand) return { VersionId: "v1" };
    if (command instanceof ListObjectsV2Command) {
      return { Contents: [{ Key: `${PROFILE.prefix}/v1/${OBJECT_ID}/1` }] };
    }
    if (command instanceof HeadObjectCommand) return { VersionId: "v1" };
    if (command instanceof GetObjectCommand) {
      return {
        VersionId: "v1",
        ContentLength: payload.length,
        Body: {
          transformToWebStream: () =>
            new ReadableStream({
              start(controller) {
                controller.enqueue(payload);
                controller.close();
              },
            }),
        },
      };
    }
    throw new Error("unexpected S3 command");
  }) as typeof S3Client.prototype.send;

  Buffer.allocUnsafe = ((size: number) => {
    if (size >= payload.length) largeAllocs.push(size);
    return origAllocUnsafe(size);
  }) as typeof Buffer.allocUnsafe;

  const published = await store.publish(seal, payload);
  assert.equal(published.versionId, "v1");
  const recovered = await store.recover(seal);
  assert.equal(recovered?.versionId, "v1");
  assert.deepEqual(largeAllocs, []);
});
