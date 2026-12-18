/** A restored path may not replace an ignored path, its parent, or its descendants. */
export function overwritesIgnoredPath(
  ignored: string,
  baseline: string,
  target: string,
): boolean {
  const ignoredPaths = ignored
    .split("\0")
    .filter(Boolean)
    .map((path) => path.replace(/\/$/, ""));
  const files = new Set(ignoredPaths);
  const parents = new Set<string>();

  for (const path of ignoredPaths) {
    for (
      let end = path.indexOf("/");
      end >= 0;
      end = path.indexOf("/", end + 1)
    )
      parents.add(path.slice(0, end));
  }
  for (const path of `${baseline}\0${target}`.split("\0").filter(Boolean)) {
    let blocked = files.has(path) || parents.has(path);

    for (
      let end = path.indexOf("/");
      !blocked && end >= 0;
      end = path.indexOf("/", end + 1)
    )
      blocked = files.has(path.slice(0, end));
    if (blocked) return true;
  }
  return false;
}
