import type { ToolSpec } from "./specs/types";

import { z } from "zod";

import { encodePathSegment } from "./path-segment";

const id=z.string().min(1).max(256);
const locator=id.refine(v=>v!=="." && v!=="..");
const project=z.strictObject({slug:locator});
const item=project.extend({scheduleId:locator});
const page={cursor:z.string().min(1).max(2048).optional(),limit:z.number().int().min(1).max(100).optional()};
const operationKey=z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);
const once=z.strictObject({taskId:id,at:z.iso.datetime({offset:true}),timezone:z.string().min(1).max(512),targetRevision:id});
const guarded=item.extend({ifMatch:z.string().regex(/^"[1-9][0-9]*"$/),operationKey});
const recurring=z.strictObject({name:z.string().min(1).max(120),taskId:id,cron:z.string().min(1).max(512),timezone:z.string().min(1).max(512),
  overlapPolicy:z.enum(["skip","queue_one","start_anyway"]),enabled:z.boolean(),runnerId:id.nullable().optional(),targetRevision:id});
const versioned=item.extend({operationKey,expectedRevision:z.number().int().positive()});
const agent=project.extend({agentId:locator});
const binding=agent.extend({scheduleId:locator});
const pins={linkId:id,linkRevision:z.number().int().positive(),expectedSchedulesRevision:z.number().int().min(0),installRevision:id};
const guard=z.strictObject({...pins,impactDigest:z.string().regex(/^[0-9a-f]{64}$/)});
const ruleFields={ruleId:id.optional(),enabled:z.boolean()};
const rules=z.array(z.discriminatedUnion("kind",[
  z.strictObject({...ruleFields,kind:z.literal("cron"),cron:z.string().min(1).max(512),timezone:z.string().min(1).max(512),reviewForAssignments:z.boolean().optional(),requestAtLaunch:z.string().refine(v=>!/[\uD800-\uDFFF\0]/u.test(v)&&[...v.replace(/\r\n?/g,"\n").trim()].length<=8000).nullable().optional()}),
  z.strictObject({...ruleFields,kind:z.literal("event"),reviewForAssignments:z.boolean().optional(),event:id,filters:z.array(z.strictObject({field:id,operator:z.literal("in"),values:z.array(id).min(1).max(32)})).max(5),
    context:z.array(z.literal("producing_run")).max(1)}),
  z.strictObject({...ruleFields,kind:z.literal("mention")}),
])).max(1);
const change=z.strictObject({guard,rules:rules.min(1)});
const schemas={
  schedule_list:project.extend(page),
  schedule_preview:project.extend({from:z.iso.datetime({offset:true}).optional(),schedule:z.union([once,recurring,z.strictObject({agentId:locator,...pins,scheduleId:locator.optional(),rules})])}),
  agent_schedule_list:agent.extend(page),
  agent_schedule_get:binding,
  agent_schedule_attempts:binding.extend(page),
  agent_schedule_preview:agent.extend({...pins,scheduleId:locator.optional(),rules}),
  agent_schedule_create:agent.extend({...change.shape,operationKey}),
  agent_schedule_update:binding.extend({operationKey,expectedRevision:z.number().int().positive(),schedule:change}),
  agent_schedule_run_now:binding.extend({...guard.shape,operationKey}),
  agent_schedule_delete:binding.extend({...guard.shape,operationKey}),
  task_schedule_list:project.extend(page),
  task_schedule_get:item,
  task_schedule_attempts:item.extend(page),
  task_schedule_preview:project.extend(recurring.shape),
  task_schedule_create:project.extend({...recurring.shape,operationKey}),
  task_schedule_update:versioned.extend({schedule:recurring}),
  task_schedule_delete:versioned,
  task_schedule_run_now:versioned,
  scheduled_launch_list:project.extend(page),
  scheduled_launch_get:item,
  scheduled_launch_attempts:item.extend(page),
  scheduled_launch_preview:project.extend(once.shape),
  scheduled_launch_create:project.extend({...once.shape,operationKey}),
  scheduled_launch_reschedule:guarded.extend({schedule:once}),
  scheduled_launch_rearm:guarded.extend({schedule:once}),
  scheduled_launch_cancel:guarded,
  scheduled_launch_run_now:guarded,
};
type ScheduleTool=keyof typeof schemas;
export function isScheduleTool(name:string):name is ScheduleTool{
  return Object.hasOwn(schemas,name);
}
export function validScheduleArguments(name:ScheduleTool,args:Record<string,unknown>){
  return schemas[name].safeParse(args).success;
}
function spec(name:ScheduleTool,description:string):ToolSpec{
  const inputSchema=z.toJSONSchema(schemas[name],{target:"draft-7"}) as ToolSpec["inputSchema"];
  if(name==="task_schedule_create" || name==="task_schedule_preview")
    inputSchema.properties!.runnerId={type:["string","null"],minLength:1,maxLength:256};
  return {description,inputSchema,
    annotations:{readOnlyHint:!("operationKey" in schemas[name].shape)}};
}
export const scheduleToolSpecs={
  schedule_list:spec("schedule_list","List project one-time, recurring task and agent rules including mentions. Use owner tools to manage them."),
  schedule_preview:spec("schedule_preview","Preview one task or agent schedule. Supply an optional offset timestamp from to inspect a clock change."),
  agent_schedule_list:spec("agent_schedule_list","List cron, event and mention rules with current project binding revisions."),
  agent_schedule_get:spec("agent_schedule_get","Read one rule and its binding. Use runNowGuard for a manual cron fire."),
  agent_schedule_attempts:spec("agent_schedule_attempts","Inspect native trigger attempts for the selected rule."),
  agent_schedule_preview:spec("agent_schedule_preview","Preview one rule using the current binding. Include scheduleId and matching ruleId to update. Send scheduleId and empty rules for deletion."),
  agent_schedule_create:spec("agent_schedule_create","Add the reviewed rule. Supply the preview digest in guard.impactDigest and reuse operationKey after uncertainty."),
  agent_schedule_update:spec("agent_schedule_update","Save the reviewed rule with expectedRevision, matching identifiers and operationKey. Omitted private request text is preserved."),
  agent_schedule_run_now:spec("agent_schedule_run_now","Trigger enabled cron once using the fields of runNowGuard and a stable operationKey. Check attempts for outcome."),
  agent_schedule_delete:spec("agent_schedule_delete","Remove the reviewed rule using the deletion digest, binding fields and a stable operationKey."),
  task_schedule_list:spec("task_schedule_list","List recurring project task schedules with revision and timezone."),
  task_schedule_get:spec("task_schedule_get","Read the current configuration, revision and latest attempt."),
  task_schedule_attempts:spec("task_schedule_attempts","Inspect retained schedule attempts, including for a deleted schedule."),
  task_schedule_preview:spec("task_schedule_preview","Preview the next recurring launches. Use the current task revision as targetRevision."),
  task_schedule_create:spec("task_schedule_create","Create a reviewed recurring schedule. Reuse operationKey on retry."),
  task_schedule_update:spec("task_schedule_update","Edit the full taskSchedule with expectedRevision and operationKey. Set enabled false to pause, true to resume."),
  task_schedule_delete:spec("task_schedule_delete","Delete the selected revision with a stable operationKey. Attempts remain available."),
  task_schedule_run_now:spec("task_schedule_run_now","Request one manual occurrence with a stable operationKey. Check status and reason even on HTTP success."),
  scheduled_launch_list:spec("scheduled_launch_list","List one-time project launches. Use nextCursor for the next page."),
  scheduled_launch_get:spec("scheduled_launch_get","Read the one-time schedule, quoted etag and latest dispatch attempt."),
  scheduled_launch_attempts:spec("scheduled_launch_attempts","Read one-time dispatch outcomes. Follow the Run separately after admission."),
  scheduled_launch_preview:spec("scheduled_launch_preview","Check a one-time launch using an absolute timestamp, timezone and current task revision as targetRevision."),
  scheduled_launch_create:spec("scheduled_launch_create","Reserve one automatic task launch at the previewed instant. Reuse operationKey on uncertainty."),
  scheduled_launch_reschedule:spec("scheduled_launch_reschedule","Change the time of a pending launch. Copy its quoted etag into ifMatch and reuse operationKey for retries."),
  scheduled_launch_rearm:spec("scheduled_launch_rearm","Rearm an editable launch with a new future instant, quoted ifMatch and a stable operationKey."),
  scheduled_launch_cancel:spec("scheduled_launch_cancel","Cancel a pending one-time schedule with its quoted ifMatch and a stable operationKey."),
  scheduled_launch_run_now:spec("scheduled_launch_run_now","Claim the launch immediately with quoted ifMatch and a stable operationKey. Check attempts for the dispatch result."),
} satisfies Record<ScheduleTool,ToolSpec>;

