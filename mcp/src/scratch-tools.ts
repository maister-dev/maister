import type { ToolSpec } from "./specs/types";

import {z} from "zod";

import {encodePathSegment} from "./path-segment";

const id=z.string().min(1).max(256);
const segment=id.refine(value=>value!=="."&&value!=="..");
const project={slug:segment};
const address={...project,runId:segment};
const pagination={cursor:z.string().min(1).max(2048).optional(),limit:z.int().min(1).max(100).optional()};
const operationKey=z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);
const message=z.string().trim().min(1).max(60000);
const expectedRevision=z.int().positive();
const control={...address,expectedRevision,attemptId:id,operationKey};
const destructive=z.strictObject({...control,confirm:z.literal(true)});
const selection={...address,expectedRevision,taskId:id,mode:z.enum(["copy","link"]),selectionIds:z.array(id).max(100)};
const inputIds=z.array(id).max(10).refine(ids=>new Set(ids).size===ids.length).optional();
const sha256=z.string().regex(/^[0-9a-f]{64}$/);
const schemas={
 scratch_input_reserve:z.strictObject({...project,name:z.string().min(1).max(512),size:z.int().min(0),sha256,mediaType:z.string().min(1).max(512),runId:id.optional(),operationKey}),
 scratch_input_status:z.strictObject({...project,uploadId:segment}),
 scratch_interrupt:z.strictObject(control),
 scratch_stop:destructive,
 scratch_discard:destructive,
 scratch_recover:z.strictObject({...control,prompt:message}),
 scratch_branch:z.strictObject({...address,expectedRevision,checkpointId:id,message,operationKey}),
 scratch_handoff_preview:z.strictObject(selection),
 scratch_handoff:z.strictObject({...selection,previewDigest:z.string().regex(/^[a-f0-9]{64}$/),expiresAt:z.iso.datetime(),confirmShare:z.literal(true).optional(),operationKey}).refine(a=>(a.mode==="link")===Boolean(a.confirmShare)),
 scratch_messages:z.strictObject({...address,...pagination}),
 scratch_send:z.strictObject({...address,message,operationKey,turnId:id,clientMessageId:operationKey,inputIds}).refine(a=>a.clientMessageId===a.operationKey&&!a.clientMessageId.startsWith("scratch-ask:")),
 scratch_wait:z.strictObject({...address,cursor:pagination.cursor,timeoutSeconds:z.int().min(1).max(30).optional()}),
 scratch_options:z.strictObject(project),
 scratch_start:z.strictObject({...project,runnerId:id,message,operationKey,inputIds}),
 scratch_list:z.strictObject({...project,...pagination}),
 scratch_get:z.strictObject(address),
};
type ScratchTool=keyof typeof schemas;
export function isScratchTool(name:string):name is ScratchTool{return Object.hasOwn(schemas,name);}
export function validScratchArguments(name:ScratchTool,args:Record<string,unknown>){return schemas[name].safeParse(args).success;}
function spec(name:ScratchTool,description:string,readOnlyHint:boolean):ToolSpec{
 return {description,inputSchema:z.toJSONSchema(schemas[name],{target:"draft-7"}) as ToolSpec["inputSchema"],annotations:{readOnlyHint}};
}
export const scratchToolSpecs={
 scratch_input_reserve:spec("scratch_input_reserve","Reserve a Scratch file upload draft and obtain an HTTP putPath for raw bytes. Omit runId for launch (scratch:start) or supply runId for an existing Run (scratch:message).",false),
 scratch_input_status:spec("scratch_input_status","Check a Scratch file upload draft status. Only a sealed draft yields an inputId for scratch_start or scratch_send.",true),
 scratch_interrupt:spec("scratch_interrupt","Cancel the in-flight prompt on my current attempt.",false),
 scratch_stop:spec("scratch_stop","Stop my current Scratch session and keep the worktree for review. Confirm explicitly.",false),
 scratch_recover:spec("scratch_recover","Resume my crashed Scratch Run with a new prompt on its approved original placement.",false),
 scratch_discard:spec("scratch_discard","Discard my Scratch workbench after explicit confirmation. Review preservation and state before proceeding.",false),
 scratch_branch:spec("scratch_branch","Branch from a retained user-message checkpointId with a new prompt. Read the new nativeId for launch status.",false),
 scratch_handoff:spec("scratch_handoff","Publish only the reviewed text as a literal comment or explicitly confirm project visibility for the whole conversation. Reuse the preview input and proof.",false),
 scratch_handoff_preview:spec("scratch_handoff_preview","Review exact text, target and audience. Copy requires selected message IDs. Link uses an empty list and reveals the conversation to the project.",true),
 scratch_messages:spec("scratch_messages","Read my user and assistant transcript. Restart pagination on a changed snapshot. Omitted content and truncated previews cannot be shared.",true),
 scratch_send:spec("scratch_send","Send text against the latest turnId. Use the same fresh ID for clientMessageId and operationKey. Repeat both on retry. A queued message still awaits delivery.",false),
 scratch_wait:spec("scratch_wait","Wait up to 30 seconds for a change from scratch_get's cursor. Refresh messages by ID and use hitlPath for pending decisions.",true),
 scratch_options:spec("scratch_options","List candidate runner IDs for my private project Scratch Run and check launch grants.",true),
 scratch_start:spec("scratch_start","Start a private text dialog on the project main branch. Reuse operationKey for this exact input. Check scratch_get with nativeId for the actual state.",false),
 scratch_list:spec("scratch_list","Page through my project Scratch Runs. Restart from the first page on resync.",true),
 scratch_get:spec("scratch_get","Read current dialog status, attempt and visibility for my project Scratch Run.",true),
} satisfies Record<ScratchTool,ToolSpec>;
export function scratchRoute(name:ScratchTool,args:Record<string,unknown>){
 const {slug,...rest}=args;
 const base="/api/v1/ext/projects/"+encodePathSegment(slug,"slug")+"/scratch-runs";
 if(name==="scratch_input_reserve")return {method:"POST" as const,path:base+"/inputs",body:rest};
 if(name==="scratch_input_status")return {method:"GET" as const,path:base+"/inputs/"+encodePathSegment(rest.uploadId,"uploadId")};
 const {runId,...body}=rest;
 const path=runId?base+"/"+encodePathSegment(runId,"runId"):base;
 if(name==="scratch_start"||name==="scratch_send")return {method:"POST" as const,path:path+(name==="scratch_send"?"/messages":""),body};
 if(["scratch_interrupt","scratch_stop","scratch_recover","scratch_discard","scratch_branch","scratch_handoff","scratch_handoff_preview"].includes(name))
  return {method:"POST" as const,path:path+"/"+name.slice(8).replace("_","/"),body};
 const query=new URLSearchParams(Object.entries(body).filter(([,v])=>v!==undefined).map(([k,v]):[string,string]=>[k,String(v)]));
 return {method:"GET" as const,path:path+(name==="scratch_options"?"/options":name==="scratch_messages"?"/messages":name==="scratch_wait"?"/wait":"")+(query.size?"?"+query:"")};
}
