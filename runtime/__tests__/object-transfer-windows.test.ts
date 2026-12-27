import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import test from "node:test";

import {
  MAX_LOGICAL_OBJECT_BYTES,
  MAX_OBJECT_RESPONSE_BYTES,
  MAX_MULTI_WINDOW_COUNT,
  MULTI_WINDOW_ATTEMPT_DEADLINE_MS,
  MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS,
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
  MULTI_WINDOW_TICKET_TTL_MS,
  MULTI_WINDOW_WINDOW_DEADLINE_MS,
  WindowProgressionTracker,
  buildWindowDownloadHeaders,
  computeWindowTicketExpiry,
  objectWindowDownloadAuthorization,
  objectWindowWssAuthorization,
  planObjectUploadWindows,
  readObjectWindowAck,
  readObjectWindowOffer,
  readObjectWindowWssAuthorization,
  verifyObjectWindowDownload,
  verifyObjectWindowWssAuthorization,
  verifyWindowDownloadHeaders,
} from "../object-transfer-windows.ts";
import { objectDigest, objectEtag } from "../object-integrity.ts";
import { capabilityCompanionObjectId } from "../runtime-object-identity.ts";

test("Flow capability objects retain their existing persisted identity", () => {
  const input = {
    runId: "run-example",
    sourceId: "attempt-a",
    assignmentId: "assignment-example",
    kind: "capability_instructions",
    sha256: "a".repeat(64),
  } as const;
  const persistedId = "f5536da6-1d38-5b94-96c6-28cf1e701cfb";

  assert.equal(capabilityCompanionObjectId(input), persistedId);
  assert.notEqual(capabilityCompanionObjectId({ ...input, sourceId: "attempt-b" }), persistedId);
  assert.notEqual(capabilityCompanionObjectId({ ...input, assignmentId: "successor" }), persistedId);
});

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

test("UT-SID-04: planObjectUploadWindows handles exact boundaries (0, 8MiB-1, 8MiB, 8MiB+1, 25MiB) and refuses 25MiB+1", () => {
  assert.equal(MAX_OBJECT_RESPONSE_BYTES, 8_388_608);
  assert.equal(MAX_LOGICAL_OBJECT_BYTES, 26_214_400);
  assert.equal(MAX_MULTI_WINDOW_COUNT, 4);
  assert.equal(
    MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
    "delivery.object-upload.multi-window.v2",
  );

  // 0 bytes -> single empty window
  assert.deepEqual(planObjectUploadWindows(0), [
    { windowIndex: 0, offset: 0, length: 0, isFinal: true },
  ]);

  // 8 MiB - 1
  assert.deepEqual(planObjectUploadWindows(MAX_OBJECT_RESPONSE_BYTES - 1), [
    {
      windowIndex: 0,
      offset: 0,
      length: MAX_OBJECT_RESPONSE_BYTES - 1,
      isFinal: true,
    },
  ]);

  // 8 MiB exact
  assert.deepEqual(planObjectUploadWindows(MAX_OBJECT_RESPONSE_BYTES), [
    {
      windowIndex: 0,
      offset: 0,
      length: MAX_OBJECT_RESPONSE_BYTES,
      isFinal: true,
    },
  ]);

  // 8 MiB + 1 -> 2 windows
  assert.deepEqual(planObjectUploadWindows(MAX_OBJECT_RESPONSE_BYTES + 1), [
    {
      windowIndex: 0,
      offset: 0,
      length: MAX_OBJECT_RESPONSE_BYTES,
      isFinal: false,
    },
    {
      windowIndex: 1,
      offset: MAX_OBJECT_RESPONSE_BYTES,
      length: 1,
      isFinal: true,
    },
  ]);

  // 25 MiB exact -> 4 windows (3 x 8 MiB + 1 MiB)
  const w25 = planObjectUploadWindows(MAX_LOGICAL_OBJECT_BYTES);
  assert.equal(w25.length, 4);
  assert.deepEqual(w25, [
    { windowIndex: 0, offset: 0, length: 8_388_608, isFinal: false },
    { windowIndex: 1, offset: 8_388_608, length: 8_388_608, isFinal: false },
    { windowIndex: 2, offset: 16_777_216, length: 8_388_608, isFinal: false },
    { windowIndex: 3, offset: 25_165_824, length: 1_048_576, isFinal: true },
  ]);

  // 25 MiB + 1 and negative / non-integer rejected
  assert.throws(
    () => planObjectUploadWindows(MAX_LOGICAL_OBJECT_BYTES + 1),
    /exceeds|invalid|size/iu,
  );
  assert.throws(() => planObjectUploadWindows(-1), /invalid|size/iu);
  assert.throws(() => planObjectUploadWindows(1.5), /invalid|size/iu);
});

