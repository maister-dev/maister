export interface RedactionResult {
  text: string;
  redactions: number;
  kinds: string[];
}

// A conservative, recorded redaction pass over captured evidence text (D9). This
// is defense-in-depth over the already access-controlled store — never the sole
// boundary. It masks host absolute paths and secret-shaped tokens and RECORDS the
// count/kinds so coverage is honest ("redacted" is a first-class coverage class,
// not a silent edit).
export function redactEvidenceText(
  text: string,
  opts: { hostPaths?: string[] } = {},
): RedactionResult {
  let redactions = 0;
  const kinds = new Set<string>();
  let out = text;

  // 1. Explicit host paths passed by the caller (repo/worktree/parent roots) —
  //    literal, longest-first so a nested worktree path masks before its parent.
  const hostPaths = [...(opts.hostPaths ?? [])]
    .filter((p) => p && p.length > 1)
    .sort((a, b) => b.length - a.length);

  for (const hostPath of hostPaths) {
    const escaped = hostPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(escaped, "g");

    out = out.replace(re, () => {
      redactions += 1;
      kinds.add("host_path");

      return "[REDACTED_PATH]";
    });
  }

  // 2. Generic host filesystem roots that could leak a private path even when the
  //    exact project root was not supplied.
  out = out.replace(
    /(?:\/Users\/[^\s"':)\]]+|\/home\/[^\s"':)\]]+|\/private\/(?:tmp|var)\/[^\s"':)\]]+|\/var\/folders\/[^\s"':)\]]+)/g,
    () => {
      redactions += 1;
      kinds.add("host_path");

      return "[REDACTED_PATH]";
    },
  );

  // 3. Secret-shaped tokens. Conservative, high-signal patterns only so real diff
  //    content is not mangled. Group-less patterns replace with the bare marker —
  //    on a pattern without a capture group, a positional replacer arg is the
  //    numeric match OFFSET, which must never be baked into sealed evidence.
  const bareSecretPatterns: Array<{ kind: string; re: RegExp }> = [
    { kind: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/g },
    { kind: "openai_key", re: /\bsk-[A-Za-z0-9]{20,}\b/g },
    { kind: "slack_token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
    { kind: "github_token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  ];

  for (const { kind, re } of bareSecretPatterns) {
    out = out.replace(re, () => {
      redactions += 1;
      kinds.add(kind);

      return "[REDACTED_SECRET]";
    });
  }

  // The one pattern WITH a capture group: the assignment prefix is preserved so
  // the redacted evidence still shows WHAT was assigned.
  out = out.replace(
    /((?:api[_-]?key|secret|token|password|passwd|authorization|bearer)["'\s:=]+)([A-Za-z0-9._\-]{16,})/gi,
    (_full: string, prefix: string) => {
      redactions += 1;
      kinds.add("assigned_secret");

      return `${prefix}[REDACTED_SECRET]`;
    },
  );

  return { text: out, redactions, kinds: [...kinds].sort() };
}
