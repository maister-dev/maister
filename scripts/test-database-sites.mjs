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

// These are lexical leads. An enclosing case is evidence for a title ID,
// whereas a shared writer must be traced through its callers before migration.
const fixtureTables = new Map([
  "runs", "tasks", "users", "projects", "projectMembers", "platformAcpRunners",
  "executionAssignments", "executionHosts", "runSessions", "nodeAttempts",
  "scratchRuns", "workspaces", "hitlRequests", "agents", "packageInstalls",
  "projectPackageAttachments", "flowRevisions", "flows",
].map(name => [name, name.replace(/[A-Z]/g, char => "_" + char.toLowerCase())]));
const sqlTables = new Set(fixtureTables.values());
const insertTable = /\binsert\s+into\s+(?:"?public"?\s*\.\s*)?"?(\w+)"?(?=\s|\(|$)/gi;

function writeOwner(node, idPattern) {
  let scope = "shared";
  const ids = new Set();
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (!ts.isCallExpression(parent)) continue;
    let fn = parent.expression;
    while (ts.isCallExpression(fn) || ts.isPropertyAccessExpression(fn)) {
      if (ts.isPropertyAccessExpression(fn) && ts.isIdentifier(fn.expression) &&
          fn.expression.text === "test" && ["beforeEach", "beforeAll", "afterEach", "afterAll", "describe"].includes(fn.name.text)) {
        fn = fn.name;
        break;
      }
      fn = fn.expression;
    }
    if (!ts.isIdentifier(fn)) continue;
    const callee = fn.text;
    if (["beforeEach", "beforeAll", "afterEach", "afterAll"].includes(callee)) {
      // The hook belongs to its enclosing suites, never to a sibling case.
      if (scope === "shared") scope = callee;
      continue;
    }
    if (!["it", "test", "describe"].includes(callee)) continue;
    const title = parent.arguments[0];
    if (!title) continue;
    if (callee !== "describe" && scope === "shared") scope = "case";
    // Only literal text is evidence. Never evaluate parameter expressions.
    const text = ts.isStringLiteralLike(title) ? title.text :
      ts.isTemplateExpression(title) ? title.head.text : "";
    for (const id of text.match(idPattern) ?? []) ids.add(id);
  }
  return { scope, ids: [...ids].sort() };
}

// Follow only directly bound local functions. Cross-file, callback and
// computed dispatch still need review. Keep shared writes distinct from
// writes physically inside a test even when only one caller is visible.
function enclosingWriter(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent)) return parent;
    if (ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) {
      const binding = parent.parent;
      if (ts.isVariableDeclaration(binding) && ts.isIdentifier(binding.name)) return binding;
      if (ts.isPropertyAssignment(binding) && ts.isObjectLiteralExpression(binding.parent)) {
        const call = binding.parent.parent;
        if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) &&
            call.expression.name.text === "extend") return binding;
      }
    }
  }
}

