import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { INSTALLATION_SCOPE_TOOLS } from "../../../runtime/installation-agent-tools";
import { TOOLSETS } from "@/toolsets";
import { TOOL_SPECS, toolNamesForToolset, toolSpecForToolset } from "@/tools";
import {
  EXACT_ONLY_TOKEN_SCOPES,
  TOKEN_SCOPE_VALUES,
  PUBLIC_TOKEN_GRANTS,
  isTokenScope,
} from "../../../web/types/token-scopes";
import { isTaskLaunchTool, isVersionedTaskLaunchTool, TASK_LAUNCH_V2_MEDIA_TYPE } from "@/task-launch-tools";
import {
  catalogErrors, CONDITIONAL_OPERATIONS, DESIGNED_BINDINGS, EXCLUSIONS, TOOL_OP, validateOperationManifest,
} from "@/operation-manifest";
import { parseKnowledgeToolArguments } from "@/knowledge-tools";

// Contract guard: the MCP facade `TOOL_SPECS` are a HAND-MAINTAINED mirror of
// the ext route zod schemas, and `dispatchTool` silently drops unknown args —
// so a route-side schema change that is not swept into the facade produces a
// SILENT capability gap (patch 2026-07-02-11.12). This test anchors every tool
// on the canonical external OpenAPI (docs R3: "API specs are the source of
// truth for the surface"), which the routes are themselves contract-tested and
// redocly-linted against. A drift on EITHER side (a tool that omits/ghosts a
// field, a wrong enum/type, a stale spec) trips this test — closing the gap the
// prevention note left open.

const here = dirname(fileURLToPath(import.meta.url));
const OPENAPI_PATH = resolve(
  here,
  "../../../docs/api/external/operations.openapi.yaml",
);

type JsonSchema = {
  type?: string | string[];
  enum?: unknown[];
  nullable?: boolean;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  allOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  additionalProperties?: boolean | JsonSchema;
  propertyNames?: JsonSchema;
  "x-propertyNames"?: JsonSchema;
  "x-maister-mcp-server-owned"?: boolean;
  maxProperties?: number;
  $ref?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  exclusiveMinimum?: boolean | number;
  const?: unknown;
};

// Bounds the facade must mirror when the spec declares them — a bounds-only
// drift (tool max 200 vs spec max 100) is as silent as a type drift.
const MIRRORED_BOUNDS = [
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
] as const;

function inclusiveMinimum(schema: JsonSchema): number | undefined {
  if (
    schema.type === "integer" &&
    typeof schema.exclusiveMinimum === "number"
  ) {
    return Math.floor(schema.exclusiveMinimum) + 1;
  }

  return schema.minimum;
}

// Compare the generated draft-07 inputs with OpenAPI's nullable/ref syntax,
// keeping every execution-policy restriction in the transport contract.
function inputContractShape(raw: JsonSchema): Record<string, unknown> {
  const schema = deref(raw);
  const nullableBranch = schema.anyOf?.find((branch) => branch.type === "null");
  const valueBranch = schema.anyOf?.find((branch) => branch.type !== "null");
  const propertyNames = schema.propertyNames ?? schema["x-propertyNames"];

  if (nullableBranch && valueBranch && schema.anyOf?.length === 2) {
    return { ...inputContractShape(valueBranch), nullable: true };
  }

  return {
    ...(schema.type
      ? {
          type: Array.isArray(schema.type)
            ? schema.type.filter((type) => type !== "null")[0]
            : schema.type,
        }
      : {}),
    ...(schema.nullable ||
    (Array.isArray(schema.type) && schema.type.includes("null"))
      ? { nullable: true }
      : {}),
    ...(schema.enum ? { enum: schema.enum } : {}),
    ...(schema.properties
      ? {
          properties: Object.fromEntries(
            Object.entries(schema.properties).map(([key, value]) => [
              key,
              inputContractShape(value),
            ]),
          ),
        }
      : {}),
    ...(schema.required ? { required: [...schema.required].sort() } : {}),
    ...(schema.additionalProperties !== undefined
      ? {
          additionalProperties:
            typeof schema.additionalProperties === "boolean"
              ? schema.additionalProperties
              : inputContractShape(schema.additionalProperties),
        }
      : {}),
    ...(propertyNames
      ? { propertyNames: inputContractShape(propertyNames) }
      : {}),
    ...(schema.maxProperties !== undefined
      ? { maxProperties: schema.maxProperties }
      : {}),
    ...(inclusiveMinimum(schema) !== undefined
      ? { minimum: inclusiveMinimum(schema) }
      : {}),
    ...(schema.maximum !== undefined ? { maximum: schema.maximum } : {}),
    ...(schema.minLength !== undefined ? { minLength: schema.minLength } : {}),
    ...(schema.maxLength !== undefined ? { maxLength: schema.maxLength } : {}),
    ...(schema.pattern !== undefined ? { pattern: schema.pattern } : {}),
  };
}

type OpenApiDoc = {
  paths: Record<
    string,
    Record<
      string,
      {
        parameters?: OpParameter[];
        security?: Record<string, string[]>[];
        "x-required-scope"?: string;
        "x-maister-tool"?: string;
        "x-tool-variant"?: string;
        "x-credential-classes"?: string[];
        requestBody?: {
          content?: Record<string, { schema?: JsonSchema }>;
        };
      }
    >
  >;
  components?: { schemas?: Record<string, JsonSchema> };
};

const openapi = parse(readFileSync(OPENAPI_PATH, "utf8")) as OpenApiDoc;

