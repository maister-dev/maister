import { readFileSync, readdirSync } from "node:fs";
import { posix, resolve, sep } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

import { sharedRouteInventory } from "./fixtures/privacy-routes";

const web = resolve(__dirname, "../../..");
const alwaysScannedRoots = new Set([
  "runs",
  "admin",
  "scratch-runs",
  "inbox",
  "specialists",
  "specialist-assignments",
  "activity",
  "attention",
]);
const runReferencePattern =
  /\bruns\b|lib\/runs\/|lib\/queries\/run|lib\/agents\/|lib\/scratch-runs\/|agent-conversations/;
const verb = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;

function exportedMethods(source: ts.SourceFile): string[] {
  const methods = new Set<string>();
  const record = (name: ts.Node | undefined): void => {
    if (name && ts.isIdentifier(name) && verb.test(name.text))
      methods.add(name.text);
  };
  for (const node of source.statements) {
    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.exportClause &&
      ts.isNamedExports(node.exportClause)
    ) {
      for (const item of node.exportClause.elements)
        if (!item.isTypeOnly) record(item.name);
    } else if (
      ts.canHaveModifiers(node) &&
      ts
        .getModifiers(node)
        ?.some((item) => item.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      if (ts.isFunctionDeclaration(node)) record(node.name);
      if (ts.isVariableStatement(node)) {
        for (const declaration of node.declarationList.declarations)
          record(declaration.name);
      }
    }
  }
  return [...methods].sort();
}

// Keep the owner edge even when Next only re-exports the handler or loads it lazily.
function inspectRoute(file: string): readonly [string, readonly string[]] {
  const body = readFileSync(resolve(web, file), "utf8");
  const source = ts.createSourceFile(file, body, ts.ScriptTarget.Latest);
  const imports = new Set<string>();
  const methods = exportedMethods(source);
  function inspect(node: ts.Node): void {
    let specifier: ts.Expression | undefined;
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      specifier = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      specifier = node.moduleSpecifier;
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      specifier = node.arguments[0];
    }
    if (specifier) {
      if (!ts.isStringLiteralLike(specifier))
        throw new Error(`Classify dynamic Run dependency at ${file}`);
      const path = specifier.text;
      if (path.startsWith("@/")) imports.add(path.slice(2));
      if (path.startsWith("."))
        imports.add(posix.join(posix.dirname(file), path));
    }
    ts.forEachChild(node, inspect);
  }
  inspect(source);
  if (!methods.length) throw new Error(`Missing exported verbs at ${file}`);
  return [
    `${methods.join("/")} ${file.slice("app/api/".length, -"/route.ts".length)}`,
    [...imports].sort(),
  ];
}

it("requires a current privacy classification for every shared route and its imported owners", () => {
  const live = new Map<string, readonly string[]>();
  const apiDir = "app/api";

  for (const file of readdirSync(resolve(web, apiDir), {
    recursive: true,
    encoding: "utf8",
  })) {
    const path = file.split(sep).join("/");

    if (posix.basename(path) !== "route.ts") continue;
    const top = path.split("/")[0] ?? "";
    const full = posix.join(apiDir, path);
    const inCoreRoot =
      alwaysScannedRoots.has(top) ||
      path.startsWith("v1/ext/") ||
      // Task creation reaches Run admission through the task service.
      path === "projects/[slug]/tasks/route.ts";

    if (
      !inCoreRoot &&
      !runReferencePattern.test(readFileSync(resolve(web, full), "utf8"))
    )
      continue;
    const [key, imports] = inspectRoute(full);

    live.set(key, imports);
  }
  const classified = new Set<string>();
  for (const group of sharedRouteInventory) {
    const owners = new Set<string>();
    for (const key of group.handlers) {
      if (classified.has(key))
        throw new Error(`Duplicate privacy classification for ${key}`);
      classified.add(key);
      for (const dependency of live.get(key) ?? []) owners.add(dependency);
    }
    expect
      .soft([...owners].sort(), `${group.kind}: ${group.rationale}`)
      .toEqual(group.owners);
  }
  const missing = [...live.keys()].filter((key) => !classified.has(key)).sort();
  const stale = [...classified].filter((key) => !live.has(key)).sort();
  expect({ missing, stale }).toEqual({ missing: [], stale: [] });
});
