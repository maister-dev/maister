import type { ToolSpec } from "./specs/types";

import { z } from "zod";

import {
  AGENT_AUTHORITY_MAX_MCPS,
  AGENT_AUTHORITY_MAX_TOOLS,
  AGENT_CAPABILITY_REF_PATTERN,
  AGENT_SKILL_TREE_DIGEST_PATTERN,
  AGENT_TOOL_NAME_PATTERN,
  agentAuthorityInputError,
  DELIVERY_POLICY_PUSH_MODES,
  DELIVERY_POLICY_STRATEGIES,
  DELIVERY_POLICY_TRIGGERS,
  NATIVE_SUBAGENT_POLICIES,
  TASK_PARTICIPATION_MODES,
} from "../../runtime/agent-tool-authority";
import { ADDRESSED_PACKAGE_SKILL_SLUG } from "../../runtime/package-skill-slug";
import { WORKSPACE_INPUT_MAX_FILES } from "../../runtime/workspace-input-policy";
import { encodePathSegment } from "./path-segment";
import { eventWebhookPath } from "./rest";

const locator=z.string().min(1).max(256).refine(v=>v!=="." && v!=="..");
const project=z.strictObject({slug:locator});
const agent=project.extend({agentId:locator});
const page={cursor:z.string().min(1).max(2048).optional(),limit:z.number().int().min(1).max(100).optional()};
const id=z.string().min(1).max(256);
const setting=z.strictObject({name:id,value:z.string().min(1).max(65536)});
const skillPin=z.strictObject({
  packageName:z.string().min(1).max(128),
  attachmentId:z.string().min(1).max(128),
  packageInstallId:z.string().min(1).max(128),
  resolvedRevision:z.string().min(1).max(128),
  bundleId:z.string().min(1).max(128).regex(AGENT_CAPABILITY_REF_PATTERN),
  slug:z.string().min(1).max(128).regex(ADDRESSED_PACKAGE_SKILL_SLUG),
  treeDigest:z.string().regex(AGENT_SKILL_TREE_DIGEST_PATTERN),
});
const capabilityRef=z.string().min(1).max(128).regex(AGENT_CAPABILITY_REF_PATTERN);
const uniqueEntries=(entries:string[]):boolean=>new Set(entries).size===entries.length;
const authorityLists = { anyOf: [{ required: ["allowedTools"] }, { required: ["allowedMcpServers"] }] };
const toolAuthorityOverride=z.strictObject({
  withheldOptionalMcps:z.array(capabilityRef).max(AGENT_AUTHORITY_MAX_MCPS).refine(uniqueEntries).meta({ uniqueItems: true }).optional(),
  allowedTools:z.array(z.string().min(1).max(128).regex(AGENT_TOOL_NAME_PATTERN)).min(1).max(AGENT_AUTHORITY_MAX_TOOLS).refine(uniqueEntries).meta({ uniqueItems: true }).optional(),
  allowedMcpServers:z.array(capabilityRef).max(AGENT_AUTHORITY_MAX_MCPS).refine(uniqueEntries).meta({ uniqueItems: true }).optional(),
  strictEnforcement:z.boolean().optional(),
}).refine((value) => !agentAuthorityInputError(value)).meta({
  if: authorityLists,
  then: { properties: { strictEnforcement: { const: true } } },
  else: { properties: { strictEnforcement: { const: false } } },
});
const deliveryPolicyOverride=z.strictObject({
  strategy:z.enum(DELIVERY_POLICY_STRATEGIES).optional(),
  push:z.enum(DELIVERY_POLICY_PUSH_MODES).optional(),
  trigger:z.enum(DELIVERY_POLICY_TRIGGERS).optional(),
  targetBranch:z.string().min(1).max(255).nullable().optional(),
});
const settings={
  enabled:z.boolean().optional(),
  runnerOverrideId:id.nullable().optional(),
  taskParticipation:z.enum(TASK_PARTICIPATION_MODES).optional(),
  maxConcurrentRuns:z.number().int().min(1).max(2_147_483_647).nullable().optional(),
  selectedSkillPins:z.array(skillPin).max(WORKSPACE_INPUT_MAX_FILES).nullable().optional(),
  toolAuthorityOverride:toolAuthorityOverride.nullable().optional(),
  nativeSubagentPolicy:z.enum(NATIVE_SUBAGENT_POLICIES).optional(),
  deliveryPolicyOverride:deliveryPolicyOverride.nullable().optional(),
  configuration:z.array(setting).max(100).optional(),
};
const pins={linkId:id,expectedRevision:z.number().int().positive(),schedulesRevision:z.number().int().nonnegative()};
const operationKey=z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);
const mutation={impactDigest:z.string().regex(/^[0-9a-f]{64}$/),operationKey};
const binding = agent.extend({ installRevision: id });
const attach = binding.extend({ ...settings, runnerOverrideId: id.optional(), enabled: z.boolean() });
const update = binding.extend({ ...pins, ...settings });
const detach = binding.extend({ ...pins, clearAssignedTasks: z.boolean().optional() });
const changed = update.refine((value) =>
  Object.entries(value).some(([key, entry]) => Object.hasOwn(settings, key) && entry !== undefined),
);
const requiresChange = { anyOf: Object.keys(settings).map((key) => ({ required: [key] })) };
const bindingPreview = z.discriminatedUnion("action", [
  attach.extend({ action: z.literal("attach") }),
  changed.safeExtend({ action: z.literal("update") }).meta(requiresChange),
  detach.extend({ action: z.literal("detach") }),
]);
// Keep top-level fields for numeric argument normalization and clients that enumerate properties.
const previewFields = update.partial({ linkId: true, expectedRevision: true, schedulesRevision: true }).extend({
  clearAssignedTasks: detach.shape.clearAssignedTasks,
  action: z.enum(bindingPreview.options.map((arm) => arm.shape.action.value)),
});
const selection=agent.extend({
  effectiveRevision:id,input:z.array(setting).max(100).optional(),
  taskId:id.optional(),intent:id.optional(),schemaVersion:z.number().int().min(1).optional(),
  expectedTaskRevision:z.number().int().min(0).optional()
});
const eventAgent=z.string().min(1).max(256).regex(/^[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)?$/).refine(v=>v!=="."&&v!=="..");
const eventVariants=["legacy_project_webhook","project_assignment","company_assignment"] as const;
const eventSource=z.strictObject({agentId:eventAgent,variant:z.enum(eventVariants),projectId:id.optional()});
const reference=z.string().min(1).max(128);
const assignment=z.strictObject({
  specialistBindingId:reference,objective:z.string().min(1).max(8000),expectedOutcome:z.string().min(1).max(4000),
  input:z.string().max(8000),targetIds:z.array(reference).max(32),constraints:z.array(z.string().min(1).max(2000)).max(32),
  inputRefs:z.array(z.strictObject({kind:z.enum(["knowledge","witness","result","operation","verification"]),id:reference,
    revision:z.number().int().positive().optional(),version:id.optional(),sha256:z.string().regex(/^[a-f0-9]{64}$/).optional()})).max(64),
  verification:z.array(z.strictObject({kind:z.enum(["result","effect","health"]),referenceId:reference.nullable(),required:z.boolean()})).max(16),
});
const eventArms=[
  z.strictObject({agentId:eventAgent,variant:z.literal(eventVariants[0]),eventId:z.number().int().positive(),payload:z.record(z.string(),z.unknown())}),
  z.strictObject({agentId:eventAgent,variant:z.literal(eventVariants[1]),operationKey,payload:z.strictObject({
    schemaVersion:z.literal(1),assignment:assignment.extend({owner:z.strictObject({kind:z.literal("project"),projectId:reference})})})}),
  z.strictObject({agentId:eventAgent,variant:z.literal(eventVariants[2]),operationKey,payload:z.strictObject({
    schemaVersion:z.literal(1),assignment:assignment.extend({owner:z.strictObject({kind:z.literal("company"),companyId:reference})})})}),
] as const;
const eventSubmit=z.discriminatedUnion("variant",eventArms);