// Resolve a single-file local `$ref` ("#/components/schemas/Foo"). The ext spec
// uses only local refs; a foreign ref would surface here as an undefined walk.
function deref<T extends { $ref?: string }>(node: T): T {
  if (node && typeof node === "object" && typeof node.$ref === "string") {
    const segments = node.$ref.replace(/^#\//, "").split("/");
    let cur: unknown = openapi;

    for (const seg of segments) {
      cur = (cur as Record<string, unknown>)[seg];
    }

    return deref(cur as T);
  }

  if (
    node &&
    typeof node === "object" &&
    Array.isArray((node as JsonSchema).allOf) &&
    (node as JsonSchema).allOf?.length === 1
  ) {
    return deref((node as JsonSchema).allOf?.[0] as T);
  }

  return node;
}



// A spec field or parameter marked `x-maister-designed: true` is part of an
// accepted contract whose implementation phase has not landed yet (docs R6
// "Designed"). The facade mirrors it when the phase ships and removes the
// marker; until then the tool must NOT advertise it, because the route would
// refuse it. The marker is the honest seam between the two — never a silent
// skip of an implemented field.
function isDesigned(node: unknown): boolean {
  return (
    typeof node === "object" &&
    node !== null &&
    (node as Record<string, unknown>)["x-maister-designed"] === true
  );
}

function implementedEntries(
  props: Record<string, JsonSchema>,
): Record<string, JsonSchema> {
  return Object.fromEntries(
    Object.entries(props).filter(
      ([, schema]) =>
        !isDesigned(schema) && !schema["x-maister-mcp-server-owned"],
    ),
  );
}

// ADR-187: the librarian's operation key rides the `Idempotency-Key` header.
// The facade advertises it as the `operationKey` argument, so the header is
// part of the tool's contract under that name.
function headerParamNames(op: { parameters?: OpParameter[] }): string[] {
  const out: string[] = [];

  for (const raw of op.parameters ?? []) {
    const p = deref(raw);

    if (p.in === "header" && p.name === "Idempotency-Key" && !isDesigned(p))
      out.push("operationKey");
    if (p.in === "header" && p.name === "If-Match" && !isDesigned(p)) out.push("ifMatch");
  }

  return out;
}

function pathParams(pathTemplate: string): string[] {
  return [...pathTemplate.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
}

type OpParameter = {
  $ref?: string;
  name?: string;
  in?: string;
  schema?: JsonSchema;
  content?: Record<string, { schema?: JsonSchema }>;
  required?: boolean;
  "x-maister-credentials"?: string[];
  "x-maister-installation-schema"?: JsonSchema;
};

function queryParameters(
  op: { parameters?: OpParameter[] },
  credential = "projectToken",
): (OpParameter & { name: string })[] {
  return (op.parameters ?? [])
    .map(deref)
    .filter(
      (param): param is OpParameter & { name: string } =>
        param.in === "query" &&
        param.name !== undefined &&
        !isDesigned(param) &&
        (param["x-maister-credentials"]?.includes(credential) ?? true),
    );
}

function queryParamSchemas(
  op: { parameters?: OpParameter[] },
  credential?: string,
): Record<string, JsonSchema> {
  return Object.fromEntries(
    queryParameters(op, credential).map((param) => [
      param.name,
      (credential === "installationAgentToken"
        ? param["x-maister-installation-schema"]
        : undefined) ??
        param.schema ??
        param.content?.["application/json"]?.schema ??
        {},
    ]),
  );
}

function bodySchema(op: {
  requestBody?: { content?: Record<string, { schema?: JsonSchema }> };
}, mediaType = "application/json"): JsonSchema | undefined {
  const raw = op.requestBody?.content?.[mediaType]?.schema;

  if (!raw) return undefined;
  return raw.$ref || mediaType === "application/json" ? deref(raw) : raw;
}

// Base JSON-Schema type(s), with "null" stripped. Nullability is asserted
// separately where it carries clear-vs-omit semantics (triage priority /
// confidence); for the OTHER nullable optionals (gate report url/sha/summary/
// payload) `null` is collapsed to `undefined` server-side, so the facade need
// not advertise it. Comparing base types keeps this check on real type drift
// (string-vs-integer, string-vs-object) without that noise.
function baseTypeSet(schema: JsonSchema): Set<string> {
  const variants = schema.oneOf ?? schema.anyOf;

  if (
    variants &&
    variants.every((variant) => !variant.$ref?.startsWith("#/definitions/"))
  )
    return new Set(
      variants.flatMap((variant) => [
        ...baseTypeSet(variant.$ref ? deref(variant) : variant),
      ]),
    );

  const raw = schema.type;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];

  return new Set(list.filter((t) => t !== "null"));
}

// Full enum set INCLUDING null — an OpenAPI `nullable` enum lists `null`
// explicitly (triage.priority), so the facade enum must carry it too.
function enumSet(schema: JsonSchema): Set<unknown> | null {
  if (schema.enum) return new Set(schema.enum);

  return Object.hasOwn(schema, "const") ? new Set([schema.const]) : null;
}

function toolSpec(name: string): JsonSchema {
  return TOOL_SPECS[name].inputSchema as JsonSchema;
}

function derefAskHuman(node: JsonSchema): JsonSchema {
  if (node.$ref) {
    let current: unknown = toolSpec("ask_human");

    for (const segment of node.$ref.replace(/^#\//, "").split("/"))
      current = (current as Record<string, unknown>)[segment];

    return derefAskHuman(current as JsonSchema);
  }
  if (node.allOf?.length === 1) return derefAskHuman(node.allOf[0]);

  return node;
}

// A stable, order-insensitive rendering of a `oneOf` union's arms: per arm, the
// sorted property names, the sorted required set, each property's base type, and
// whether the arm is closed. A schema with no `oneOf` renders as a single arm, so
// a union collapsing into a plain object is itself a detectable drift.
function unionSignature(schema: JsonSchema): string {
  const arms = schema.oneOf ? schema.oneOf.map(deref) : [schema];

  return arms
    .map((arm) => {
      const props = Object.entries(arm.properties ?? {})
        .map(
          ([name, sub]) =>
            `${name}:${[...baseTypeSet(deref(sub))].sort().join("|")}`,
        )
        .sort()
        .join(",");

      return `{props=[${props}] required=[${[...(arm.required ?? [])].sort().join(",")}] closed=${arm.additionalProperties === false}}`;
    })
    .sort()
    .join(" | ");
}

function expectTargetUnionMirrors(
  openapiNode: JsonSchema,
  toolNode: JsonSchema | undefined,
  label: string,
): void {
  const spec = deref(openapiNode);

  expect(toolNode, `${label} present in TOOL_SPECS`).toBeDefined();
  expect(
    (spec.oneOf ?? []).length,
    `${label} is a oneOf union in the spec`,
  ).toBeGreaterThan(1);
  expect(unionSignature(toolNode as JsonSchema), label).toEqual(
    unionSignature(spec),
  );
}

type Binding = { operation: string; tool: string; profile: string; scope: string };

function bindingErrors(bindings: readonly Binding[], declared: readonly string[]): string[] {
  return bindings.flatMap(({ operation, tool, profile, scope }) => {
    const errors: string[] = [];
    if (!declared.includes(operation)) errors.push(`${tool}: unknown operation`);
    if (!isTokenScope(scope)) errors.push(`${tool}: non-public scope`);
    if (!["personal-assistant", "project-integration"].includes(profile))
      errors.push(`${tool}: unknown profile`);
    if (Object.hasOwn(TOOL_SPECS, tool)) errors.push(`${tool}: prematurely enabled`);
    return errors;
  });
}

describe("TOOL_SPECS ↔ external OpenAPI contract", () => {
  const web = parse(readFileSync(resolve(here, "../../../docs/api/web.openapi.yaml"), "utf8")) as OpenApiDoc;
  const event = "/api/agents/{agentId}/event";

  it("publishes a grant on every external operation and an explicit event bearer", () => {
    expect(web.paths[event].post.security).toEqual([{ projectToken: [] }]);
    for (const [path, operations] of Object.entries(openapi.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        if (!/^(get|post|put|delete|patch|head)$/.test(method)) continue;
        expect(operation["x-required-scope"], `${method} ${path}`).toBeTruthy();
      }
    }
    for (const { operation, scope } of DESIGNED_BINDINGS) {
      const [method, path] = operation.split(" ");
      const spec = path === event ? web : openapi;
      expect(spec.paths[path][method]["x-required-scope"], operation).toEqual(scope);
    }
  });

  it("matches the token registry and keeps Human consent out of account scope input", () => {
    const schemas = web.components!.schemas!;
    expect(schemas.TokenScope.enum).toEqual(TOKEN_SCOPE_VALUES);
    expect(schemas.AccountTokenScope.enum).toEqual(
      ["*", ...schemas.AssistantPGrant.enum!],
    );
    for (const actor of ["P", "U", "S"] as const) {
      const active = schemas[`Assistant${actor}Grant`].enum!;
      expect([...active].sort()).toEqual([...PUBLIC_TOKEN_GRANTS[actor]].sort());
      expect(active).not.toContain("hitl:respond:human");
      expect(active).not.toContain("*");
      expect(active).not.toContain("hitl:scratch:request");
      for (const grant of schemas[`Assistant${actor}PlannedGrant`].enum!)
        expect(active).not.toContain(grant);
    }
    for (const body of ["CreateAccountTokenBody", "PatchAccountTokenBody"])
      expect(schemas[body].properties!.scopes.items?.$ref).toBe("#/components/schemas/AccountTokenScope");
  });

  it("UT-EXTM-04 rejects drift in routes, public profiles and tool registration", () => {
    validateOperationManifest(openapi.paths, web.paths);
    const missingLookup = CONDITIONAL_OPERATIONS.filter(([name]) => name !== "operation_get");
    expect(() => validateOperationManifest(openapi.paths, web.paths, missingLookup))
      .toThrow("Missing MCP disposition for post /api/v1/ext/operations/lookup");
    const tools = Object.keys(TOOL_SPECS);
    const profiles = {
      "personal-assistant": toolNamesForToolset("personal-assistant"),
      "project-integration": toolNamesForToolset("project-integration"),
    };
    const runtime = Object.fromEntries(Object.keys(TOOLSETS).map((name) => [
      name, toolNamesForToolset(name, Object.keys(INSTALLATION_SCOPE_TOOLS), undefined, "1"),
    ]));
    expect(catalogErrors(tools, { ...runtime, legacy: toolNamesForToolset(undefined) })).toEqual([]);
    for (const [name, binding] of Object.entries(TOOL_OP)) {
      const v2 = isVersionedTaskLaunchTool(name);
      expect(binding.variant).toBe(v2 ? "launch-v2" : "default");
      expect(binding.contentType).toBe(v2 ? TASK_LAUNCH_V2_MEDIA_TYPE : "application/json");
    }
    expect(catalogErrors([...tools, "fixture"], profiles)).toContain("unregistered tool fixture");
    expect(catalogErrors(tools, {
      ...profiles, "personal-assistant": profiles["personal-assistant"].filter((name) => name !== "task_list"),
    })).toContain("personal-assistant missing task_list");
    expect(catalogErrors(tools, {
      ...profiles, "project-integration": [...profiles["project-integration"], "agent_memory_write"],
    })).toContain("project-integration unexpected agent_memory_write");
    const partial = { ...TOOL_OP };
    delete partial.task_list;
    expect(catalogErrors(tools, profiles, partial)).toContain("unregistered tool task_list");
  });

  it("UT-EDGE-EXTM-04 requires a disposition for each external operation", () => {
    const declared = Object.entries(openapi.paths).flatMap(([path, operations]) =>
      Object.keys(operations)
        .filter((method) => /^(get|post|put|delete|patch|head)$/.test(method) && !isDesigned(operations[method]))
        .map((method) => `${method} ${path}`),
    );
    const primary = Object.values(TOOL_OP).map(({ method, path }) => `${method} ${path}`);
    const covered = new Set(primary);
    for (const [tool, profile, operation] of CONDITIONAL_OPERATIONS) {
      expect(toolNamesForToolset(profile), operation).toContain(tool);
      covered.add(operation);
    }
    expect(web.paths[event]?.post).toBeDefined();
    declared.push(`post ${event}`);
    expect(bindingErrors(DESIGNED_BINDINGS, declared)).toEqual([]);
    const dispositions = [
      ...covered,
      ...DESIGNED_BINDINGS.map(({ operation }) => operation),
      ...Object.keys(EXCLUSIONS),
    ];
    // Array equality also rejects stale exclusions for now-covered pairs.
    expect(dispositions.sort()).toEqual(declared.sort());
  });

  it("tracks designed operations separately from active MCP dispatch", () => {
    const designs = Object.values(openapi.paths)
      .flatMap((methods) => Object.values(methods)).filter(isDesigned);
    expect(designs.length).toBeGreaterThan(0);
    const tools = new Set<string>();
    for (const op of designs) {
      expect(op.security).toEqual([{ projectToken: [] }]);
      const classes = op["x-credential-classes"] ?? [];
      expect(classes.length).toBeGreaterThan(0);
      for (const actor of classes) {
        expect(["P", "U", "S"]).toContain(actor);
        const grants = [
          ...web.components!.schemas![`Assistant${actor}Grant`].enum!,
          ...web.components!.schemas![`Assistant${actor}PlannedGrant`].enum!,
        ];
        expect(grants).not.toContain("hitl:scratch:request");
        const grant = op["x-required-scope"];
        if (grant === "original-operation-grants") continue;
        if (grant === "hitl:respond:human") {
          expect(actor).toBe("P");
          expect(web.components!.schemas!.AssistantPTokenInput.properties).toHaveProperty("humanHitl");
        } else {
          expect(grants, `${actor} issuing ${op["x-maister-tool"]}`).toContain(grant);
        }
      }
      const name = op["x-maister-tool"];
      expect(name).toBeTruthy();
      if (!name || name === "http-only") continue;
      expect(TOOL_SPECS).not.toHaveProperty(name);
      const binding = `${name}/${op["x-tool-variant"] ?? "default"}`;
      expect(tools.has(binding), binding).toBe(false);
      tools.add(binding);
    }
  });

  it("rejects missing targets and profiles and keeps the Scratch request grant native", () => {
    const binding={operation:"get /planned",tool:"planned_fixture",profile:"personal-assistant",scope:"notifications:subscriptions"};
    const scope = "hitl:scratch:request";
    expect(EXACT_ONLY_TOKEN_SCOPES.has(scope)).toBe(true);
    expect(bindingErrors([
      { ...binding, operation: "" },
      { ...binding, profile: "" },
      { ...binding, scope },
    ], [binding.operation])).toEqual([
      `${binding.tool}: unknown operation`,
      `${binding.tool}: unknown profile`,
      `${binding.tool}: non-public scope`,
    ]);
  });

  it("maps every registered tool to an operation, and vice versa", () => {
    expect(Object.keys(TOOL_OP).sort()).toEqual(Object.keys(TOOL_SPECS).sort());
  });

  it("permits confirmation only when knowledge_decide accepts the proposal", () => {
    const input = {
      proposalId: "proposal",
      expectedRevision: 1,
      reason: "Evidence reviewed.",
      idempotencyKey: "example-key",
    };
    for (const decision of ["accept", "reject"]) {
      for (const acceptAndConfirm of [true, false, undefined]) {
        const args = {
          ...input,
          decision,
          ...(acceptAndConfirm === undefined ? {} : { acceptAndConfirm }),
        };
        expect(parseKnowledgeToolArguments("knowledge_decide", args)).toEqual(
          decision === "reject" && acceptAndConfirm === true ? null : args,
        );
      }
    }
    expect(
      parseKnowledgeToolArguments("knowledge_decide", {
        ...input,
        decision: "accept",
        confirmer: { id: "external" },
      }),
    ).toBeNull();
  });

  it("every mapped operation exists in the spec", () => {
    for (const [tool, { method, path }] of Object.entries(TOOL_OP)) {
      const op = (path===event?web:openapi).paths[path]?.[method];

      expect(op, `${tool} → ${method.toUpperCase()} ${path}`).toBeDefined();
      if (tool.startsWith("knowledge_"))
        expect(
          TOOL_SPECS[tool].annotations?.readOnlyHint,
          `${tool} effect`,
        ).toBe(method === "get");
    }
  });

  describe.each(Object.entries(TOOL_OP))("%s", (toolName, { method, path }) => {
    // Optional-chain at collection time: a missing operation must fail the
    // existence test below, not crash the whole file with a TypeError while
    // vitest is still collecting.
    const op = (path===event?web:openapi).paths[path]?.[method];

    it("has its operation in the spec", () => {
      expect(op, `${toolName} → ${method.toUpperCase()} ${path}`).toBeDefined();
    });

    if (!op) return;
    if(path===event){
      it("bridges the Web owner and delivery headers with closed input variants",()=>{
        expect(toolName).toBe("agent_event_submit");
        expect(method).toBe("post");
        expect(op).toMatchObject({"x-required-scope":"agents:trigger","x-additional-scope-by-owner":{project:"assignments:submit",company:"assignments:submit"}});
        expect(op.parameters?.map(field=>field.name)).toEqual(["agentId","X-Maister-Owner-Kind","Idempotency-Key","X-Maister-Trigger-Event-Id"]);
        expect(TOOL_SPECS[toolName].inputSchema.oneOf).toHaveLength(3);
      });
      return;
    }

    const params = pathParams(path);
    const queryFields = queryParamSchemas(op);
    const versioned = isVersionedTaskLaunchTool(toolName);
    if (toolName === "task_launch_options") delete queryFields.placement;
    if (toolName === "task_launch_options_v2")
      queryFields.placement = deref({ $ref: "#/components/schemas/TaskLaunchPlacementV2" });

    // The shared changes HTTP operation switches to a file read when a path
    // is present. The two MCP tools advertise the individual operation modes.
    if (toolName === "run_changes") delete queryFields.path;
    if (toolName === "run_changed_file") {
      delete queryFields.cursor;
      delete queryFields.limit;
      delete queryFields.includeIndexWitness;
    }
    if (toolName === "hitl_media_upload_status") {
      const selectedPath = `${path}/{uploadId}`;
      const selected = openapi.paths[selectedPath] as unknown as {
        get?: object; parameters: OpParameter[];
      };
      it("also maps the optional selector to the scoped stage endpoint", () => {
        expect(selected?.get).toBeDefined();
        expect(pathParams(selectedPath)).toEqual([...params, "uploadId"]);
      });
      const uploadId = selected?.parameters.find((candidate) => candidate.in === "path" && candidate.name === "uploadId");
      if (uploadId?.schema) queryFields.uploadId = uploadId.schema;
    }

    // Native MCP owner objects map to the two URL selector fields; nested ownership stays closed.
    if (
      toolName === "knowledge_search" ||
      toolName === "knowledge_folders" ||
      toolName === "knowledge_proposals_list"
    ) {
      delete queryFields.ownerKind;
      delete queryFields.ownerId;
      queryFields.owner = deref({ $ref: "#/components/schemas/CBOwner" });
    }
    if (toolName === "knowledge_search" || toolName === "personal_memory_search") {
      queryFields.tags = queryFields.tag!;
      delete queryFields.tag;
    }
    const body =
      toolName === "librarian_card_propose"
        ? deref<JsonSchema>({
            $ref: "#/components/schemas/LibrarianCardProposal",
          })
        : toolName === "agent_vault_propose_edit"
          ? deref<JsonSchema>({
              $ref: "#/components/schemas/LibrarianVaultEditInput",
            })
          : bodySchema(op, versioned ? TASK_LAUNCH_V2_MEDIA_TYPE : undefined);
    const subscription=toolName.startsWith("notification_subscription_");
    // The reviewed connection supplies the path and both delete revisions.
    if(subscription&&params.includes("subscriptionId"))params.splice(params.indexOf("subscriptionId"),1,"previous");
    // A single MCP object advertises the union of agent selectors. Only
    // fields shared by both closed arms are unconditionally required.
    const variants = toolName==="agent_launch" || toolName==="agent_preflight" || toolName==="initiative_review" || subscription
      ? body?.oneOf?.map(arm=>deref<JsonSchema>(arm)).filter(arm=>!subscription||!arm.properties?.transport) : undefined;
    const bodyProps=implementedEntries(variants
      ? Object.assign({},...variants.map(arm=>arm.properties))
      : body?.properties ?? {});

    if((subscription||toolName==="initiative_review")&&variants){
      for(const field of subscription?["action","purpose"]:["decision"]){
        const values=variants.flatMap(v=>v.properties?.[field]?.enum??[]);
        if(values.length)bodyProps[field]={type:"string",enum:[...new Set(values)]};
      }
    }
    if (toolName === "agent_vault_propose_edit") delete bodyProps.action;
    const sharedRequired=variants?.[0].required?.filter(name=>variants.every(arm=>arm.required?.includes(name)));
    const bodyRequired = (sharedRequired ?? body?.required ?? []).filter((name) =>
      Object.hasOwn(bodyProps, name),
    );
    const headerFields = headerParamNames(op);
    if(toolName==="notification_subscription_delete"){
      expect(op.parameters?.filter(p=>p.in==="header").map(p=>p.name).sort()).toEqual(["If-Match","X-Maister-Consent-Digest","X-Maister-Destination-Revision"]);
      headerFields.splice(0,headerFields.length);
      bodyProps.consentDigest=deref<JsonSchema>({$ref:"#/components/schemas/AssistantDestinationInputDisable"}).properties!.consentDigest;
      bodyRequired.push("consentDigest");
    }

    const generated = toolSpec(toolName);
    const spec =
      toolName === "operation_get"
        ? generated.anyOf!.find(variant => variant.required?.includes("operationId"))!
        : toolName === "personal_vault_view"
        ? (generated.anyOf?.find((variant) =>
            variant.required?.includes("path"),
          ) ?? generated)
        : generated;
    const toolProps = spec.properties ?? {};
    const toolRequired = spec.required ?? [];

    if (
      op.security?.some((grant) =>
        Object.hasOwn(grant, "installationAgentToken"),
      ) &&
      (op.parameters ?? [])
        .map(deref)
        .some((parameter) => parameter["x-maister-credentials"])
    ) {
      it("mirrors the installation-specific query schema", () => {
        const credential = "installationAgentToken";
        const fields = queryParamSchemas(op, credential);
        const advertised = toolSpecForToolset(toolName, "installation")
          .inputSchema as JsonSchema;
        const required = queryParameters(op, credential)
          .filter((parameter) => parameter.required)
          .map((parameter) => parameter.name);

        expect(Object.keys(advertised.properties ?? {}).sort()).toEqual(
          [...params, ...Object.keys(fields)].sort(),
        );
        expect([...(advertised.required ?? [])].sort()).toEqual(
          [...params, ...required].sort(),
        );
        for (const [field, schema] of Object.entries(fields))
          expect(
            inputContractShape(advertised.properties![field]),
            field,
          ).toEqual(inputContractShape(schema));
      });
    }

    if (toolName === "memory") {
      it("mirrors the closed session vault command union", () => {
        expect(body).toBeDefined();
        expectTargetUnionMirrors(body!, spec, "memory");
      });

      return;
    }
    if (toolName === "operation_get") {
      it("requires the full lookup tuple on the conditional POST route", () => {
        const tuple = generated.anyOf!.find(variant => variant.required?.includes("key"))!;
        const lookup = bodySchema(openapi.paths["/api/v1/ext/operations/lookup"].post)!;
        expect(tuple.additionalProperties).toBe(false);
        expect(tuple.required?.slice().sort()).toEqual(lookup.required?.slice().sort());
        expect(Object.keys(tuple.properties!).sort()).toEqual(Object.keys(lookup.properties!).sort());
        for (const [field, definition] of Object.entries(lookup.properties!))
          expect(inputContractShape(tuple.properties![field])).toEqual(inputContractShape(definition));
      });
    }
    if (toolName === "personal_vault_view") {
      it("also mirrors the stable note-ID selector without a path", () => {
        const byNote = generated.anyOf?.find((variant) =>
          variant.required?.includes("noteId"),
        );
        const notePath =
          "/api/v1/ext/knowledge/vaults/{locationId}/notes/{noteId}";
        const noteOp = openapi.paths[notePath]?.get;

        expect(noteOp).toBeDefined();
        expect(byNote?.additionalProperties).toBe(false);
        expect(byNote?.required?.sort()).toEqual(["locationId", "noteId"]);
        expect(Object.keys(byNote?.properties ?? {}).sort()).toEqual([
          "cursor",
          "locationId",
          "noteId",
        ]);
      });
    }

    it("advertises exactly the operation's params + body properties", () => {
      const expected = new Set([
        ...params,
        ...Object.keys(queryFields),
        ...Object.keys(bodyProps),
        ...headerFields,
      ]);

      expect(new Set(Object.keys(toolProps))).toEqual(expected);
    });

    it("marks exactly the path params + required body/query fields as required", () => {
      // Path params are always required (they are URL segments the agent MUST
      // supply); query params are optional with defaults (limit/offset) UNLESS
      // the spec marks the parameter `required: true` (memory_recall `q`).
      const expected = new Set([
        ...params,
        ...bodyRequired,
        ...headerFields.filter(name=>name==="ifMatch"),
        ...(toolName === "run_changed_file" ? ["path", "sourceWitness"] : []),
        ...queryParameters(op)
          .filter((parameter) => parameter.required)
          .map((parameter) => parameter.name),
      ]);

      // Idempotency-Key is conditionally required for librarian tokens; the
      // shared OpenAPI operation cannot express that as a required header.
      expect(
        new Set(toolRequired.filter((name) => name !== "operationKey")),
      ).toEqual(expected);
    });

    it("mirrors every body + query field's base type, enum, and bounds", () => {
      // Every typed input the agent sends — request-body fields AND query
      // params (comment_list limit/offset) — must match the spec. Path params
      // are structurally URL strings and checked for presence only, above.
      const typedFields = { ...bodyProps, ...queryFields };

      for (const [field, rawSchema] of Object.entries(typedFields)) {
        const openapiField = deref(rawSchema);
        const toolField = toolProps[field];

        expect(toolField, `${toolName}.${field} present`).toBeDefined();

        expect(baseTypeSet(toolField), `${toolName}.${field} type`).toEqual(
          baseTypeSet(openapiField),
        );

        const specEnum = enumSet(openapiField);
        const designed = (openapiField as Record<string, unknown>)[
          "x-maister-designed-enum"
        ];

        if (Array.isArray(designed)) {
          for (const value of designed) {
            expect(
              specEnum?.delete(value),
              `${toolName}.${field} designed value ${value}`,
            ).toBe(true);
          }
        }

        if (specEnum) {
          expect(
            enumSet(toolField) ?? new Set(),
            `${toolName}.${field} enum`,
          ).toEqual(specEnum);
        }

        for (const bound of MIRRORED_BOUNDS) {
          const specBound =
            bound === "minimum"
              ? inclusiveMinimum(openapiField)
              : openapiField[bound];

          if (specBound !== undefined) {
            expect
              .soft(
                bound === "minimum"
                  ? inclusiveMinimum(toolField)
                  : toolField[bound],
                `${toolName}.${field} ${bound}`,
              )
              .toBe(specBound);
          }
        }
        if (isTaskLaunchTool(toolName)) {
          expect(
            inputContractShape(toolField),
            `${toolName}.${field} complete nested contract`,
          ).toEqual(inputContractShape(openapiField));
        }
      }
    });
  });

  // Nested composites: the generic loop compares only the top-level `target` /
  // `tasks` fields, so their inner shape is asserted explicitly here.
  //
  // ADR-163 made `ExtDelegationTarget` a `oneOf` of two CLOSED arms, so "exactly
  // one of agentId/flowId" is schema rather than prose. `deref` cannot collapse a
  // `oneOf` (there is no single branch to pick), so comparing `.properties` alone
  // would compare `{}` with `{}` and PASS while checking nothing — a guard that
  // stopped looking is worse than no guard. Compare the ARM SETS instead.
  it("mirrors the closed task executionTarget union on create, preview and update tools", () => {
    const createSpec = deref<JsonSchema>({
      $ref: "#/components/schemas/ExtCreateTaskBody",
    });
    const updateSpec = deref<JsonSchema>({
      $ref: "#/components/schemas/ExtUpdateTaskBody",
    });

    expectTargetUnionMirrors(
      createSpec.properties!.executionTarget,
      toolSpec("task_create").properties!.executionTarget,
      "task_create.executionTarget",
    );
    expectTargetUnionMirrors(
      createSpec.properties!.executionTarget,
      toolSpec("task_creation_preview").properties!.executionTarget,
      "task_creation_preview.executionTarget",
    );
    expectTargetUnionMirrors(
      updateSpec.properties!.executionTarget,
      toolSpec("task_update").properties!.executionTarget,
      "task_update.executionTarget",
    );
  });

  it("ask_human exposes the versioned recursive form grammar, including json and typed array items", () => {
    const union = toolSpec("ask_human").properties!.schema.anyOf ?? [];
    const advertised = union.find(
      (schema) => schema.properties?.schemaVersion?.const === 1,
    );
    const structured = union.find(
      (schema) => schema.properties?.kind?.const === "structured_ask",
    );

    expect(structured?.properties?.version.const).toBe(1);
    expect(structured?.additionalProperties).toBe(false);
    expect(advertised).toBeDefined();
    if (!advertised) return;
    const form = deref(openapi.components!.schemas!.FormSchemaV1);

    expect(new Set(advertised.required)).toEqual(new Set(form.required));
    expect(advertised.properties!.schemaVersion.const).toBe(1);
    expect(form.properties!.schemaVersion.enum).toEqual([1]);
    const field = derefAskHuman(advertised.properties!.fields.items!);
    const expectedField = deref(form.properties!.fields.items!);
    const items = derefAskHuman(field.properties!.items);
    const expectedItems = deref(expectedField.properties!.items);

    for (const [actual, expected] of [
      [field, expectedField],
      [items, expectedItems],
    ]) {
      expect(new Set(Object.keys(actual.properties ?? {}))).toEqual(
        new Set(Object.keys(expected.properties ?? {})),
      );
      expect(new Set(actual.required ?? [])).toEqual(
        new Set(expected.required ?? []),
      );
      expect(new Set(actual.properties!.type.enum)).toEqual(
        new Set(expected.properties!.type.enum),
      );
      for (const [name, property] of Object.entries(
        expected.properties ?? {},
      )) {
        const actualProperty = derefAskHuman(actual.properties![name]);
        const expectedProperty = deref(property);

        expect(baseTypeSet(actualProperty), name).toEqual(
          baseTypeSet(expectedProperty),
        );
        expect(actualProperty.minLength, name).toBe(expectedProperty.minLength);
      }
    }
    expect(derefAskHuman(field.properties!.fields.items!)).toEqual(field);
    expect(derefAskHuman(items.properties!.fields.items!)).toEqual(field);
    expect(derefAskHuman(items.properties!.items)).toEqual(items);
  });

  it("run_delegate.target mirrors ExtDelegationTarget (oneOf arm sets)", () => {
    expectTargetUnionMirrors(
      bodySchema(openapi.paths["/api/v1/ext/runs/delegate"].post)!.properties!
        .target,
      toolSpec("run_delegate").properties!.target,
      "run_delegate.target",
    );
  });

  it("run_plan tasks[].target mirrors ExtDelegationTarget (oneOf arm sets)", () => {
    const openapiItem = deref(
      bodySchema(openapi.paths["/api/v1/ext/runs/plan"].post)!.properties!.tasks
        .items as JsonSchema,
    );
    const toolItem = toolSpec("run_plan").properties!.tasks.items as JsonSchema;

    expectTargetUnionMirrors(
      openapiItem.properties!.target,
      (toolItem.properties ?? {}).target,
      "run_plan.tasks[].target",
    );
  });

  // Proves the arm-set comparison actually inspects both arms: a deliberately
  // drifted arm MUST produce a different signature. Without this case, an
  // arm-set comparison that degenerated to `"" === ""` would still pass.
  it("the oneOf arm-set signature detects a drifted arm", () => {
    const good = deref(
      bodySchema(openapi.paths["/api/v1/ext/runs/delegate"].post)!.properties!
        .target,
    );
    const drifted: JsonSchema = {
      oneOf: (good.oneOf ?? []).map((arm, i) =>
        i === 1
          ? {
              ...arm,
              properties: {
                ...(arm.properties ?? {}),
                packagePath: { type: "string" },
              },
            }
          : arm,
      ),
    };

    expect(unionSignature(good)).not.toEqual(unionSignature(drifted));
    // The signature is non-empty, so the inequality above is a real comparison
    // and not two empty strings differing by accident.
    expect(unionSignature(good)).toContain("agentId");
    expect(unionSignature(good)).toContain("flowId");
  });

  it("run_plan tasks[] items mirror ExtRunPlanTask (props, required, enums)", () => {
    const openapiItem = deref(
      bodySchema(openapi.paths["/api/v1/ext/runs/plan"].post)!.properties!.tasks
        .items as JsonSchema,
    );
    const toolItem = (toolSpec("run_plan").properties!.tasks.items ??
      {}) as JsonSchema;
    const openapiItemProps = openapiItem.properties ?? {};

    expect(new Set(Object.keys(toolItem.properties ?? {}))).toEqual(
      new Set(Object.keys(openapiItemProps)),
    );
    expect(new Set(toolItem.required ?? [])).toEqual(
      new Set(openapiItem.required ?? []),
    );

    for (const [field, rawSchema] of Object.entries(openapiItemProps)) {
      const specField = deref(rawSchema);
      const toolField = (toolItem.properties ?? {})[field];
      const specEnum = enumSet(specField);

      if (specEnum) {
        expect(
          new Set(toolField?.enum ?? []),
          `run_plan.tasks[].${field} enum`,
        ).toEqual(specEnum);
      }

      for (const bound of MIRRORED_BOUNDS) {
        const specBound = specField[bound];

        if (specBound !== undefined) {
          expect(toolField?.[bound], `run_plan.tasks[].${field} ${bound}`).toBe(
            specBound,
          );
        }
      }
    }
  });

  // Nullable-with-clear-semantics: for these two the route distinguishes
  // `null` (clear → 'normal' / NULL) from `undefined` (leave unchanged), so the
  // facade MUST let the agent express null — unlike the gate-report nullables,
  // where null ≡ omit. The generic loop strips null from the base type; this
  // asserts the distinct capability directly.
  // ADR-152: `ifHash: null` is the FIRST-WRITER form, not an omission — the
  // agent must be able to express it. The generic loop strips null from the base
  // type, and `nullable: true` (an OpenAPI keyword) is meaningless in a JSON
  // Schema inputSchema, so this asserts the JSON-Schema spelling directly.
  it("agent_memory_write ifHash accepts null (the first-writer form)", () => {
    const props = toolSpec("agent_memory_write").properties!;
    const ifHashTypes = Array.isArray(props.ifHash.type)
      ? props.ifHash.type
      : [props.ifHash.type];

    expect(ifHashTypes).toContain("string");
    expect(ifHashTypes).toContain("null");
    expect(props.ifHash.nullable).toBeUndefined();
  });

  it("triage_set mirrors the external verdict and qualification variants and accepts queue clears", () => {
    const triage = toolSpec("triage_set");
    const body = deref<JsonSchema>({ $ref: "#/components/schemas/ExtTriageBody" });
    const props = triage.properties!;

    expect(triage.oneOf).toHaveLength(2);
    expect(triage.oneOf).toEqual(body.oneOf);
    expect(baseTypeSet({ type: props.priority.type }).has("string")).toBe(true);
    expect(props.priority.enum).toContain(null);

    const confidenceTypes = Array.isArray(props.confidence.type)
      ? props.confidence.type
      : [props.confidence.type];

    expect(confidenceTypes).toContain("number");
    expect(confidenceTypes).toContain("null");
  });

  // ADR-165 (AC-33): `run_collect` has no OUTPUT schema in TOOL_SPECS — the
  // agent learns the shape from the tool description alone. That description is
  // therefore the mirror surface, and `resultStatus` is the field whose values
  // an orchestrator branches on. Anchor it on the OpenAPI enum so adding or
  // renaming a status without telling the facade trips here.
  const collectResultStatusEnum = (): Set<unknown> => {
    const summary = deref(
      openapi.components?.schemas?.ExtChildRunSummary ?? {},
    );
    const status = deref((summary.properties ?? {}).resultStatus ?? {});

    return new Set(status.enum ?? []);
  };

  // The description carries the vocabulary as ONE pipe-joined parenthesised
  // list. Parsing that list and comparing it as a SET is the honest mirror: a
  // substring scan would pass on prose ("a failure-terminal child reports
  // unavailable") and on overlaps ("valid" inside "invalid").
  const declaredStatusList = (description: string): Set<string> | null => {
    const m = /resultStatus[^(]*\(([a-z|]+)\)/.exec(description);

    return m ? new Set(m[1].split("|")) : null;
  };

  it("run_collect declares exactly the ExtChildRunSummary.resultStatus values", () => {
    const values = collectResultStatusEnum();

    expect(values).toEqual(
      new Set([
        "pending",
        "valid",
        "absent",
        "missing",
        "stale",
        "invalid",
        "unavailable",
      ]),
    );

    const declared = declaredStatusList(TOOL_SPECS.run_collect.description);

    expect(
      declared,
      "run_collect must declare a resultStatus (a|b|c) list",
    ).not.toBeNull();
    expect(declared).toEqual(values);
    // The result envelope itself, not just the status vocabulary.
    expect(TOOL_SPECS.run_collect.description).toContain("result.value");
    expect(TOOL_SPECS.run_collect.description).toContain("resultFailure");
    expect(TOOL_SPECS.run_collect.description).toContain("operationalOutcome");
    expect(TOOL_SPECS.run_collect.description).toContain(
      "diagnostic evidence, never a success substitute",
    );
    expect(
      deref(
        (
          deref(openapi.components?.schemas?.ExtChildRunSummary ?? {})
            .properties ?? {}
        ).operationalOutcome ?? {},
      ),
    ).toBeDefined();
  });

  // Mutation check: proves the assertion above compares the parsed SET rather
  // than passing on any non-empty description. Both drift directions must fail.
  it("a drifted resultStatus enum fails the run_collect declaration guard", () => {
    const declared = declaredStatusList(TOOL_SPECS.run_collect.description)!;
    const added = new Set([...collectResultStatusEnum(), "quarantined"]);
    const removed = new Set(
      [...collectResultStatusEnum()].filter((v) => v !== "unavailable"),
    );

    expect(declared).not.toEqual(added);
    expect(declared).not.toEqual(removed);
    expect(declaredStatusList("no list here at all")).toBeNull();
  });

  it("resultProfile mirrors the spec bounds on both delegation tools", () => {
    const specField = deref(
      bodySchema(openapi.paths["/api/v1/ext/runs/delegate"].post)!.properties!
        .resultProfile,
    );
    const toolField = toolSpec("run_delegate").properties!.resultProfile;

    for (const bound of MIRRORED_BOUNDS) {
      if (specField[bound] !== undefined) {
        expect(toolField[bound], `run_delegate.resultProfile ${bound}`).toBe(
          specField[bound],
        );
      }
    }

    const planItem = (toolSpec("run_plan").properties!.tasks.items ??
      {}) as JsonSchema;

    expect(
      (planItem.properties ?? {}).resultProfile,
      "run_plan.tasks[].resultProfile must exist",
    ).toBeDefined();
  });
});
