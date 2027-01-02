import { describe, expect, it } from "vitest";

import { computeBoundResultArtifactSetToken } from "@/lib/run-results/retained-result-digest";

describe("retained report artifact versions", () => {
  const sha256 = "a".repeat(64);
  const report = { id: "report", kind: "report", validity: "current" };
  const refs = [{ artifactId: report.id, sha256: null }];

  it("refuses bare IDs for implicit reports, explicit references and mixed sets", () => {
    const other = { ...report, id: "versioned", hash: sha256 };
    const hashMismatch = {
      ok: false,
      reason: "artifact_hash_mismatch",
      artifactId: report.id,
    } as const;

    expect(computeBoundResultArtifactSetToken([], [report])).toEqual(
      hashMismatch,
    );
    expect(computeBoundResultArtifactSetToken(refs, [report])).toEqual(
      hashMismatch,
    );
    expect(computeBoundResultArtifactSetToken([], [other, report])).toEqual(
      hashMismatch,
    );
  });

  it("requires an unambiguous digest that agrees with a pinned reference", () => {
    const row = { ...report, locator: { sha256 } };
    const hashMismatch = {
      ok: false,
      reason: "artifact_hash_mismatch",
      artifactId: report.id,
    } as const;

    expect(computeBoundResultArtifactSetToken(refs, [row])).toEqual({
      ok: true,
      required: true,
      token: `report:${sha256}`,
    });
    expect(
      computeBoundResultArtifactSetToken(refs, [{ ...report, hash: "invalid" }]),
    ).toEqual(hashMismatch);
    expect(
      computeBoundResultArtifactSetToken(refs, [
        { ...row, hash: "b".repeat(64) },
      ]),
    ).toEqual(hashMismatch);
    expect(
      computeBoundResultArtifactSetToken(
        [{ artifactId: report.id, sha256: "b".repeat(64) }],
        [row],
      ),
    ).toEqual(hashMismatch);
  });
});
