import type { ToolSpec } from "./specs/types";

import {z} from "zod";

import {encodePathSegment} from "./path-segment";

const id=z.string().min(1).max(256);
const segment=id.refine(value=>value!=="."&&value!=="..");
const address={runId:segment,waitId:segment};
const headSha=z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const consentDigest=z.string().regex(/^[0-9a-f]{64}$/);
const purpose=z.enum(["attention","reference"]);
export const connection=z.strictObject({
  subscriptionId:z.uuid(),connectionId:z.uuid(),intentRevision:z.int().positive(),destinationRevision:z.int().positive(),
  enabled:z.boolean(),purpose,maskedDestination:id,events:z.array(id).optional(),projectIds:z.array(z.uuid()).optional(),
});
const webhook=z.strictObject({url:z.string().min(1).max(4096),signingSecretRef:z.string().regex(/^env:[A-Za-z_][A-Za-z_0-9]*$/)});
const projectIds=z.array(z.uuid()).max(100).optional();
const eventTypes=z.array(z.enum(["attention.decision_opened","attention.decision_closed","attention.decisions_changed","attention.digest",
  "task.changed","comment.created","clarification.changed","hitl.delivery_changed","schedule.changed","launch.changed","result.changed","initiative.hold_changed"])).min(1);
const destination={purpose:purpose.optional(),webhook:webhook.optional(),eventTypes:eventTypes.optional(),projectIds};
const delivery={subscriptionId:segment,deliveryId:segment};
const schemas={
  notification_delivery_list:z.strictObject({subscriptionId:segment,cursor:z.string().min(1).max(2048).optional(),limit:z.int().min(1).max(100).optional()}),
  notification_delivery_get:z.strictObject(delivery),
  notification_delivery_replay:z.strictObject({...delivery,connectionId:id,intentRevision:z.int().positive(),destinationRevision:z.int().positive(),operationKey:z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/)}),
  event_reference_resolve:z.strictObject({reference:id}),
  notification_subscription_list:z.strictObject({}),
  notification_subscription_preview:z.strictObject({...destination,action:z.enum(["create","replace","disable","delete"]),previous:connection.optional()}),
  notification_subscription_create:z.strictObject({action:z.enum(["create"]),purpose,webhook,eventTypes,projectIds,consentDigest}),
  notification_subscription_update:z.strictObject({...destination,action:z.enum(["replace","disable"]),previous:connection,consentDigest}),
  notification_subscription_delete:z.strictObject({previous:connection,consentDigest}),
  wait_callback_get:z.strictObject({slug:segment,signal:z.string().min(1).max(128),
    ref:z.string().min(1).max(512).regex(/^refs\/heads\/[A-Za-z0-9_][A-Za-z0-9._/-]{0,250}$/),
    headSha,providerExecutionId:id.optional()}),
  wait_status_get:z.strictObject({...address,receiptId:id.optional()}),
  wait_signal:z.strictObject({...address,name:z.string().min(1).max(128),outcome:z.string().min(1).max(64),
    headSha:headSha.optional(),payload:z.unknown().optional(),operationKey:z.string().min(1).max(128).regex(/^[ -~]+$/).refine(v=>v.trim().length>0)}),
  space_release_observe:z.strictObject({spaceId:z.uuid(),stepId:z.uuid(),sourceKind:z.enum(["external_observer"]),
    verdict:z.enum(["verified","mismatch","failed"]),leaseEpoch:z.number().int().positive(),
    observedRef:id,observedDigest:z.string().regex(/^[a-f0-9]{64}$/).nullish(),summary:z.string().min(1).max(4000),
    evidence:z.record(z.string(),z.unknown()).optional(),operationKey:z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/)}),
};

type SignalTool=keyof typeof schemas;
export function isSignalTool(name:string):name is SignalTool {
  return Object.hasOwn(schemas,name);
}

function spec(name:SignalTool,description:string):ToolSpec{
  const inputSchema=z.toJSONSchema(schemas[name],{target:"draft-7"}) as ToolSpec["inputSchema"];
  if(name==="space_release_observe"){
    inputSchema.properties!.observedDigest={type:["string","null"],pattern:"^[a-f0-9]{64}$"};
    inputSchema.properties!.sourceKind={type:"string",enum:["external_observer"]};
  }
  return {description,inputSchema,annotations:{readOnlyHint:name.endsWith("_get")||name.endsWith("_list")||name==="event_reference_resolve"||name==="notification_subscription_preview"}};
}

