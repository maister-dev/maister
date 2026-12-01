export const MAX_PAGE_CURSOR_LENGTH = 2048;

export type BrowserPageCursor = Readonly<{
  present: boolean;
  malformed: boolean;
  value?: string;
}>;

export function parseBrowserPageCursor(
  input: string | readonly string[] | undefined,
): BrowserPageCursor {
  const values = typeof input === "string" ? [input] : (input ?? []);
  const [value] = values;
  const present = values.length > 0;
  const valid =
    values.length === 1 &&
    value !== undefined &&
    value.length > 0 &&
    value.length <= MAX_PAGE_CURSOR_LENGTH;

  return {
    present,
    malformed: present && !valid,
    value: valid ? value : undefined,
  };
}
