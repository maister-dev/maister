import type {ToolSpec} from "./tools";

import {z} from "zod";

import {TOOL_OP} from "./operation-manifest";

const id=z.string().uuid();
const address={spaceId:id};
const pagination={cursor:z.string().min(1).max(2048).optional(),limit:z.int().min(1).max(100).optional()};
const operationKey=z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);
const name=z.string().min(1).max(120);
const role=z.enum(["owner","contributor","reader"]);
const email=z.email().max(254);
const generation=z.int().nonnegative();
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const guard={...address,expectedScopeGeneration:generation,ifMatch:z.string().regex(/^"[1-9][0-9]*"$/),impactDigest:digest,operationKey};
const kind=z.enum(["blocks","depends_on","parent_of","requires","duplicate_of"]);
const refKind=z.enum(["knowledge","artifact","discussion","task","external"]);
const targetId=z.string().min(1).max(256);
const discussion={discussionId:id};
const schemas={
 space_discussion_list:z.strictObject({...pagination}),
 space_discussion_create:z.strictObject({title:z.string().min(1).max(200),spaceId:id.optional(),expectedScopeGeneration:z.int().positive().optional(),operationKey}),
 space_discussion_get:z.strictObject({...discussion}),
 space_discussion_history:z.strictObject({...discussion,...pagination}),
 space_discussion_append:z.strictObject({...discussion,clientMessageId:operationKey,body:z.string().min(1).max(20000),expectedScopeGeneration:z.int().positive(),contextEpoch:z.int().positive(),selectedProjectIds:z.array(id).max(50).optional(),refProjectIds:z.array(id).max(20).optional(),refTaskIds:z.array(id).max(20).optional(),operationKey}),
 space_discussion_context:z.strictObject({...discussion,...pagination}),
 space_discussion_stop:z.strictObject({...discussion,expectedAttemptId:id,operationKey}),
 space_discussion_bind_preview:z.strictObject({...discussion,targetScopeKind:z.enum(["project","space"]),targetScopeId:id}),
 space_discussion_bind:z.strictObject({...discussion,previewToken:z.string().min(16).max(512),expectedScopeGeneration:z.int().positive(),operationKey}),
 space_reference_list:z.strictObject({...address,...pagination}),
 space_reference_link:z.strictObject({...guard,refKind,targetId,projectId:id.optional(),targetRevision:z.int().positive().optional(),targetDigest:digest.optional()}),
 space_reference_unlink:z.strictObject({...guard,referenceId:id}),
 space_relation_list:z.strictObject({...address,...pagination}),
 space_relation_create:z.strictObject({...guard,fromTaskId:id,toTaskId:id,kind}),
 space_relation_delete:z.strictObject({...guard,relationId:id}),
 space_create:z.strictObject({name,slug:z.string().max(64).regex(/^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/),description:z.string().max(4000).optional(),projectIds:z.array(id).max(50).optional(),operationKey}),
 space_impact:z.strictObject({...address,revision:z.int().positive(),expectedScopeGeneration:generation,action:z.enum(["rename","retire","restore","member_invite","member_role","member_remove","project_enroll","project_withdraw","reference_link","reference_unlink","relation_create","relation_delete"]),refKind:refKind.optional(),targetRevision:z.int().positive().optional(),targetDigest:digest.optional(),kind:kind.optional(),fromTaskId:id.optional(),toTaskId:id.optional(),name:name.optional(),targetId:z.string().min(1).max(256).optional(),role:role.optional(),email:email.optional(),projectId:id.optional()}),
 space_rename:z.strictObject({...guard,name}),
 space_retire:z.strictObject({...guard}),
 space_restore:z.strictObject({...guard}),
 space_member_list:z.strictObject({...address,...pagination}),
 space_member_invite:z.strictObject({...guard,email,role}),
 space_member_role:z.strictObject({...guard,memberId:id,role}),
 space_member_remove:z.strictObject({...guard,memberId:id}),
 space_project_list:z.strictObject({...address,...pagination}),
 space_project_enroll:z.strictObject({...guard,projectId:id}),
 space_project_withdraw:z.strictObject({...guard,projectId:id}),
 space_list:z.strictObject({...pagination,q:z.string().trim().min(1).max(120).optional()}),
 space_get:z.strictObject(address),
 space_overview:z.strictObject(address),
};
type SpaceTool=keyof typeof schemas;
export function isSpaceTool(name:string):name is SpaceTool{return Object.hasOwn(schemas,name);}
export function validSpaceArguments(name:SpaceTool,args:Record<string,unknown>){return schemas[name].safeParse(args).success;}
function spec(name:SpaceTool,description:string,readOnlyHint=true):ToolSpec{
 return {description,inputSchema:z.toJSONSchema(schemas[name],{target:"draft-7"}) as ToolSpec["inputSchema"],annotations:{readOnlyHint}};
}
export const spaceToolSpecs={
 space_discussion_list:spec("space_discussion_list","Discover Product discussions I can access."),
 space_discussion_create:spec("space_discussion_create","Create an unbound Product discussion or include both a Space ID and current Space generation.",false),
 space_discussion_get:spec("space_discussion_get","Read current scope generation, context epoch, active attempt and visible proposal head."),
 space_discussion_history:spec("space_discussion_history","Read authorized text messages, newest first."),
 space_discussion_append:spec("space_discussion_append","Submit one scoped question. Keep both identifiers unchanged on retry. A stored message awaits the Space Librarian reply.",false),
 space_discussion_context:spec("space_discussion_context","List current project choices for this discussion."),
 space_discussion_stop:spec("space_discussion_stop","Request cancellation of the reviewed active discussion attempt.",false),
 space_discussion_bind_preview:spec("space_discussion_bind_preview","Review the audience and messages affected by binding this unbound Product discussion."),
 space_discussion_bind:spec("space_discussion_bind","Bind an unbound discussion to the reviewed project or Space.",false),
 space_reference_list:spec("space_reference_list","List currently readable references."),
 space_reference_link:spec("space_reference_link","Link a reviewed native resource or external web reference.",false),
 space_reference_unlink:spec("space_reference_unlink","Unlink a reviewed reference by ID.",false),
 space_relation_list:spec("space_relation_list","List standalone cross-project task edges visible at both ends."),
 space_relation_create:spec("space_relation_create","Create the reviewed directed edge. Both active projects must allow relation changes.",false),
 space_relation_delete:spec("space_relation_delete","Delete the reviewed standalone relation. Initiative edges require an amendment.",false),
 space_create:spec("space_create","Create a Space. Initial enrollment also requires spaces:projects and project membership management.",false),
 space_impact:spec("space_impact","Review a change with the exact new values. For role or removal pass the user as targetId. Use the digest as impactDigest, and quote revision in ifMatch."),
 space_rename:spec("space_rename","Apply the reviewed Space name.",false),
 space_retire:spec("space_retire","Retire a reviewed Space and change its scope generation.",false),
 space_restore:spec("space_restore","Restore a retired Space after review.",false),
 space_member_list:spec("space_member_list","List members of my Space."),
 space_member_invite:spec("space_member_invite","Invite the reviewed active user by email.",false),
 space_member_role:spec("space_member_role","Change a member role after review.",false),
 space_member_remove:spec("space_member_remove","Remove the reviewed Space member.",false),
 space_project_list:spec("space_project_list","List visible active enrollments."),
 space_project_enroll:spec("space_project_enroll","Enroll the reviewed project without granting repository access.",false),
 space_project_withdraw:spec("space_project_withdraw","Withdraw the reviewed project. This can hold work.",false),
 space_list:spec("space_list","Search my Spaces and visible projects. Keep filter and page size on continuation."),
 space_get:spec("space_get","Read the Space revision, generation and available actions."),
 space_overview:spec("space_overview","Read authorized Space project summaries and initiative progress."),
} satisfies Record<SpaceTool,ToolSpec>;

export function spaceRoute(name:SpaceTool,args:Record<string,unknown>){
 const binding=TOOL_OP[name]!;
 const path=binding.path.replace(/\{(\w+)\}/g,(_,key:string)=>encodeURIComponent(String(args[key])));
 const body=Object.fromEntries(Object.entries(args).filter(([key])=>key!=="ifMatch"&&!binding.path.includes("{"+key+"}")));
 if(binding.method==="post")return {method:"POST" as const,path,body};
 const query=new URLSearchParams(Object.entries(body).map(([k,v]):[string,string]=>[k,String(v)]));
 return {method:"GET" as const,path:path+(query.size?"?"+query:"")};
}