// Match a test-scoped Playwright fixture only when this exact extended test
// requests it. A renamed binding still requests the original property.
function requestedFixtures(call, declaration) {
  const setup = ts.isVariableDeclaration(declaration) && declaration.initializer;
  if (!setup || !ts.isCallExpression(setup) || !ts.isPropertyAccessExpression(setup.expression) ||
      setup.expression.name.text !== "extend") return [];
  const fixtures = setup.arguments[0];
  const callback = call.arguments[1];
  if (!fixtures || !ts.isObjectLiteralExpression(fixtures) || !callback ||
      !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return [];
  const pattern = callback.parameters[0]?.name;
  if (!pattern || !ts.isObjectBindingPattern(pattern)) return [];
  const names = new Set(pattern.elements.filter(element => !element.dotDotDotToken)
    .map(element => (element.propertyName ?? element.name).text));
  return fixtures.properties.filter(field => ts.isPropertyAssignment(field) &&
    ts.isIdentifier(field.name) && names.has(field.name.text));
}

function localCallIndex(tree, checker) {
  const calls = new Map();
  function record(declaration, site) {
    if (!declaration) return;
    if (!calls.has(declaration)) calls.set(declaration, []);
    calls.get(declaration).push(site);
  }
  function add(identifier, site) {
    const symbol = checker.getSymbolAtLocation(identifier);
    const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    record(declaration, site);
    if (declaration && identifier.text === "test" && ts.isCallExpression(site)) {
      for (const fixture of requestedFixtures(site, declaration)) record(fixture, identifier);
    }
  }
  function visit(node) {
    // A locally returned callback is provisioned by its factory. This link
    // establishes setup ownership, not execution of the injected callback.
    if (ts.isReturnStatement(node) && node.expression && ts.isObjectLiteralExpression(node.expression)) {
      for (const field of node.expression.properties) {
        if (ts.isShorthandPropertyAssignment(field))
          record(checker.getShorthandAssignmentValueSymbol(field)?.valueDeclaration, field);
      }
    }
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression)) add(node.expression, node);
      // Named callbacks can be registered without a local call, e.g.
      // it.each(cases)("title", verify) or beforeEach(seed).
      const callee = node.expression;
      const each = ts.isCallExpression(callee) && ts.isPropertyAccessExpression(callee.expression) &&
        callee.expression.name.text === "each" ? callee.expression.expression : undefined;
      const registration = each ?? callee;
      if (ts.isIdentifier(registration)) {
        const name = registration.text;
        const callback = ["it", "test"].includes(name) ? node.arguments[1] :
          ["beforeAll", "beforeEach", "afterEach", "afterAll"].includes(name) ? node.arguments[0] : undefined;
        if (callback && ts.isIdentifier(callback)) add(callback, callback);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return calls;
}

function traceWriter(tree, writer, index, idPattern) {
  const pending = new Set([writer]);
  const rows = new Map();
  for (const declaration of pending) {
    for (const call of index.get(declaration) ?? []) {
      const owner = writeOwner(call, idPattern);
      if (owner.scope === "shared") {
        const outer = enclosingWriter(call);
        if (outer) pending.add(outer);
        continue;
      }
      const line = tree.getLineAndCharacterOfPosition(call.getStart(tree)).line + 1;
      const row = { line, ...owner };
      rows.set(JSON.stringify(row), row);
    }
  }
  const names = [];
  for (const declaration of pending) {
    const statement = ts.isVariableDeclaration(declaration) ? declaration.parent.parent : declaration;
    if (statement.parent === tree && statement.modifiers?.some(item => item.kind === ts.SyntaxKind.ExportKeyword)
        && declaration.name && ts.isIdentifier(declaration.name)) names.push(declaration.name.text);
  }
  return {
    callers: [...rows.values()].sort((a, b) => a.line - b.line),
    ...(names.length ? { exports: names.sort() } : {}),
  };
}

// Use the declaration, not the local spelling. Only the exported names of
// known writers can join across files. Re-exports and dynamic imports remain
// unassigned rather than borrowing IDs from an unrelated same-named helper.
export function fixtureWriterImports(file, source, idPattern, writers) {
  if (!file.startsWith("web/") || !source.includes("import")) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const consumers = [];
  let index;
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith("@/") && !specifier.startsWith(".")) continue;
    const path = specifier.startsWith("@/") ? "web/" + specifier.slice(2) : posix.join(posix.dirname(file), specifier);
    const owner = /\.m?[jt]sx?$/.test(path) ? path : path + ".ts";
    const names = writers.get(owner);
    if (!names) continue;
    for (const binding of bindings.elements) {
      const helper = (binding.propertyName ?? binding.name).text;
      if (binding.isTypeOnly || !names.has(helper)) continue;
      index ??= localCallIndex(tree, localChecker(tree));
      const { callers } = traceWriter(tree, binding, index, idPattern);
      if (callers.length) consumers.push({ owner, helper, callers });
    }
  }
  return consumers;
}

// Link only the enclosing case or a bound call. A shared helper can serve an
// unnumbered hook as well as a numbered test. Keep both facts visible.
export function fixtureWriteLinks(rows, requirements) {
  const imported = new Map();
  for (const row of rows) {
    for (const { owner, helper, callers } of row.fixtureImports) {
      const key = owner + "\0" + helper;
      const entries = imported.get(key) ?? [];
      entries.push({ path: row.path, callers });
      imported.set(key, entries);
    }
  }

  return (path, write) => {
    const consumers = new Set();
    const testIds = new Set();
    let unnumbered = false;
    function collect(file, callers) {
      for (const { ids } of callers) {
        consumers.add(file);
        if (!ids.length) unnumbered = true;
        for (const id of ids) testIds.add(id);
      }
    }
    collect(path, write.scope === "shared" ? write.callers ?? [] : [write]);
    for (const name of write.exports ?? []) {
      for (const entry of imported.get(path + "\0" + name) ?? [])
        collect(entry.path, entry.callers);
    }
    const ids = [...testIds].sort();
    const primary = new Map();
    for (const id of ids) {
      for (const ref of requirements.get(id) ?? [])
        primary.set(ref.group + "\0" + ref.id, ref);
    }
    return { consumers: [...consumers].sort(), testIds: ids, primaryFor: [...primary.values()], unnumbered };
  };
}