test("UT-SID-04: WindowProgressionTracker rejects gap, overlap, reorder, replay, overflow, and attempt mismatch", () => {
  const attemptId = randomUUID();
  const objectSha = sha256Hex("full-object");
  const totalLength = MAX_OBJECT_RESPONSE_BYTES + 1024;
  const tracker = new WindowProgressionTracker({
    attemptId,
    totalLength,
    objectSha256: objectSha,
  });

  // Gap (offset != 0 on window 0)
  assert.throws(
    () =>
      tracker.acceptOffer({
        attemptId,
        windowIndex: 0,
        offset: 1,
        length: MAX_OBJECT_RESPONSE_BYTES,
        totalLength,
        objectSha256: objectSha,
        nonce: "nonce_0123456789abcdef",
      }),
    /offset|gap|sequence/iu,
  );

  // Reorder (windowIndex 1 before 0)
  assert.throws(
    () =>
      tracker.acceptOffer({
        attemptId,
        windowIndex: 1,
        offset: MAX_OBJECT_RESPONSE_BYTES,
        length: 1024,
        totalLength,
        objectSha256: objectSha,
        nonce: "nonce_0123456789abcdef",
      }),
    /windowIndex|order|sequence/iu,
  );

  // Wrong attemptId
  assert.throws(
    () =>
      tracker.acceptOffer({
        attemptId: randomUUID(),
        windowIndex: 0,
        offset: 0,
        length: MAX_OBJECT_RESPONSE_BYTES,
        totalLength,
        objectSha256: objectSha,
        nonce: "nonce_0123456789abcdef",
      }),
    /attemptId/iu,
  );

  // Valid window 0
  const first = tracker.acceptOffer({
    attemptId,
    windowIndex: 0,
    offset: 0,
    length: MAX_OBJECT_RESPONSE_BYTES,
    totalLength,
    objectSha256: objectSha,
    nonce: "nonce_window_00000001",
  });
  assert.equal(first.isFinal, false);

  // Replay of window 0 rejected
  assert.throws(
    () =>
      tracker.acceptOffer({
        attemptId,
        windowIndex: 0,
        offset: 0,
        length: MAX_OBJECT_RESPONSE_BYTES,
        totalLength,
        objectSha256: objectSha,
        nonce: "nonce_window_00000002",
      }),
    /windowIndex|replay|order/iu,
  );

  // Overlap (offset < expectedOffset)
  assert.throws(
    () =>
      tracker.acceptOffer({
        attemptId,
        windowIndex: 1,
        offset: MAX_OBJECT_RESPONSE_BYTES - 10,
        length: 1034,
        totalLength,
        objectSha256: objectSha,
        nonce: "nonce_window_00000003",
      }),
    /offset|overlap/iu,
  );

  // Overflow (offset + length > totalLength)
  assert.throws(
    () =>
      tracker.acceptOffer({
        attemptId,
        windowIndex: 1,
        offset: MAX_OBJECT_RESPONSE_BYTES,
        length: 1025,
        totalLength,
        objectSha256: objectSha,
        nonce: "nonce_window_00000004",
      }),
    /overflow|length|totalLength/iu,
  );

  // Reused nonce rejected even with valid window 1 coordinates
  assert.throws(
    () =>
      tracker.acceptOffer({
        attemptId,
        windowIndex: 1,
        offset: MAX_OBJECT_RESPONSE_BYTES,
        length: 1024,
        totalLength,
        objectSha256: objectSha,
        nonce: "nonce_window_00000001",
      }),
    /nonce|replay/iu,
  );

  // Valid final window 1
  const second = tracker.acceptOffer({
    attemptId,
    windowIndex: 1,
    offset: MAX_OBJECT_RESPONSE_BYTES,
    length: 1024,
    totalLength,
    objectSha256: objectSha,
    nonce: "nonce_window_00000005",
  });
  assert.equal(second.isFinal, true);
  assert.equal(tracker.isComplete(), true);

  // Extra window after completion rejected
  assert.throws(
    () =>
      tracker.acceptOffer({
        attemptId,
        windowIndex: 2,
        offset: totalLength,
        length: 0,
        totalLength,
        objectSha256: objectSha,
        nonce: "nonce_window_00000006",
      }),
    /complete|overflow|windowIndex/iu,
  );
});