export const signalToolSpecs={
  notification_delivery_list:spec("notification_delivery_list","List receipts for a personal subscription with a credential-bound cursor. Access to each source is checked again."),
  notification_delivery_get:spec("notification_delivery_get","Check the original connection, delivery outcome and eligibility for replay."),
  notification_delivery_replay:spec("notification_delivery_replay","Queue a new delivery for an eligible terminal failure on the same reviewed destination. Reuse operationKey to recover the new receipt."),
  event_reference_resolve:spec("event_reference_resolve","Resolve an opaque signed notification pointer under current source permissions. Read content through the appropriate resource tool."),
  notification_subscription_list:spec("notification_subscription_list","List personal connections with masked destinations, purposes and both revisions. Web Push has no connection ID."),
  notification_subscription_preview:spec("notification_subscription_preview","Review the exact URL, env reference, purpose and events before creation or replacement. Include previous for any existing connection. Show the impact and destination to the owner before confirming."),
  notification_subscription_create:spec("notification_subscription_create","Create an independent personal destination with the confirmed preview digest. Reference events also require notifications:events."),
  notification_subscription_update:spec("notification_subscription_update","Replace or disable a reviewed connection using its previous record and the confirmed digest. Replacement requires purpose, webhook and eventTypes."),
  notification_subscription_delete:spec("notification_subscription_delete","Delete the reviewed personal connection using its previous record and the confirmed delete digest. Retain delivery history."),
  wait_callback_get:spec("wait_callback_get","Find the unique push CI callback for this project's signal, publication ref and head. If ambiguous use the original Run and wait IDs."),
  wait_signal:spec("wait_signal","Record a generic or CI push signal for one occurrence. Reuse operationKey with the same payload. Check application independently of delivery."),
  wait_status_get:spec("wait_status_get","Read the issuer's receipt after delivery or closure. Supply receiptId for multiple deliveries."),
  space_release_observe:spec("space_release_observe","Record independent observer evidence for the current lease epoch. Reuse operationKey on retry. Check verdict and stepStatus even on 201. This does not authorize a release."),
} satisfies Record<SignalTool,ToolSpec>;

export function validSignalArguments(name:SignalTool,args:Record<string,unknown>):boolean{
  const parsed = schemas[name].safeParse(args);
  if (!parsed.success) return false;
  if (
    (name === "notification_subscription_preview" ||
      name === "notification_subscription_create" ||
      name === "notification_subscription_update") &&
    "purpose" in parsed.data &&
    "eventTypes" in parsed.data &&
    parsed.data.purpose &&
    parsed.data.eventTypes
  ) {
    const isAttentionEvent = (t: string) => t.startsWith("attention.");
    if (
      parsed.data.purpose === "attention" &&
      !parsed.data.eventTypes.every(isAttentionEvent)
    )
      return false;
    if (
      parsed.data.purpose === "reference" &&
      parsed.data.eventTypes.some(isAttentionEvent)
    )
      return false;
    if (
      parsed.data.purpose === "reference" &&
      "projectIds" in parsed.data &&
      parsed.data.projectIds?.length &&
      parsed.data.eventTypes.includes("initiative.hold_changed")
    )
      return false;
  }
  return true;
}

export function signalRoute(name:SignalTool,args:Record<string,unknown>){
  const base="/api/v1/ext";
  const part=(param:string)=>encodePathSegment(args[param],param);
  const subscriptions=base+"/notification-subscriptions";
  if(name==="event_reference_resolve")return {method:"POST" as const,path:base+"/event-references/resolve",body:args};
  if(name.startsWith("notification_delivery_")){
    const {subscriptionId,deliveryId,...body}=args;
    const collection=subscriptions+"/"+part("subscriptionId")+"/deliveries";
    if(name==="notification_delivery_list"){
      const query=new URLSearchParams(Object.entries(body).filter(([,v])=>v!==undefined).map(([k,v]):[string,string]=>[k,String(v)]));
      return {method:"GET" as const,path:collection+(query.size?"?"+query:"")};
    }
    const path=collection+"/"+part("deliveryId");
    return name==="notification_delivery_get"?{method:"GET" as const,path}:{method:"POST" as const,path:path+"/replay",body};
  }
  if(name==="notification_subscription_list")return {method:"GET" as const,path:subscriptions};
  if(name==="notification_subscription_preview")return {method:"POST" as const,path:subscriptions+"/preview",body:args};
  if(name==="notification_subscription_create")return {method:"POST" as const,path:subscriptions,body:args};
  if(name==="notification_subscription_update"||name==="notification_subscription_delete"){
    const path=subscriptions+"/"+encodePathSegment(connection.parse(args.previous).subscriptionId,"subscriptionId");
    return name==="notification_subscription_update"?{method:"PATCH" as const,path,body:args}:{method:"DELETE" as const,path};
  }
  if(name==="wait_callback_get"){
    const {slug,...query}=schemas.wait_callback_get.parse(args);
    return {method:"GET" as const,path:base+"/projects/"+encodePathSegment(slug,"slug")+"/waits/callback?"+new URLSearchParams(query)};
  }
  if(name==="space_release_observe"){
    const {spaceId,stepId,...body}=args;
    return {method:"POST" as const,path:base+"/spaces/"+part("spaceId")+"/release-steps/"+part("stepId")+"/observations",body};
  }
  const path=base+"/runs/"+part("runId")+"/waits/"+part("waitId");
  if(name==="wait_status_get")
    return {method:"GET" as const,path:path+"/status"+(args.receiptId?"?receiptId="+encodeURIComponent(String(args.receiptId)):"")};
  const {runId,waitId,...body}=args;
  return {method:"POST" as const,path:path+"/signal",body};
}
