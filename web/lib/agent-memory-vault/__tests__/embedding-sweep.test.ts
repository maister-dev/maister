import { describe, expect, it } from "vitest";

import { averageAndNormalizeVectors } from "@/lib/agent-memory-vault/embedding-sweep";

describe("averageAndNormalizeVectors", () => {
  it("normalizes a single non-zero vector to unit L2 length", () => {
    const result = averageAndNormalizeVectors([[3, 4, 0]]);

    expect(result).toHaveLength(3);
    expect(result[0]).toBeCloseTo(0.6, 6);
    expect(result[1]).toBeCloseTo(0.8, 6);
    expect(result[2]).toBeCloseTo(0, 6);
  });

  it("mean-pools multiple vectors and L2-normalizes the result", () => {
    const result = averageAndNormalizeVectors([
      [1, 0, 0],
      [0, 1, 0],
    ]);

    const expected = 1 / Math.sqrt(2);

    expect(result).toHaveLength(3);
    expect(result[0]).toBeCloseTo(expected, 6);
    expect(result[1]).toBeCloseTo(expected, 6);
    expect(result[2]).toBeCloseTo(0, 6);
  });

  it("throws EMBEDDING_UNAVAILABLE for empty input, zero-norm mean, dimension mismatch, or non-finite values", () => {
    expect(() => averageAndNormalizeVectors([])).toThrowError(
      expect.objectContaining({ code: "EMBEDDING_UNAVAILABLE" }),
    );
    expect(() =>
      averageAndNormalizeVectors([
        [1, 0],
        [-1, 0],
      ]),
    ).toThrowError(expect.objectContaining({ code: "EMBEDDING_UNAVAILABLE" }));
    expect(() =>
      averageAndNormalizeVectors([
        [1, 0],
        [0, 1, 0],
      ]),
    ).toThrowError(expect.objectContaining({ code: "EMBEDDING_UNAVAILABLE" }));
    expect(() => averageAndNormalizeVectors([[Number.NaN, 1]])).toThrowError(
      expect.objectContaining({ code: "EMBEDDING_UNAVAILABLE" }),
    );
  });
});
