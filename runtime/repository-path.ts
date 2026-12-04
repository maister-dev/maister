/** A literal, relative Git path without boundary-changing segments or controls. */
export function isLiteralRepositoryPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 4096 &&
    !/[\\:\u0000-\u001f\u007f\ufffd]/u.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}
