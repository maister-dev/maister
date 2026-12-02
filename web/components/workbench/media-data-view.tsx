"use client";

import type { ReactElement } from "react";
import type { DelimitedMediaType } from "../../../runtime/passive-media-profile";
import type { JsonTree } from "@/lib/media-review/json-tree";

import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { readDelimitedTable } from "@/lib/media-review/delimited-table";
import { readJsonTree, searchJsonTree } from "@/lib/media-review/json-tree";

const pageSize = 40;

function TreeNode({
  node,
  expanded,
  expandAll,
}: {
  node: JsonTree;
  expanded: boolean;
  expandAll: boolean;
}): ReactElement {
  if ("text" in node)
    return (
      <span className="break-all">
        {node.key}: {node.text}
      </span>
    );

  return (
    <details open={expanded || undefined}>
      <summary className="cursor-pointer break-all">
        {node.key} ({node.children.length})
      </summary>
      <ul className="ml-4 space-y-1 border-l border-line pl-2">
        {node.children.map((child) => (
          <li key={child.key}>
            <TreeNode node={child} expanded={expandAll} expandAll={expandAll} />
          </li>
        ))}
      </ul>
    </details>
  );
}

function JsonTreeView({
  root,
  query,
}: {
  root: JsonTree;
  query: string;
}): ReactElement {
  const t = useTranslations("mediaData");
  const selected = query ? searchJsonTree(root, query) : root;

  return selected ? (
    <div className="max-h-[60vh] overflow-auto rounded border border-line p-2 font-mono text-xs">
      <TreeNode
        key={query}
        node={selected}
        expanded
        expandAll={query.length > 0}
      />
    </div>
  ) : (
    <p role="status" className="text-sm text-mute">
      {t("noMatches")}
    </p>
  );
}

function DelimitedTable({
  rows,
  columns,
  query,
}: {
  rows: string[][];
  columns: number;
  query: string;
}): ReactElement {
  const t = useTranslations("mediaData");
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState<{
    column: number;
    order: "ascending" | "descending";
  }>();
  const matches = rows
    .map((cells, index) => ({ cells, index }))
    .filter(
      ({ cells }) =>
        query === "" ||
        cells.some((cell) => cell.toLowerCase().includes(query)),
    );
  if (sort)
    matches.sort((left, right) => {
      const order = (left.cells[sort.column] ?? "").localeCompare(
        right.cells[sort.column] ?? "",
      );

      return sort.order === "ascending" ? order : -order;
    });
  const pages = Math.max(1, Math.ceil(matches.length / pageSize));
  const current = Math.min(page, pages - 1);
  const shown = matches.slice(current * pageSize, (current + 1) * pageSize);
  if (!shown.length)
    return (
      <p role="status" className="text-sm text-mute">
        {t("noMatches")}
      </p>
    );

  return (
    <div className="grid min-w-0 gap-2">
      <div className="max-h-[55vh] overflow-auto rounded border border-line">
        <table className="w-full text-left text-xs">
          <thead className="bg-ivory">
            <tr>
              {Array.from({ length: columns }, (_, column) => (
                <th
                  key={column}
                  scope="col"
                  aria-sort={sort?.column === column ? sort.order : undefined}
                >
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setPage(0);
                      setSort({
                        column,
                        order:
                          sort?.column === column && sort.order === "ascending"
                            ? "descending"
                            : "ascending",
                      });
                    }}
                  >
                    {t("column", { column: column + 1 })}
                  </Button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map(({ cells, index }) => (
              <tr key={index} className="border-t border-line">
                {Array.from({ length: columns }, (_, column) => (
                  <td
                    key={column}
                    className="min-w-20 max-w-80 whitespace-pre-wrap break-all p-2"
                  >
                    {cells[column]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pages > 1 ? (
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            disabled={current === 0}
            onClick={() => setPage(current - 1)}
          >
            {t("previous")}
          </Button>
          <span role="status" className="text-xs">
            {t("page", { page: current + 1, pages })}
          </span>
          <Button
            size="sm"
            disabled={current === pages - 1}
            onClick={() => setPage(current + 1)}
          >
            {t("next")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function MediaDataView({
  text,
  mediaType,
  truncated,
}: Readonly<{
  text: string;
  mediaType: "application/json" | DelimitedMediaType;
  truncated: boolean;
}>): ReactElement {
  const t = useTranslations("mediaData");
  const [raw, setRaw] = useState(false);
  const [search, setSearch] = useState("");
  const tree = useMemo(
    () =>
      !truncated && mediaType === "application/json"
        ? readJsonTree(text)
        : null,
    [mediaType, text, truncated],
  );
  const table = useMemo(
    () =>
      !truncated && mediaType !== "application/json"
        ? readDelimitedTable(text, mediaType)
        : null,
    [mediaType, text, truncated],
  );
  const available = tree?.state === "ready" || table?.state === "ready";
  const query = search.trim().toLowerCase();

  return (
    <div className="grid min-w-0 gap-2">
      {available ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            aria-pressed={!raw}
            onClick={() => setRaw(false)}
          >
            {t(tree ? "tree" : "table")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            aria-pressed={raw}
            onClick={() => setRaw(true)}
          >
            {t("raw")}
          </Button>
          {!raw ? (
            <input
              type="search"
              value={search}
              maxLength={128}
              onChange={(event) => setSearch(event.currentTarget.value)}
              className="min-w-0 rounded border border-line bg-paper px-2 py-1 text-sm"
              aria-label={t("search")}
              placeholder={t("search")}
            />
          ) : null}
        </div>
      ) : (
        <p role="status" className="text-sm text-mute">
          {t(
            truncated
              ? "truncated"
              : tree?.state === "too_large" || table?.state === "too_large"
                ? "tooLarge"
                : "malformed",
          )}
        </p>
      )}
      {!available || raw ? (
        <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-all text-xs">
          {text}
        </pre>
      ) : tree?.state === "ready" ? (
        <JsonTreeView root={tree.root} query={query} />
      ) : table?.state === "ready" ? (
        <DelimitedTable
          key={query}
          rows={table.rows}
          columns={table.columns}
          query={query}
        />
      ) : null}
    </div>
  );
}
