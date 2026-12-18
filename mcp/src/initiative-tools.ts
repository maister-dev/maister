import type {ToolSpec} from "./tools";

import {z} from "zod";

import {TOOL_OP} from "./operation-manifest";

const id=z.string().uuid();
const address={spaceId:id};
const pagination={cursor:z.string().min(1).max(2048).optional(),limit:z.int().min(1).max(100).optional()};
const point={...address,initiativeId:id};
const operationKey=z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);
const draft={discussionId:id,proposalId:id};
const revision=z.int().positive().max(2147483647);
const expectedHead=z.string().regex(/^[1-9][0-9]{0,9}$/);
const itemId=z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const title=z.string().min(1).max(200);
const item=z.strictObject({itemId,projectId:id,title,summary:z.string().max(4000)});
const edge=z.strictObject({fromItemId:itemId,toItemId:itemId,kind:z.enum(["blocks","depends_on","parent_of","requires","duplicate_of"]),reason:z.string().min(1).max(500)});
const payload=z.strictObject({title,outcomeSummary:z.string().max(8000),coverageKind:z.enum(["deliverable_only","release_coupled"]),criteria:z.array(z.strictObject({criterionId:itemId,summary:z.string().min(1).max(1000)})).min(1).max(32),items:z.array(item).min(1).max(100),edges:z.array(edge).max(100)});
const guard={expectedHead,expectedScopeGeneration:revision,contextEpoch:revision};
const publication={...guard,taskPublications:z.array(item).max(100)};
const amend={...point,proposalId:id,agreementRevision:z.int().positive(),...publication};
const previewId=z.string().min(1).max(256);
const schemas={
 initiative_evidence:z.strictObject({...point,expectedScopeGeneration:revision,expectedAgreementRevision:revision,expectedReviewGeneration:revision,criterionIds:z.array(z.string().min(1).max(64)).min(1).max(32),artifactRevisionId:id,operationKey}),
 initiative_review_inputs:z.strictObject(point),
 initiative_review:z.strictObject({...point,expectedScopeGeneration:revision,reviewBasisId:id,decision:z.enum(["accept","return"]),comment:z.string().min(1).max(4000).optional(),affectedIds:z.array(z.string().min(1).max(128)).max(100).optional(),operationKey}),
 initiative_confirm_preview:z.strictObject({...draft,...publication}),
 initiative_confirm:z.strictObject({...draft,...publication,operationKey,previewId}),
 initiative_amend_preview:z.strictObject(amend),
 initiative_amend:z.strictObject({...amend,operationKey,previewId}),
 initiative_proposal_get:z.strictObject({...draft,revision:revision.optional()}),
 initiative_proposal_diff:z.strictObject({...draft,...guard,payload}),
 initiative_proposal_edit:z.strictObject({...draft,...guard,payload,operationKey}),
 initiative_list:z.strictObject({...address,...pagination}),
 initiative_get:z.strictObject(point),
};
type InitiativeTool=keyof typeof schemas;
export function isInitiativeTool(name:string):name is InitiativeTool{return Object.hasOwn(schemas,name);}
export function validInitiativeArguments(name:InitiativeTool,args:Record<string,unknown>){if(name==="initiative_review"&&args.decision==="return"&&(typeof args.comment!=="string"||!args.comment.trim()))return false;return schemas[name].safeParse(args).success;}
function spec(name:InitiativeTool,description:string,readOnlyHint=true):ToolSpec{
 return {description,inputSchema:z.toJSONSchema(schemas[name],{target:"draft-7"}) as ToolSpec["inputSchema"],annotations:{readOnlyHint}};
}
export const initiativeToolSpecs={
 initiative_evidence:spec("initiative_evidence","Attach a visible artifact revision to the current agreement and selected criteria.",false),
 initiative_review_inputs:spec("initiative_review_inputs","Inspect eligible artifacts, evidence and the current basis for review."),
 initiative_review:spec("initiative_review","As the named reviewer accept this basis or return work with a required comment. Grants no release execution.",false),
 initiative_confirm_preview:spec("initiative_confirm_preview","Review the exact proposed task statements and destination boards before confirmation."),
 initiative_confirm:spec("initiative_confirm","Publish the reviewed task text and dependencies once. Retry with the same operation key and selection.",false),
 initiative_amend_preview:spec("initiative_amend_preview","Check the selected draft and publication audience against the agreement revision."),
 initiative_amend:spec("initiative_amend","Amend a single reviewed agreement. Retry with the original proposal, key and preview.",false),
 initiative_proposal_get:spec("initiative_proposal_get","Read a visible proposal head or historical revision."),
 initiative_proposal_diff:spec("initiative_proposal_diff","Compare proposed criteria, tasks, destinations and directed dependencies without publishing."),
 initiative_proposal_edit:spec("initiative_proposal_edit","Revise the exact draft as its author or Space owner. This creates no tasks.",false),
 initiative_list:spec("initiative_list","List visible agreements, progress and holds in one Space."),
 initiative_get:spec("initiative_get","Inspect an agreement, its native tasks, dependencies, missing evidence and release holds."),
} satisfies Record<InitiativeTool,ToolSpec>;
export function initiativeRoute(name:InitiativeTool,args:Record<string,unknown>){
 const binding=TOOL_OP[name]!;
 const path=binding.path.replace(/\{(\w+)\}/g,(_,key:string)=>encodeURIComponent(String(args[key])));
 const body=Object.fromEntries(Object.entries(args).filter(([key])=>key!=="ifMatch"&&!binding.path.includes("{"+key+"}")));
 if(binding.method==="patch")return {method:"PATCH" as const,path,body};
 if(binding.method==="post")return {method:"POST" as const,path,body};
 const query=new URLSearchParams(Object.entries(body).map(([k,v]):[string,string]=>[k,String(v)]));
 return {method:"GET" as const,path:path+(query.size?"?"+query:"")};
}
