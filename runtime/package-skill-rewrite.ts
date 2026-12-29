import { posix } from "node:path";
import { isMap, isScalar, parseDocument } from "yaml";

import { MaisterError } from "./maister-error";

/** Edit scalar ranges without serializing unrelated frontmatter or changing comments. */
function projectedHeader(
  header: string,
  alias: string,
  newline: string,
  names: ReadonlyMap<string, string>,
): string {
  const document = parseDocument(header);
  if (document.errors.length || !isMap(document.contents))
    throw new MaisterError("CONFIG", `Invalid skill frontmatter for ${alias}`, {
      cause: document.errors[0],
    });
  const name = document.get("name", true);
  if (name !== undefined && (!isScalar(name) || !name.range))
    throw new MaisterError("CONFIG", `Expected scalar skill name for ${alias}`);
  const edits = [{ start: 0, end: 0, text: `name: ${alias}${newline}` }];
  if (isScalar(name) && name.range) {
    const [start, end] = name.range;
    edits[0] = {
      start,
      end,
      text: alias + (header.slice(start, end).endsWith("\n") ? newline : ""),
    };
  }
  const description = document.get("description", true);
  if (isScalar(description) && description.range) {
    const [start, end] = description.range;
    edits.push({
      start,
      end,
      text: rewriteCalls(header.slice(start, end), names),
    });
  }
  return edits
    .sort((a, b) => b.start - a.start || b.end - a.end)
    .reduce(
      (result, { start, end, text }) =>
        result.slice(0, start) + text + result.slice(end),
      header,
    );
}

function rewriteLink(
  destination: string,
  file: string,
  names: ReadonlyMap<string, string>,
): string {
  const [target] = destination.split(/[?#]/u, 1);
  if (!target || !target.startsWith(".")) return destination;
  const parent = posix.dirname(file);
  const resolved = posix.join(parent, target);
  const [sibling, ...rest] = resolved.split("/");
  const alias = names.get(sibling);
  if (!alias || sibling === file.split("/", 1)[0]) return destination;
  const from = parent.split("/").slice(1);
  const relative = posix.relative(
    posix.join("self", ...from),
    posix.join(alias, ...rest),
  );
  return (
    relative +
    (target.endsWith("/") && !relative.endsWith("/") ? "/" : "") +
    destination.slice(target.length)
  );
}

function rewriteCalls(
  line: string,
  names: ReadonlyMap<string, string>,
): string {
  return line.replace(
    /(^|[\s`([>"'])(@skill:|\/|\$)([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)(?![\w:/-]|\.[\w])/gu,
    (
      match: string,
      before: string,
      sigil: string,
      slug: string,
      offset: number,
    ) =>
      before === "(" && line[offset - 1] === "]"
        ? match
        : before + sigil + (names.get(slug) ?? slug),
  );
}

function projectedMarkdown(
  content: string,
  file: string,
  names: ReadonlyMap<string, string>,
): string {
  let fence: { marker: string; instructions: boolean } | undefined;
  return content.replace(/[^\r\n]+/gu, (line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence && marker?.startsWith(fence.marker) && line.trim() === marker) {
      fence = undefined;
      return line;
    }
    if (marker && !fence) {
      const language = line.trim().slice(marker.length).trim();
      fence = {
        marker,
        instructions: /^(?:text|plaintext|md|markdown)?$/iu.test(language),
      };
      return line;
    }
    // Explicit skill path variables also occur in bundled shell examples.
    const rooted = line.replace(
      /(\{skill-root\}\/\.\.\/|\{\{skills_dir\}\}\/)([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)(?![\w-]|\.[\w])/gu,
      (_match: string, root: string, slug: string) =>
        root + (names.get(slug) ?? slug),
    );
    if (fence && !fence.instructions) return rooted;
    const linked = rooted.replace(
      /(^|[\s`(<"'])(\.\.?\/[^\s`)"'<>\]]+)/gu,
      (_address: string, open: string, destination: string) =>
        open + rewriteLink(destination, file, names),
    );
    return rewriteCalls(linked, names);
  });
}

/** Transform a session copy only. The original bundle and executable files stay sealed. */
export function rewritePackageSkillFile(
  relativePath: string,
  bytes: Buffer,
  names: ReadonlyMap<string, string>,
  slug: string,
): Buffer {
  if (!/\.(?:md|markdown)$/iu.test(relativePath)) return bytes;
  const alias = names.get(slug);
  if (!alias)
    throw new MaisterError("CONFIG", `Missing package skill alias for ${slug}`);
  const source = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  const front =
    /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)^(---|\.\.\.)[ \t]*(?:\r?\n|$)/mu.exec(
      source,
    );
  const file = posix.join(slug, relativePath);
  if (!front || front.index !== 0)
    return Buffer.from(projectedMarkdown(source, file, names));
  const header =
    relativePath === "SKILL.md"
      ? projectedHeader(
          front[2],
          alias,
          front[1].endsWith("\r\n") ? "\r\n" : "\n",
          names,
        )
      : front[2];
  const prefix =
    front[1] + header + front[0].slice(front[1].length + front[2].length);
  return Buffer.from(
    prefix + projectedMarkdown(source.slice(front[0].length), file, names),
  );
}