export function fixtureWrites(file, source, idPattern) {
  if (!/\binsert\s*(?:\(|into\b)/i.test(source)) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const writes = [];
  const callers = new Map();
  let checker;
  let index;

  function record(node, table, syntax, offset = 0) {
    const position = node.getStart(tree) + offset;
    const line = tree.getLineAndCharacterOfPosition(position).line + 1;
    const owner = writeOwner(node, idPattern);
    const writer = owner.scope === "shared" && enclosingWriter(node);
    if (writer) {
      if (!callers.has(writer)) {
        index ??= localCallIndex(tree, checker ??= localChecker(tree));
        callers.set(writer, traceWriter(tree, writer, index, idPattern));
      }
      Object.assign(owner, callers.get(writer));
    }
    writes.push({ table, syntax, line, ...owner });
  }
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "insert") {
      const target = node.arguments[0] && ts.skipOuterExpressions(node.arguments[0]);
      let name;
      if (target && ts.isIdentifier(target)) {
        checker ??= localChecker(tree);
        const binding = checker.getSymbolAtLocation(target)?.declarations?.[0];
        name = binding && ts.isImportSpecifier(binding) ? (binding.propertyName ?? binding.name).text : target.text;
      } else if (target && ts.isPropertyAccessExpression(target)) name = target.name.text;
      if (fixtureTables.has(name)) record(node.expression.name, fixtureTables.get(name), "drizzle");
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      for (const match of node.getText(tree).matchAll(insertTable)) {
        const table = match[1].toLowerCase();
        if (sqlTables.has(table)) record(node, table, "sql", match.index);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return writes;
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

// Keep the acquisition boundary explicit. Static call counts cannot establish
// how often a hook ran or whether an apparent single start was expensive.
export function databaseRetention(owner) {
  const reasons = new Set();
  for (const site of owner.databaseSites) {
    if (site.template) reasons.add("existing-template");
    else if (site.lineage === "historical") reasons.add("migration-cutoff");
    else if (site.lineage === "bare") reasons.add("caller-managed-schema");
    else reasons.add("no-qualified-clone-gain");
    if (site.storage !== "tmpfs") reasons.add("storage-policy");
    if (site.poolMax !== "default") reasons.add("connection-policy");
  }
  if (owner.independentContainers?.length) reasons.add("independent-container");
  if (owner.templateClones?.length) reasons.add("existing-template");
  if (owner.databaseChild) reasons.add("child-owned");
  if (owner.databaseWrappers?.length) reasons.add("wrapper-owned");
  if (!reasons.size) return undefined;
  if (owner.project === "qualification") reasons.add("qualification");
  if (owner.project === "darwin-isolation" ||
      owner.owners?.some(name => name === "isolation" || name === "preflight"))
    reasons.add("physical-isolation");
  for (const field of ["serverDdl", "restart", "pool", "transaction", "process"]) {
    if (owner.sites[field].length) reasons.add(field);
  }
  return [...reasons].sort();
}

// These wrappers allocate in their own modules. The caller's line identifies
// a possible acquisition, never a measured count or a second direct site.
const wrappers = new Map([
  ["startBrainTestDb", "web/lib/brain/__tests__/helpers.ts"],
  ["startDisposableDeployment", "web/lib/spaces/__tests__/disposable-deployment.ts"],
  ["startLinuxLifecycleFixture", "web/test-support/linux-lifecycle-fixture.ts"],
  ["startProductionFaultSuite", "web/test-support/production-fault-fixture.ts"],
  ["withSelectedHostCase", "web/test-support/selected-host-case.ts"],
  ["withNativeBoardHost", "web/test-support/darwin-isolation/board-host.mts"],
  ["startIsolationDatabaseCase", "web/test-support/isolation-case.ts"],
  ["startRemoteHostCase", "web/test-support/remote-agent-case.ts"],
  ["startRemoteAgentCase", "web/test-support/remote-agent-case.ts"],
  ["startDelegationCase", "web/test-support/delegation-seed.ts"],
  ["startGitDelegationCase", "web/test-support/delegation-seed.ts"],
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
