import { createRequire } from "node:module";

const ts = createRequire(new URL("../web/package.json", import.meta.url))("typescript");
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

export function databaseSites(file, source) {
  if (!source.includes("PostgresTestDb") && !source.includes("pg-container")) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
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
          cutoff: historical ? (tag && ts.isStringLiteral(tag) && /^\d{4}_\w+$/.test(tag.text) ? tag.text : "dynamic") : undefined,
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
