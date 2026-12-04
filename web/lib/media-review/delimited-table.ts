import type { DelimitedMediaType } from "../../../runtime/passive-media-profile";

const recordLimit = 1_000;
const columnLimit = 32;
const cellLimit = 4_096;

type TableResult =
  | { state: "ready"; rows: string[][]; columns: number }
  | { state: "malformed" | "too_large" };

/** Parse the displayed UTF-8 text within the table view's record and cell bounds. */
export function readDelimitedTable(
  input: string,
  mediaType: DelimitedMediaType,
): TableResult {
  const separator = mediaType === "text/csv" ? "," : "\t";
  const rows: string[][] = [];
  let columns = 0;
  let cursor = 0;

  while (cursor < input.length) {
    if (rows.length === recordLimit) return { state: "too_large" };
    const row: string[] = [];

    for (;;) {
      if (row.length === columnLimit) return { state: "too_large" };
      let cell = "";
      if (input[cursor] === '"') {
        cursor++;
        for (;;) {
          const character = input[cursor++];
          if (character === undefined) return { state: "malformed" };
          if (character === '"') {
            if (input[cursor] !== '"') break;
            cursor++;
          }
          cell += character;
          if (cell.length > cellLimit) return { state: "too_large" };
        }
      } else {
        const start = cursor;
        for (; cursor < input.length; cursor++) {
          const character = input[cursor];
          if (
            character === separator ||
            character === "\r" ||
            character === "\n"
          )
            break;
          if (character === '"') return { state: "malformed" };
          if (cursor - start === cellLimit) return { state: "too_large" };
        }
        cell = input.slice(start, cursor);
      }
      row.push(cell);

      const ending = input[cursor++];
      if (ending === separator) continue;
      if (ending === "\r" && input[cursor] === "\n") cursor++;
      if (ending !== undefined && ending !== "\r" && ending !== "\n")
        return { state: "malformed" };
      columns = Math.max(columns, row.length);
      rows.push(row);
      break;
    }
  }

  return { state: "ready", rows, columns };
}