export function validEventProfile(variant:unknown,profile?:string):boolean{
  return variant===eventVariants[0]?profile==="project-integration":profile==="personal-assistant";
}

const schemas={
  agent_event_sources:eventSource,
  agent_event_submit:eventSubmit,
  agent_attempts:agent.extend(page),
  agent_retry:z.strictObject({runId:locator,attemptId:id,retrySelector:z.string().min(1).max(512),operationKey}),
  agent_preflight:selection,
  agent_launch:selection.extend({operationKey}),
  agent_binding_preview: bindingPreview,
  agent_attach: attach.extend({ ...mutation, expectedAbsent: z.literal(true) }),
  agent_update: changed.safeExtend(mutation).meta(requiresChange),
  agent_detach: detach.extend(mutation),
  agent_list:project.extend(page),
  agent_get:agent,
};

export type AgentTool=keyof typeof schemas;

export function isAgentTool(name:string):name is AgentTool {
  return Object.hasOwn(schemas,name);
}

function spec(name:AgentTool,description:string):ToolSpec {
  if(name==="agent_event_submit")return {
    description,annotations:{readOnlyHint:false},
    inputSchema:{type:"object",oneOf:eventArms.map(arm=>z.toJSONSchema(arm,{target:"draft-7"}))},
  };
  const fields = name === "agent_binding_preview" ? previewFields : schemas[name];
  const inputSchema=z.toJSONSchema(fields,{target:"draft-7"}) as ToolSpec["inputSchema"];
  if (name === "agent_binding_preview") {
    inputSchema.oneOf = z.toJSONSchema(bindingPreview, { target: "draft-7" }).oneOf;
  }
  if(name==="agent_update" || name==="agent_binding_preview"){
    // Keep string bounds at the property level so null still clears an override.
    inputSchema.properties!.runnerOverrideId={type:["string","null"],minLength:1,maxLength:256};
  }
  if(name==="agent_attach" || name==="agent_update" || name==="agent_binding_preview"){
    inputSchema.properties!.maxConcurrentRuns={type:["integer","null"],minimum:1,maximum:2_147_483_647};
  }
  return {
    description,inputSchema,
    annotations:{readOnlyHint:!('operationKey' in fields.shape)},
  };
}