export function scheduleRoute(name:ScheduleTool,args:Record<string,unknown>){
  const {slug,agentId,scheduleId,ifMatch:_,cursor,limit,...body}=args;
  const encodedSlug=encodePathSegment(slug,"slug");
  const root="/api/v1/ext/projects/"+encodedSlug+(agentId?"/agents/"+encodePathSegment(agentId,"agentId")+"/schedules":name.startsWith("task_schedule_")?"/schedules":"/scheduled-launches");
  const base=scheduleId?root+"/"+encodePathSegment(scheduleId,"scheduleId"):root;
  const query=new URLSearchParams();
  if(cursor)query.set("cursor",String(cursor));
  if(limit)query.set("limit",String(limit));
  const suffix=query.size?"?"+query:"";
  const collection="/api/v1/ext/projects/"+encodedSlug+"/automations";
  switch(name){
    case "schedule_list":return {method:"GET" as const,path:collection+suffix};
    case "schedule_preview":return {method:"POST" as const,path:collection+"/preview"+(typeof body.from==="string"?"?from="+encodeURIComponent(body.from):""),body:{schedule:body.schedule}};
    case "agent_schedule_preview":return {method:"POST" as const,path:root+"/preview",body:{...body,agentId,...(typeof scheduleId==="string"&&{scheduleId})}};
    case "agent_schedule_get":
    case "agent_schedule_list":return {method:"GET" as const,path:base+suffix};
    case "agent_schedule_attempts":return {method:"GET" as const,path:base+"/attempts"+suffix};
    case "agent_schedule_create":return {method:"POST" as const,path:base,body};
    case "agent_schedule_update":return {method:"PATCH" as const,path:base,body};
    case "agent_schedule_delete":return {method:"POST" as const,path:base+"/delete",body};
    case "agent_schedule_run_now":return {method:"POST" as const,path:base+"/run-now",body};
    case "task_schedule_get":
    case "task_schedule_list":return {method:"GET" as const,path:base+suffix};
    case "task_schedule_attempts":return {method:"GET" as const,path:base+"/attempts"+suffix};
    case "task_schedule_create":return {method:"POST" as const,path:base,body};
    case "task_schedule_preview":return {method:"POST" as const,path:base+"/preview",body};
    case "task_schedule_update":return {method:"PATCH" as const,path:base,body};
    case "task_schedule_delete":return {method:"POST" as const,path:base+"/delete",body};
    case "task_schedule_run_now":return {method:"POST" as const,path:base+"/run-now",body};
    case "scheduled_launch_get":
    case "scheduled_launch_list":return {method:"GET" as const,path:base+suffix};
    case "scheduled_launch_attempts":return {method:"GET" as const,path:base+"/attempts"+suffix};
    case "scheduled_launch_create":return {method:"POST" as const,path:base,body};
    case "scheduled_launch_preview":return {method:"POST" as const,path:base+"/preview",body};
    case "scheduled_launch_reschedule":return {method:"PATCH" as const,path:base,body};
    case "scheduled_launch_rearm":return {method:"POST" as const,path:base+"/rearm",body};
    case "scheduled_launch_cancel":return {method:"POST" as const,path:base+"/cancel"};
    case "scheduled_launch_run_now":return {method:"POST" as const,path:base+"/run-now"};
  }
}