test("UT-SID-04: Content-Digest (window) vs Repr-Digest/ETag (full object) separation, sizeBytes=0, and frame schemas", () => {
  const windowSha = sha256Hex("window-0-bytes");
  const fullSha = sha256Hex("full-25mib-object-bytes");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");

  // Multi-window headers keep Content-Digest distinct from Repr-Digest / ETag
  const headers = buildWindowDownloadHeaders({
    offset: 0,
    length: MAX_OBJECT_RESPONSE_BYTES,
    totalLength: MAX_LOGICAL_OBJECT_BYTES,
    generation: 3,
    windowSha256: windowSha,
    objectSha256: fullSha,
  });
  assert.equal(headers.contentDigest, objectDigest(windowSha));
  assert.equal(headers.reprDigest, objectDigest(fullSha));
  assert.equal(headers.etag, objectEtag(3, fullSha));
  assert.notEqual(headers.contentDigest, headers.reprDigest);
  assert.equal(
    headers.contentRange,
    `bytes 0-${MAX_OBJECT_RESPONSE_BYTES - 1}/${MAX_LOGICAL_OBJECT_BYTES}`,
  );
  assert.equal(headers.range, `bytes=0-${MAX_OBJECT_RESPONSE_BYTES - 1}`);
  assert.equal(
    verifyWindowDownloadHeaders(headers, {
      offset: 0,
      length: MAX_OBJECT_RESPONSE_BYTES,
      totalLength: MAX_LOGICAL_OBJECT_BYTES,
      windowSha256: windowSha,
      objectSha256: fullSha,
    }),
    true,
  );
  // Conflating Content-Digest with full-object digest MUST fail verification!
  assert.equal(
    verifyWindowDownloadHeaders(
      { ...headers, contentDigest: objectDigest(fullSha) },
      {
        offset: 0,
        length: MAX_OBJECT_RESPONSE_BYTES,
        totalLength: MAX_LOGICAL_OBJECT_BYTES,
        windowSha256: windowSha,
        objectSha256: fullSha,
      },
    ),
    false,
  );

  // Zero-byte object: Range: null, Content-Range: null, HTTP 200 (never bytes=0--1)
  const emptySha = sha256Hex("");
  const emptyHeaders = buildWindowDownloadHeaders({
    offset: 0,
    length: 0,
    totalLength: 0,
    generation: 1,
    windowSha256: emptySha,
    objectSha256: emptySha,
  });
  assert.equal(emptyHeaders.contentLength, 0);
  assert.equal(emptyHeaders.range, null);
  assert.equal(emptyHeaders.contentRange, null);
  assert.equal(emptyHeaders.contentDigest, objectDigest(emptySha));
  assert.equal(emptyHeaders.reprDigest, objectDigest(emptySha));

  // Strict window_offer and window_ack parsers + signed ticket verification
  const rawOffer = {
    sessionId: randomUUID(),
    generation: "7",
    correlationId: randomUUID(),
    kind: "window_offer",
    payload: {
      attemptId: randomUUID(),
      transferId: randomUUID(),
      operation: "uploadRuntimeObject",
      direction: "toHost",
      windowIndex: 0,
      offset: "0",
      length: MAX_OBJECT_RESPONSE_BYTES,
      windowSha256: windowSha,
      totalLength: MAX_LOGICAL_OBJECT_BYTES,
      objectSha256: fullSha,
      expiresAt: new Date(Date.now() + 15_000).toISOString(),
      nonce: "nonce_0123456789abcdef",
    },
  };
  const parsedOffer = readObjectWindowOffer(rawOffer);
  assert.equal(parsedOffer.kind, "window_offer");
  assert.equal(parsedOffer.payload.windowSha256, windowSha);
  assert.equal(parsedOffer.payload.objectSha256, fullSha);

  // Signed HTTPS download ticket verifies for exact window offer + range + etag
  const auth = objectWindowDownloadAuthorization(
    parsedOffer,
    headers.range,
    headers.etag,
    privateKey,
  );
  assert.equal(
    verifyObjectWindowDownload(parsedOffer, headers.range, headers.etag, auth, publicKey),
    true,
  );
  // Tampering with windowSha256 or nonce invalidates signature
  assert.equal(
    verifyObjectWindowDownload(
      { ...parsedOffer, payload: { ...parsedOffer.payload, nonce: "nonce_tampered_00000001" } },
      headers.range,
      headers.etag,
      auth,
      publicKey,
    ),
    false,
  );

  // window_ack parser
  const parsedAck = readObjectWindowAck({
    sessionId: parsedOffer.sessionId,
    generation: parsedOffer.generation,
    correlationId: parsedOffer.correlationId,
    kind: "window_ack",
    payload: {
      attemptId: parsedOffer.payload.attemptId,
      transferId: parsedOffer.payload.transferId,
      windowIndex: 0,
      offset: "0",
      length: MAX_OBJECT_RESPONSE_BYTES,
      windowSha256: windowSha,
      status: "accepted",
    },
  });
  assert.equal(parsedAck.kind, "window_ack");
  assert.equal(parsedAck.payload.status, "accepted");

  // Deadlines match Decision B constants and clamp ticket expiry to min(15s, windowDeadline, attemptDeadline)
  assert.equal(MULTI_WINDOW_ATTEMPT_DEADLINE_MS, 120_000);
  assert.equal(MULTI_WINDOW_WINDOW_DEADLINE_MS, 20_000);
  assert.equal(MULTI_WINDOW_TICKET_TTL_MS, 15_000);
  assert.equal(MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS, 20_000);

  const now = 1_000_000;
  assert.equal(
    computeWindowTicketExpiry(now, now + 20_000, now + 120_000),
    now + 15_000,
  );
  assert.equal(
    computeWindowTicketExpiry(now, now + 8_000, now + 120_000),
    now + 8_000,
  );
  assert.equal(
    computeWindowTicketExpiry(now, now + 20_000, now + 5_000),
    now + 5_000,
  );
});