export const agentToolSpecs={
  agent_event_sources:spec("agent_event_sources","Discover a webhook for a known agent. Supply projectId except for company_assignment. Use project-integration for legacy_project_webhook and personal-assistant for assignments."),
  agent_event_submit:spec("agent_event_submit","Submit a discovered webhook payload up to 32 KiB. For legacy_project_webhook use a stable positive eventId. For project_assignment or company_assignment set assignment.owner and specialistBindingId from the source and reuse operationKey on retry. A duplicate returns the original locator."),
  agent_attempts:spec("agent_attempts","Read project agent attempts and Run progress. Check resultValidity independently. Use only the current retrySelector from the same credential."),
  agent_retry:spec("agent_retry","Retry an eligible attempt with its Run ID and current retrySelector. Reuse operationKey after uncertainty. Open the Web project for protected task retries."),
  agent_preflight:spec("agent_preflight","Check an installed agent against effectiveRevision. For automatic task launch, supply taskId, intent automatic, schemaVersion 1 or 2 and the task revision."),
  agent_launch:spec("agent_launch","Submit the preflighted agent with a stable operationKey. Use the returned Run or task intent to follow progress. Follow a Web handoff when a human choice is required."),
  agent_binding_preview:spec("agent_binding_preview","Review an attach with enabled, an update with at least one changed setting, or a detach with optional clearAssignedTasks. Update and detach require linkId and both revisions. Use the digest as impactDigest with exactly the reviewed fields."),
  agent_attach:spec("agent_attach","Attach a reviewed installed agent once. Set expectedAbsent to true. Reuse operationKey for retries."),
  agent_update:spec("agent_update","Apply reviewed participation, concurrency, runner, capability, delivery or non-secret configuration changes. Reuse operationKey for retries."),
  agent_detach:spec("agent_detach","Review affected tasks and active owners before detaching a binding and its schedules. Supply the reviewed impact digest and revisions. Reuse operationKey for retries."),
  agent_list:spec("agent_list","List project-installed agents and current bindings, allowed actions and readiness. Follow nextCursor with the same credential."),
  agent_get:spec("agent_get","Read one effective agent in a project, including its pinned revision, permitted fields and blockers."),
} satisfies Record<AgentTool,ToolSpec>;

export function validAgentArguments(name:AgentTool,args:Record<string,unknown>):boolean {
  if(name==="agent_event_sources")return eventSource.safeParse(args).success&&
    (args.variant==="company_assignment")===(args.projectId===undefined);
  if(name==="agent_event_submit")return eventSubmit.safeParse(args).success&&Buffer.byteLength(JSON.stringify(args.payload))<=32768;
  if(name==="agent_preflight" || name==="agent_launch"){
    if(args.taskId===undefined){
      if(args.intent!==undefined || args.expectedTaskRevision!==undefined || args.schemaVersion!==undefined)return false;
    }else if(![1,2].includes(Number(args.schemaVersion)) || !args.intent)return false;
  }
  return schemas[name].safeParse(args).success;
}

export function agentRoute(name:AgentTool,args:Record<string,unknown>){
  if(name==="agent_event_sources"){
    const parsed = eventSource.parse(args);
    const query=new URLSearchParams(Object.entries(parsed).filter(([,v])=>v!==undefined).map(([k,v]):[string,string]=>[k,String(v)]));
    return {method:"GET" as const,path:"/api/v1/ext/agent-event-sources?"+query};
  }
  if(name==="agent_event_submit")return {method:"POST" as const,path:eventWebhookPath(String(args.agentId)),body:args.payload};
  if(name==="agent_retry"){
    const {runId,...body}=args;
    return {method:"POST" as const,path:"/api/v1/ext/runs/"+encodePathSegment(runId,"runId")+"/retry",body};
  }
  const root=`/api/v1/ext/projects/${encodePathSegment(args.slug,"slug")}/agents`;
  if(name!=="agent_list" && name!=="agent_attempts"){
    const {slug:_,agentId,...body}=args;
    const path=root+"/"+encodePathSegment(agentId,"agentId");
    if(name==="agent_preflight" || name==="agent_launch")
      return {method:"POST" as const,path:path+(name==="agent_launch"?"/launches":"/preflight"),body};
    if(name==="agent_get")return {method:"GET" as const,path};
    const suffix=name==="agent_binding_preview"?"/preview":name==="agent_detach"?"/detach":"";
    return {method:name==="agent_update"?"PATCH" as const:"POST" as const,path:path+"/binding"+suffix,body};
  }
  const input=schemas[name].parse(args);
  const base="agentId" in input?root+"/"+encodePathSegment(input.agentId,"agentId")+"/attempts":root;
  const query=new URLSearchParams();
  if(input.cursor)query.set("cursor",input.cursor);
  if(input.limit!==undefined)query.set("limit",String(input.limit));
  return {method:"GET" as const,path:query.size?base+"?"+query:base};
}
