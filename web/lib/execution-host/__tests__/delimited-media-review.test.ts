import { describe, expect, it } from "vitest";

import { passiveMediaTypeForPath } from "../../../../runtime/passive-media-profile";

import { validatePassiveMedia } from "../media-representation";
import { readDelimitedTable } from "@/lib/media-review/delimited-table";

describe("UT-MRV-03 delimited review", () => {
  it.each([
    ["report.csv", "text/csv", 'item,description\r\n=1+1,"a,b\nsecond line"'],
    [
      "report.tsv",
      "text/tab-separated-values",
      'item\tdescription\n=1+1\t"a\tb"',
    ],
  ] as const)(
    "classifies %s without rewriting its text",
    async (name, type, text) => {
      expect(passiveMediaTypeForPath(name)).toBe(type);
      const input = Buffer.from(text);

      await expect(validatePassiveMedia(input, type)).resolves.toMatchObject({
        kind: "delimited",
        mediaType: type,
        bytes: input,
        truncated: false,
      });
    },
  );

  it("keeps quoted values, empty cells and formula-like literal text", () => {
    expect(
      readDelimitedTable(
        'name,notes,score\r\ntext,"a,b\n""quoted""",\r\n=1+1,,2',
        "text/csv",
      ),
    ).toEqual({
      state: "ready",
      columns: 3,
      rows: [
        ["name", "notes", "score"],
        ["text", 'a,b\n"quoted"', ""],
        ["=1+1", "", "2"],
      ],
    });
  });

  it.each([
    ['"unclosed', "malformed"],
    ['"closed"but damaged', "malformed"],
    ["x,".repeat(32) + "extra", "too_large"],
    ["x".repeat(4_097), "too_large"],
    ["x\n".repeat(1_000) + "extra", "too_large"],
  ] as const)("classifies a bounded table as %s", (input, state) => {
    expect(readDelimitedTable(input, "text/csv")).toEqual({ state });
  });
});