test("buildWindowDownloadHeaders & verifyWindowDownloadHeaders reject empty non-zero windows and full-object digest mismatch", () => {
  const windowSha = sha256Hex("window-only");
  const fullSha = sha256Hex("full-object");

  assert.throws(
    () =>
      buildWindowDownloadHeaders({
        offset: 0,
        length: 0,
        totalLength: 16,
        generation: 1,
        windowSha256: sha256Hex(""),
        objectSha256: fullSha,
      }),
    /invalid|bounds/iu,
  );

  assert.throws(
    () =>
      buildWindowDownloadHeaders({
        offset: 0,
        length: 16,
        totalLength: 16,
        generation: 1,
        windowSha256: windowSha,
        objectSha256: fullSha,
      }),
    /invalid|bounds/iu,
  );

  const singleWindow = buildWindowDownloadHeaders({
    offset: 0,
    length: 16,
    totalLength: 16,
    generation: 2,
    windowSha256: fullSha,
    objectSha256: fullSha,
  });
  assert.equal(singleWindow.range, "bytes=0-15");
  assert.equal(singleWindow.contentRange, "bytes 0-15/16");
  assert.equal(
    verifyWindowDownloadHeaders(singleWindow, {
      offset: 0,
      length: 16,
      totalLength: 16,
      windowSha256: fullSha,
      objectSha256: fullSha,
    }),
    true,
  );
  assert.equal(
    verifyWindowDownloadHeaders(singleWindow, {
      offset: 0,
      length: 0,
      totalLength: 16,
      windowSha256: fullSha,
      objectSha256: fullSha,
    }),
    false,
  );
  assert.equal(
    verifyWindowDownloadHeaders(singleWindow, {
      offset: 0,
      length: 16,
      totalLength: 16,
      windowSha256: windowSha,
      objectSha256: fullSha,
    }),
    false,
  );
});

