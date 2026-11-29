import { expect, it } from "vitest";

import { buildStaticPreview, parseStaticPreview } from "../static-preview";

it("preserves layout and labels while removing document metadata and active content", () => {
  const { markup, targets } = parseStaticPreview(
    '<!doctype html><html><head><title>Document metadata</title><meta name="description" content="hidden"><link href="remote"><style>p{margin:0}</style></head><body><p onclick="handler()">Line one<br>Line two</p><script>script text</script><iframe>frame text</iframe></body></html>',
  );

  expect(markup).toContain("<style>p{margin:0}</style>");
  expect(markup).toContain("Line one<br>Line two</p>");
  expect(markup).not.toMatch(
    /metadata|hidden|remote|onclick|script text|frame text/i,
  );
  expect(targets).toEqual([{ id: "1", label: "Line one Line two" }]);
});

it("caps target metadata and nesting while allowing only the scoped bridge script", () => {
  const paragraphs = Array.from(
    { length: 102 },
    (_, index) => `<p>Item ${index}</p>`,
  ).join("");
  const nested =
    "<div>".repeat(66) + "<button>Deep</button>" + "</div>".repeat(66);
  const { document, targets } = buildStaticPreview(
    paragraphs + nested,
    "test-channel",
  );

  expect(targets).toHaveLength(100);
  expect(targets.at(-1)).toEqual({ id: "100", label: "Item 99" });
  expect(document).toContain("<p>Item 101</p>");
  expect(document).not.toContain("Deep");
  expect(document).toContain(
    "default-src 'none'; script-src 'nonce-testchannel'",
  );
  expect(document.match(/<script\b/g)).toHaveLength(1);
  expect(document).toContain('<script nonce="testchannel">');
});
