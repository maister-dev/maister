import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { posix } from "node:path";

const ts = createRequire(new URL("../web/package.json", import.meta.url))("typescript");
const journal = JSON.parse(readFileSync(new URL("../web/lib/db/migrations/meta/_journal.json", import.meta.url), "utf8"));
const tags = new Set(journal.entries.map(entry => entry.tag));
const helpers = new Map([
  ["startBarePostgresTestDb", "bare"],
  ["startMainPostgresTestDb", "main"],
  ["startMainPostgresTestDbUpTo", "historical"],
  ["startMainAndBrainPostgresTestDb", "main+brain"],
  ["startMainPostgresTestDbTemplate", "main"],
  ["startMainAndBrainPostgresTestDbTemplate", "main+brain"],
]);

// Never copy arbitrary argument text or credentials to an inventory.
function option(options, name, defaultValue) {
  if (!options || !ts.isObjectLiteralExpression(options)) return "dynamic";
  for (const field of [...options.properties].reverse()) {
    if (ts.isSpreadAssignment(field) || ts.isComputedPropertyName(field.name)) return "dynamic";
    if (field.name.text !== name) continue;
    if (!ts.isPropertyAssignment(field)) return "dynamic";
    const value = field.initializer;
    if (name === "storage" && ts.isStringLiteral(value) && value.text === "volume") return value.text;
    if (name === "poolMax" && ts.isNumericLiteral(value)) return Number(value.text);
    return "dynamic";
  }
  return defaultValue;
}

// Bind one local file only. A textual search can select a different test's
// same-named predecessor or mistake a shadowing parameter for a constant.
function localChecker(tree) {
  const options = { noLib: true, noResolve: true, types: [], allowJs: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === tree.fileName ? tree : undefined;
  return ts.createProgram([tree.fileName], options, host).getTypeChecker();
}

function migrationTag(value) {
  return value && ts.isStringLiteral(value) && tags.has(value.text) ? value.text : undefined;
}

function cutoffAt(tag, checker) {
  const unknown = { cutoff: "dynamic" };
  const literal = migrationTag(tag);
  if (literal) return { cutoff: literal };
  if (!tag || !ts.isIdentifier(tag)) return unknown;
  const declaration = checker().getSymbolAtLocation(tag)?.valueDeclaration;
  if (!declaration) return unknown;
  if (ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const)) {
    const value = declaration.initializer;
    const fixed = migrationTag(value);
    if (fixed) return { cutoff: fixed };
    if (value && ts.isConditionalExpression(value)) {
      const branches = [value.whenTrue, value.whenFalse].filter(branch => branch.kind !== ts.SyntaxKind.NullKeyword);
      const candidates = branches.map(migrationTag);
      if (candidates.length && candidates.every(Boolean))
        return { cutoff: "conditional", cutoffCandidates: candidates };
    }
  }
  if (!ts.isParameter(declaration)) return unknown;
  const callback = declaration.parent;
  const call = callback.parent;
  if (callback.parameters[0] !== declaration || !ts.isCallExpression(call) ||
      !ts.isCallExpression(call.expression)) return unknown;
  const each = call.expression.expression;
  const table = call.expression.arguments[0];
  if (!ts.isPropertyAccessExpression(each) || each.name.text !== "each" ||
      !ts.isIdentifier(each.expression) || !["test", "it"].includes(each.expression.text) ||
      !table || !ts.isArrayLiteralExpression(table)) return unknown;
  const candidates = table.elements.map(migrationTag);
  if (!candidates.length || !candidates.every(Boolean)) return unknown;
  return { cutoff: "parameterized", cutoffCandidates: candidates };
}

export function databaseSites(file, source) {
  if (!source.includes("PostgresTestDb") && !source.includes("pg-container")) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  let checker;
  const getChecker = () => checker ??= localChecker(tree);
  const aliases = new Map();
  const sites = [];
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.moduleSpecifier.text.endsWith("/pg-container")) continue;
    const imports = statement.importClause?.namedBindings;
    if (!imports || !ts.isNamedImports(imports)) continue;
    for (const binding of imports.elements)
      aliases.set(binding.name.text, (binding.propertyName ?? binding.name).text);
  }

  function visit(node) {
    if (ts.isCallExpression(node)) {
      const name = ts.isIdentifier(node.expression) ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined;
      const helper = aliases.get(name) ?? name;
      const lineage = helpers.get(helper);
      if (lineage) {
        const [options, tag] = node.arguments;
        const historical = lineage === "historical";
        sites.push({
          line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1,
          helper, lineage, template: helper.endsWith("Template"),
          ...(historical ? cutoffAt(tag, getChecker) : {}),
          storage: option(options, "storage", "tmpfs"),
          poolMax: option(options, "poolMax", "default"),
          writer: historical || lineage === "bare" ? "inspect-caller" : "current",
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return sites;
}

// These wrappers allocate in their own modules. The caller's line identifies
// a possible acquisition, never a measured count or a second direct site.
const wrappers = new Map([
  ["startBrainTestDb", "web/lib/brain/__tests__/helpers.ts"],
  ["startDisposableDeployment", "web/lib/spaces/__tests__/disposable-deployment.ts"],
  ["startLinuxLifecycleFixture", "web/test-support/linux-lifecycle-fixture.ts"],
  ["startProductionFaultSuite", "web/test-support/production-fault-fixture.ts"],
  ["withSelectedHostCase", "web/test-support/selected-host-case.ts"],
]);

export function databaseWrapperCalls(file, source) {
  if (![...wrappers.keys()].some(name => source.includes(name))) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const checker = localChecker(tree);
  const calls = [];
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const binding = checker.getSymbolAtLocation(node.expression)?.declarations?.[0];
      if (binding && ts.isImportSpecifier(binding)) {
        const helper = (binding.propertyName ?? binding.name).text;
        const owner = wrappers.get(helper);
        const specifier = binding.parent.parent.parent.moduleSpecifier.text;
        const path = specifier.startsWith("@/") ? "web/" + specifier.slice(2)
          : posix.join(posix.dirname(file), specifier);
        if (owner && (path === owner || path + ".ts" === owner)) {
          calls.push({ line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, helper, owner });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return calls;
}