test("readObjectWindowOffer and readObjectWindowAck reject malformed frames, mismatched full-window digests, and invalid ack reasons", () => {
  const sha = sha256Hex("payload");
  const otherSha = sha256Hex("other");
  const baseOffer = {
    sessionId: randomUUID(),
    generation: "1",
    correlationId: randomUUID(),
    kind: "window_offer" as const,
    payload: {
      attemptId: randomUUID(),
      transferId: randomUUID(),
      operation: "uploadRuntimeObject" as const,
      direction: "toHost" as const,
      windowIndex: 0,
      offset: "0",
      length: 7,
      windowSha256: sha,
      totalLength: 7,
      objectSha256: sha,
      expiresAt: new Date(Date.now() + 15_000).toISOString(),
      nonce: "nonce_0123456789abcdef",
    },
  };

  assert.equal(readObjectWindowOffer(baseOffer).payload.length, 7);

  for (const invalidOffer of [
    null,
    { ...baseOffer, extra: true },
    { ...baseOffer, sessionId: "not-a-uuid" },
    { ...baseOffer, payload: { ...baseOffer.payload, length: 0, totalLength: 7 } },
    { ...baseOffer, payload: { ...baseOffer.payload, windowSha256: otherSha } },
    { ...baseOffer, payload: { ...baseOffer.payload, nonce: "short" } },
    { ...baseOffer, payload: { ...baseOffer.payload, expiresAt: "not-a-date" } },
    { ...baseOffer, payload: { ...baseOffer.payload, offset: "1" } },
  ]) {
    assert.throws(() => readObjectWindowOffer(invalidOffer));
  }

  const baseAck = {
    sessionId: baseOffer.sessionId,
    generation: "1",
    correlationId: baseOffer.correlationId,
    kind: "window_ack" as const,
    payload: {
      attemptId: baseOffer.payload.attemptId,
      transferId: baseOffer.payload.transferId,
      windowIndex: 0,
      offset: "0",
      length: 7,
      windowSha256: sha,
      status: "failed" as const,
    },
  };

  assert.equal(
    readObjectWindowAck({
      ...baseAck,
      payload: { ...baseAck.payload, reason: "window_digest_mismatch_01" },
    }).payload.reason,
    "window_digest_mismatch_01",
  );

  for (const invalidAck of [
    { ...baseAck, extra: 1 },
    { ...baseAck, payload: { ...baseAck.payload, status: "unknown" } },
    { ...baseAck, payload: { ...baseAck.payload, reason: "" } },
    { ...baseAck, payload: { ...baseAck.payload, reason: "BadUpperCase" } },
    { ...baseAck, payload: { ...baseAck.payload, reason: "has space" } },
    { ...baseAck, payload: { ...baseAck.payload, reason: "has-dash" } },
    { ...baseAck, payload: { ...baseAck.payload, reason: "a".repeat(129) } },
  ]) {
    assert.throws(() => readObjectWindowAck(invalidAck));
  }
});

