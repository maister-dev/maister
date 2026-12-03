import type { DefaultTreeAdapterTypes } from "parse5";

import { parseFragment } from "parse5";

const tags = new Set([
  "a",
  "article",
  "aside",
  "b",
  "button",
  "blockquote",
  "br",
  "caption",
  "code",
  "dd",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "i",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "small",
  "span",
  "strong",
  "style",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);
const excluded = new Set([
  "script",
  "template",
  "noscript",
  "iframe",
  "object",
  "embed",
  "audio",
  "video",
  "svg",
  "math",
  "title",
  "meta",
  "link",
  "base",
]);
const safeAttributes = new Set([
  "class",
  "style",
  "dir",
  "lang",
  "colspan",
  "rowspan",
  "scope",
]);
const labelTags = new Set([
  "a",
  "button",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "p",
  "span",
  "td",
  "th",
]);
const maxTargets = 100;

export interface PreviewTarget {
  id: string;
  label: string;
}

export type StaticPreviewRaster = Readonly<{
  mediaType: "image/png" | "image/jpeg";
  base64: string;
}>;

const htmlNamespace = "http://www.w3.org/1999/xhtml";
const voidTags = new Set(["br", "hr"]);

type ChildNode = DefaultTreeAdapterTypes.ChildNode;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function parseStaticPreview(html: string, rasters?: ReadonlyMap<string, StaticPreviewRaster>): {
  markup: string;
  targets: PreviewTarget[];
} {
  const targets: PreviewTarget[] = [];

  function render(
    node: ChildNode,
    depth: number,
  ): { markup: string; text: string } {
    if (depth > 64) return { markup: "", text: "" };
    if ("value" in node)
      return { markup: escapeHtml(node.value), text: node.value };
    if (
      !("tagName" in node) ||
      node.namespaceURI !== htmlNamespace ||
      excluded.has(node.tagName)
    )
      return { markup: "", text: "" };

    const tag = node.tagName;
    if (tag === "img") {
      const src = node.attrs.find(({ name }) => name === "src")?.value;
      const alt = node.attrs.find(({ name }) => name === "alt")?.value ?? "";
      const raster = src && rasters?.get(src);
      return raster ? {
        markup: `<img src="data:${raster.mediaType};base64,${escapeHtml(raster.base64)}" alt="${escapeHtml(alt)}">`,
        text: alt,
      } : { markup: "", text: "" };
    }
    const children = node.childNodes.map((child) => render(child, depth + 1));
    const text = children.map((child) => child.text).join("");
    const markup = children.map((child) => child.markup).join("");

    if (!tags.has(tag)) return { markup, text };

    const attributes = node.attrs
      .filter(({ name }) => safeAttributes.has(name))
      .map(({ name, value }) => ` ${name}="${escapeHtml(value)}"`);

    if (tag === "style") {
      return { markup: `<style>${text.replaceAll("<", "")}</style>`, text: "" };
    }
    const label = text.trim().replace(/\s+/g, " ").slice(0, 96);

    if (label && labelTags.has(tag) && targets.length < maxTargets) {
      const id = String(targets.length + 1);

      targets.push({ id, label });
      attributes.push(` data-product-preview-target="${id}"`);
    }
    const opening = `<${tag}${attributes.join("")}>`;

    return {
      markup: voidTags.has(tag) ? opening : `${opening}${markup}</${tag}>`,
      text: tag === "br" ? "\n" : text,
    };
  }
  const fragment = parseFragment(html, { scriptingEnabled: false });

  return {
    markup: fragment.childNodes
      .map((child) => render(child, 0).markup)
      .join(""),
    targets,
  };
}

export function buildStaticPreview(
  html: string,
  channel: string,
): {
  document: string;
  targets: PreviewTarget[];
} {
  const { markup, targets } = parseStaticPreview(html);
  const nonce = channel.replace(/[^A-Za-z0-9]/g, "");

  if (!nonce) throw new Error("Preview channel is required");
  const bridge = `document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-product-preview-target]");
    if (!target) return;
    parent.postMessage({channel:${JSON.stringify(nonce)}, id:target.dataset.productPreviewTarget}, "*");
  });`;

  return {
    targets,
    document: `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">${markup}<script nonce="${nonce}">${bridge}</script>`,
  };
}