test("eob2 WSS authorization accepts case-insensitive UUIDs matching UUID_PATTERN and verifies Ed25519 signatures", () => {
  const sha = sha256Hex("wss-window");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const upperTransferId = randomUUID().toUpperCase();
  const offer = readObjectWindowOffer({
    sessionId: randomUUID().toUpperCase(),
    generation: "3",
    correlationId: randomUUID(),
    kind: "window_offer",
    payload: {
      attemptId: randomUUID(),
      transferId: upperTransferId,
      operation: "uploadRuntimeObject",
      direction: "toHost",
      windowIndex: 0,
      offset: "0",
      length: 10,
      windowSha256: sha,
      totalLength: 10,
      objectSha256: sha,
      expiresAt: new Date(Date.now() + 15_000).toISOString(),
      nonce: "nonce_0123456789abcdef",
    },
  });

  const header = objectWindowWssAuthorization(offer, privateKey);
  const parsed = readObjectWindowWssAuthorization(header);
  assert.ok(parsed);
  assert.equal(parsed.version, 2);
  assert.equal(parsed.id, upperTransferId);
  assert.equal(
    verifyObjectWindowWssAuthorization(offer, parsed.signature, publicKey),
    true,
  );
  assert.equal(
    verifyObjectWindowWssAuthorization(
      { ...offer, payload: { ...offer.payload, nonce: "nonce_fedcba9876543210" } },
      parsed.signature,
      publicKey,
    ),
    false,
  );
  assert.equal(readObjectWindowWssAuthorization(undefined), undefined);
  assert.equal(
    readObjectWindowWssAuthorization(`Bearer eob1.${upperTransferId}.${parsed.signature}`),
    undefined,
  );
  assert.equal(
    readObjectWindowWssAuthorization(`Bearer eob2.not-a-valid-uuid-at-all-000000000000.${parsed.signature}`),
    undefined,
  );
});

test("window offer and header helpers reject non-canonical expiresAt, malformed SHA-256, and non-positive generation", () => {
  const sha = sha256Hex("valid-window");
  const baseOffer = {
    sessionId: randomUUID(),
    generation: "1",
    correlationId: randomUUID(),
    kind: "window_offer" as const,
    payload: {
      attemptId: randomUUID(),
      transferId: randomUUID(),
      operation: "uploadRuntimeObject" as const,
      direction: "toHost" as const,
      windowIndex: 0,
      offset: "0",
      length: 12,
      windowSha256: sha,
      totalLength: 12,
      objectSha256: sha,
      expiresAt: new Date(Date.now() + 15_000).toISOString(),
      nonce: "nonce_0123456789abcdef",
    },
  };
  for (const badExpiry of ["2026", "1", "2026-12-18T12:00:00Z"]) {
    assert.throws(
      () => readObjectWindowOffer({ ...baseOffer, payload: { ...baseOffer.payload, expiresAt: badExpiry } }),
      /Invalid runtime object window offer/,
    );
  }
  assert.throws(
    () => buildWindowDownloadHeaders({ offset: 0, length: 12, totalLength: 12, generation: 0, windowSha256: sha, objectSha256: sha }),
    /Invalid window download header bounds/,
  );
  assert.throws(
    () => buildWindowDownloadHeaders({ offset: 0, length: 12, totalLength: 12, generation: 1, windowSha256: "not-hex", objectSha256: sha }),
    /Invalid window download header bounds/,
  );
  const validHeaders = buildWindowDownloadHeaders({
    offset: 0,
    length: 12,
    totalLength: 12,
    generation: 1,
    windowSha256: sha,
    objectSha256: sha,
  });
  assert.equal(
    verifyWindowDownloadHeaders(validHeaders, {
      offset: 0,
      length: 12,
      totalLength: 12,
      windowSha256: "not-hex",
      objectSha256: sha,
    }),
    false,
  );
});
