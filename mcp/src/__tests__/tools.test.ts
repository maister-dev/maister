import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";

import { readyQualification } from "../../test-support/qualification";

import { dispatchTool, toolNamesForToolset, TOOL_SPECS } from "@/tools";
import { TOOLSETS } from "@/toolsets";

const BASE_URL = "http://localhost:3000";
const AUTH = "Bearer mai_test";

const httpCtx = {
  transport: "http" as const,
  inboundAuthorization: AUTH,
};

let fetchSpy: MockInstance<typeof fetch>;

function mockOnce(body: unknown, status: number): void {
  fetchSpy.mockResolvedValueOnce(
    new Response(JSON.stringify(body), { status }),
  );
}

function lastRequest(): { url: string; init: RequestInit } {
  const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];

  return { url, init };
}

function headerAuth(init: RequestInit): string | undefined {
  return (init.headers as Record<string, string>).Authorization;
}

function parsedBody(init: RequestInit): unknown {
  return init.body === undefined ? undefined : JSON.parse(init.body as string);
}

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch") as unknown as MockInstance<
    typeof fetch
  >;
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("maps installation grant scopes without including project mutation tools", () => {
  expect(
    toolNamesForToolset("installation", [
      "runs:read",
      "agent_memory:propose",
      "runs:launch",
      "*",
    ]).sort(),
  ).toEqual(["memory", "memory_promote", "run_get"]);
  expect(toolNamesForToolset("installation", ["runs:launch"])).toEqual([]);
});

describe("TOOL_SPECS registry", () => {
  it("preserves published tool order across domain groups and filtered profiles", () => {
    const publishedNames = [
      "space_discussion_list",
      "space_discussion_create",
      "space_discussion_get",
      "space_discussion_history",
      "space_discussion_append",
      "space_discussion_context",
      "space_discussion_stop",
      "space_discussion_bind_preview",
      "space_discussion_bind",
      "space_reference_list",
      "space_reference_link",
      "space_reference_unlink",
      "space_relation_list",
      "space_relation_create",
      "space_relation_delete",
      "space_create",
      "space_impact",
      "space_rename",
      "space_retire",
      "space_restore",
      "space_member_list",
      "space_member_invite",
      "space_member_role",
      "space_member_remove",
      "space_project_list",
      "space_project_enroll",
      "space_project_withdraw",
      "space_list",
      "space_get",
      "space_overview",
      "initiative_evidence",
      "initiative_review_inputs",
      "initiative_review",
      "initiative_confirm_preview",
      "initiative_confirm",
      "initiative_amend_preview",
      "initiative_amend",
      "initiative_proposal_get",
      "initiative_proposal_diff",
      "initiative_proposal_edit",
      "initiative_list",
      "initiative_get",
      "scratch_input_reserve",
      "scratch_input_status",
      "scratch_interrupt",
      "scratch_stop",
      "scratch_recover",
      "scratch_discard",
      "scratch_branch",
      "scratch_handoff",
      "scratch_handoff_preview",
      "scratch_messages",
      "scratch_send",
      "scratch_wait",
      "scratch_options",
      "scratch_start",
      "scratch_list",
      "scratch_get",
      "notification_delivery_list",
      "notification_delivery_get",
      "notification_delivery_replay",
      "event_reference_resolve",
      "notification_subscription_list",
      "notification_subscription_preview",
      "notification_subscription_create",
      "notification_subscription_update",
      "notification_subscription_delete",
      "wait_callback_get",
      "wait_signal",
      "wait_status_get",
      "space_release_observe",
      "schedule_list",
      "schedule_preview",
      "agent_schedule_list",
      "agent_schedule_get",
      "agent_schedule_attempts",
      "agent_schedule_preview",
      "agent_schedule_create",
      "agent_schedule_update",
      "agent_schedule_run_now",
      "agent_schedule_delete",
      "task_schedule_list",
      "task_schedule_get",
      "task_schedule_attempts",
      "task_schedule_preview",
      "task_schedule_create",
      "task_schedule_update",
      "task_schedule_delete",
      "task_schedule_run_now",
      "scheduled_launch_list",
      "scheduled_launch_get",
      "scheduled_launch_attempts",
      "scheduled_launch_preview",
      "scheduled_launch_create",
      "scheduled_launch_reschedule",
      "scheduled_launch_rearm",
      "scheduled_launch_cancel",
      "scheduled_launch_run_now",
      "agent_event_sources",
      "agent_event_submit",
      "agent_attempts",
      "agent_retry",
      "agent_preflight",
      "agent_launch",
      "agent_binding_preview",
      "agent_attach",
      "agent_update",
      "agent_detach",
      "agent_list",
      "agent_get",
      "agent_vault_list",
      "agent_vault_view",
      "agent_vault_search",
      "agent_vault_backlinks",
      "agent_vault_tags",
      "agent_vault_propose_edit",
      "space_repository_tree",
      "space_repository_file",
      "operation_get",
      "observatory_summary",
      "task_launch_options",
      "task_launch",
      "task_launch_status",
      "task_launch_cancel",
      "task_launch_replace",
      "task_launch_options_v2",
      "task_launch_v2",
      "task_launch_status_v2",
      "task_launch_cancel_v2",
      "task_launch_replace_v2",
      "assignment_get",
      "assignment_question_ask",
      "assignment_question_respond",
      "assignment_context_get",
      "assignment_context_update",
      "knowledge_search",
      "knowledge_get",
      "knowledge_folders",
      "knowledge_connections",
      "knowledge_result_get",
      "personal_memory_search",
      "personal_memory_get",
      "knowledge_evidence",
      "knowledge_conflicts",
      "knowledge_capture_source",
      "knowledge_witness_get",
      "knowledge_propose",
      "knowledge_proposal_get",
      "knowledge_proposals_list",
      "knowledge_decide",
      "knowledge_confirm",
      "proposal_reviews_list",
      "proposal_review_get",
      "proposal_review_decide",
      "personal_vault_list",
      "personal_vault_view",
      "personal_vault_revisions",
      "personal_vault_revision_get",
      "knowledge_revisions_list",
      "stand_operation_get",
      "stand_operation_logs",
      "stand_operation_observe",
      "stand_operation_dispatch",
      "stand_operation_verify",
      "stand_operation_create",
      "task_create",
      "task_creation_preview",
      "task_statement_accept",
      "task_send_to_triage",
      "task_publish_excerpt",
      "clarification_request",
      "clarification_cancel",
      "clarification_answer",
      "clarification_list",
      "project_members_list",
      "task_list",
      "task_find_by_source",
      "task_source_bind",
      "task_get",
      "task_target_list",
      "flow_list",
      "runner_list",
      "evaluation_context_get",
      "evaluation_evidence_list",
      "evaluation_evidence_read",
      "evaluation_objective_results",
      "evaluation_result_submit",
      "memory_recall",
      "memory_clusters",
      "memory_propose",
      "memory_retain",
      "memory",
      "memory_search",
      "memory_backlinks",
      "memory_tags",
      "memory_promote",
      "agent_memory_write",
      "task_update",
      "task_complete",
      "run_launch",
      "run_get",
      "activity_pulse",
      "run_diff",
      "run_changes",
      "run_changed_file",
      "run_artifacts",
      "run_artifact_text",
      "run_media_list",
      "run_media_get",
      "hitl_media_upload_reserve",
      "hitl_media_upload_cancel",
      "hitl_media_upload_status",
      "run_activity",
      "run_delegate",
      "run_plan",
      "product_artifact_publish",
      "run_attachment_publish",
      "run_attachment_sources",
      "run_attachment_status",
      "run_collect",
      "run_cancel",
      "run_stop",
      "run_operator_message",
      "librarian_memory_remember",
      "librarian_history_search",
      "librarian_card_propose",
      "run_message",
      "run_promote",
      "run_rework",
      "specialist_assignment_work_decide",
      "run_sync",
      "run_reopen",
      "run_recover",
      "run_discard",
      "readiness_get",
      "gate_report",
      "hitl_list",
      "hitl_lookup_options",
      "hitl_inbox",
      "hitl_review_preview",
      "hitl_delivery_retry",
      "hitl_answer_get",
      "hitl_respond",
      "ask_human",
      "comment_list",
      "comment_create",
      "triage_set",
      "relation_list",
      "relation_add",
      "relation_remove",
      "project_list",
      "project_get",
      "task_search",
      "work_list",
      "decisions_list",
      "activity_feed",
    ];

    expect(Object.keys(TOOL_SPECS)).toEqual(publishedNames);
    for (const profile of [
      "project-run",
      "personal-assistant",
      "librarian",
    ] as const) {
      const visible = new Set<string>(TOOLSETS[profile]);

      expect(toolNamesForToolset(profile)).toEqual(
        publishedNames.filter((name) => visible.has(name)),
      );
    }
  });

  it("public task creation and preview require a prompt and leave routing optional", () => {
    for (const name of ["task_create", "task_creation_preview"])
      expect(TOOL_SPECS[name].inputSchema.required).toEqual(["slug", "title", "prompt"]);
  });

  it("documents that hitl_respond can answer human gates only with exact personal-token scope", () => {
    expect(TOOL_SPECS.hitl_respond.description).toContain("hitl:respond:human");
    expect(TOOL_SPECS.hitl_respond.description).toContain(
      "global personal token",
    );
  });

  it("mirrors the Brain kind enum for decision/direction retain and recall", () => {
    const recallKinds = (
      TOOL_SPECS.memory_recall.inputSchema.properties as Record<
        string,
        { items?: { enum?: string[] } }
      >
    ).kinds.items?.enum;
    const retainKind = (
      TOOL_SPECS.memory_retain.inputSchema.properties as Record<
        string,
        { enum?: string[] }
      >
    ).kind.enum;

    expect(recallKinds).toEqual([
      "lesson",
      "observation",
      "state_fact",
      "decision",
      "direction",
    ]);
    expect(retainKind).toEqual([
      "lesson",
      "observation",
      "state_fact",
      "decision",
      "direction",
    ]);
  });
});

describe("dispatchTool — per-tool outbound request mapping", () => {
  it("CT-EXSG-05 forwards the authorized task snapshot and bounded feed resume separately",async()=>{
    const call=(name:string,args:Record<string,unknown>)=>dispatchTool({name,args,toolset:"personal-assistant",ctx:httpCtx,baseUrl:BASE_URL});
    mockOnce({tasks:[]},200);
    await call("task_list",{slug:"demo",pagination:"snapshot",limit:2,cursor:"signed.page",status:"Backlog"});
    expect(lastRequest().url).toContain("/tasks?pagination=snapshot&cursor=signed.page&limit=2&status=Backlog");
    fetchSpy.mockClear();
    mockOnce({code:"CONFLICT",message:"Refresh",details:{reason:"external_resync_required",pageExpired:true}},409);
    expect(await call("activity_feed",{pagination:"snapshot",resumeCursor:"signed.live",waitMs:100})).toMatchObject({
      status:409,publicBody:{details:{reason:"external_resync_required",pageExpired:true}},
    });
    expect(lastRequest().url).toContain("/activity/feed?pagination=snapshot&resumeCursor=signed.live&waitMs=100");
  });

  it("CT-EXPW-04 reserves and checks Scratch file inputs and forwards sealed inputIds without raw bytes in MCP",async()=>{
    const call=(name:string,args:Record<string,unknown>)=>dispatchTool({name,args,toolset:"personal-assistant",ctx:httpCtx,baseUrl:BASE_URL});
    const digest="a".repeat(64);
    const reserveKey="reserve-001";
    const draft={uploadId:"u-1",status:"reserved",putPath:"/api/v1/ext/projects/p/scratch-runs/inputs/u-1/content",expiresAt:new Date().toISOString()};
    mockOnce(draft,200);
    expect(await call("scratch_input_reserve",{slug:"p",name:"spec.txt",size:42,sha256:digest,mediaType:"text/plain",runId:"r",operationKey:reserveKey})).toEqual(draft);
    expect(lastRequest().url).toBe(`${BASE_URL}/api/v1/ext/projects/p/scratch-runs/inputs`);
    expect(parsedBody(lastRequest().init)).toEqual({name:"spec.txt",size:42,sha256:digest,mediaType:"text/plain",runId:"r"});
    expect(new Headers(lastRequest().init.headers).get("Idempotency-Key")).toBe(reserveKey);
    fetchSpy.mockClear();
    const sealed={uploadId:"u-1",status:"sealed",inputId:"in-1",expiresAt:draft.expiresAt};
    mockOnce(sealed,200);
    expect(await call("scratch_input_status",{slug:"p",uploadId:"u-1"})).toEqual(sealed);
    expect(lastRequest().url).toBe(`${BASE_URL}/api/v1/ext/projects/p/scratch-runs/inputs/u-1`);
    fetchSpy.mockClear();
    const startReceipt={operationId:"op-1",nativeKind:"scratch_run",nativeId:"r-1",status:"accepted"};
    mockOnce(startReceipt,202);
    expect(await call("scratch_start",{slug:"p",runnerId:"runner-1",message:"Inspect",inputIds:["in-1"],operationKey:"start-001"})).toEqual(startReceipt);
    expect(parsedBody(lastRequest().init)).toEqual({runnerId:"runner-1",message:"Inspect",inputIds:["in-1"]});
    fetchSpy.mockClear();
    const sendReceipt={operationId:"op-2",nativeKind:"scratch_message",nativeId:"m-1",status:"queued"};
    mockOnce(sendReceipt,202);
    expect(await call("scratch_send",{slug:"p",runId:"r-1",turnId:"t-1",clientMessageId:"send-0001",message:"Follow up",inputIds:["in-1"],operationKey:"send-0001"})).toEqual(sendReceipt);
    expect(parsedBody(lastRequest().init)).toEqual({turnId:"t-1",clientMessageId:"send-0001",message:"Follow up",inputIds:["in-1"]});
  });

  it("CT-EXPW-03 keeps destructive and sharing consent separate",async()=>{
    const call=(name:string,args:Record<string,unknown>)=>dispatchTool({name,args,toolset:"personal-assistant",ctx:httpCtx,baseUrl:BASE_URL});
    const address={slug:"p",runId:"r",expectedRevision:23};
    const link={...address,taskId:"t",mode:"link",selectionIds:[]};
    const proof={previewDigest:"a".repeat(64),expiresAt:new Date().toISOString()};
    const operationKey="scratch-command";
    expect(await call("scratch_stop",{...address,operationKey,attemptId:"a"})).toMatchObject({isError:true});
    expect(await call("scratch_handoff",{...link,...proof,operationKey})).toMatchObject({isError:true});
    expect(fetchSpy).not.toHaveBeenCalled();
    mockOnce({...proof,output:[],blockers:[],audience:["project"],selectionIds:[]},200);
    await call("scratch_handoff_preview",link);
    expect(lastRequest().url).toContain("/scratch-runs/r/handoff/preview");
    fetchSpy.mockClear();
    const receipt={operationId:"op",nativeKind:"scratch_run",nativeId:"r",status:"stored"};
    mockOnce(receipt,200);
    expect(await call("scratch_handoff",{...link,...proof,operationKey,confirmShare:true})).toEqual(receipt);
    expect(parsedBody(lastRequest().init)).toEqual({expectedRevision:23,mode:"link",taskId:"t",selectionIds:[],...proof,confirmShare:true});
  });

  it("CT-EXPW-02 preserves one client message key and routes a bounded Scratch wait",async()=>{
    const call=(name:string,args:Record<string,unknown>)=>dispatchTool({name,args,toolset:"personal-assistant",ctx:httpCtx,baseUrl:BASE_URL});
    const address={slug:"p",runId:"r"};
    const body={turnId:"turn",message:"change",clientMessageId:"message-001"};
    expect(await call("scratch_send",{...address,...body,operationKey:"another-key"})).toMatchObject({isError:true});
    expect(fetchSpy).not.toHaveBeenCalled();
    const receipt={operationId:"op",nativeKind:"scratch_message",nativeId:"m",status:"queued"};
    mockOnce(receipt,202);
    expect(await call("scratch_send",{...address,...body,operationKey:body.clientMessageId})).toEqual(receipt);
    expect(parsedBody(lastRequest().init)).toEqual(body);
    expect(new Headers(lastRequest().init.headers).get("Idempotency-Key")).toBe(body.clientMessageId);
    fetchSpy.mockClear();
    mockOnce({runId:"r"},200);
    await call("scratch_wait",{...address,cursor:"sig",timeoutSeconds:5});
    expect(lastRequest().url).toContain("/scratch-runs/r/wait?cursor=sig&timeoutSeconds=5");
  });

  it("CT-EXPW-01 binds the key to a private Scratch start and rejects publication inputs",async()=>{
    const call=(args:Record<string,unknown>)=>dispatchTool({name:"scratch_start",args,toolset:"personal-assistant",ctx:httpCtx,baseUrl:BASE_URL});
    const body={runnerId:"runner",message:"Draft a change"};
    const args={...body,slug:"product",operationKey:"start-key"};
    expect(await call({...args,launchKey:"admin"})).toMatchObject({isError:true});
    expect(fetchSpy).not.toHaveBeenCalled();
    const receipt={operationId:"op",nativeKind:"scratch_run",nativeId:"run",status:"accepted"};
    mockOnce(receipt,202);
    expect(await call(args)).toEqual(receipt);
    expect(lastRequest().url).toContain("/projects/product/scratch-runs");
    expect(parsedBody(lastRequest().init)).toEqual(body);
    expect(new Headers(lastRequest().init.headers).get("Idempotency-Key")).toBe("start-key");
  });

  it("CT-EXSG-04 routes recovery to the reviewed connection and preserves the prior receipt",async()=>{
    const call=(name:string,args:Record<string,unknown>)=>dispatchTool({name,args,toolset:"personal-assistant",ctx:httpCtx,baseUrl:BASE_URL});
    const location={subscriptionId:"sub",deliveryId:"failed"};
    const body={connectionId:"conn",intentRevision:2,destinationRevision:3};
    const receipt={...body,eventId:"event",deliveryId:"retry",state:"queued",replayOf:"failed"};

    mockOnce(receipt,200);
    expect(await call("notification_delivery_replay",{...body,...location,operationKey:"retry-key"})).toEqual(receipt);
    expect(lastRequest().url).toContain("/notification-subscriptions/sub/deliveries/failed/replay");
    expect(parsedBody(lastRequest().init)).toEqual(body);
    expect(new Headers(lastRequest().init.headers).get("Idempotency-Key")).toBe("retry-key");
    fetchSpy.mockClear();
    const resolved={kind:"task.changed",resourceId:"task"};
    mockOnce(resolved,200);
    expect(await call("event_reference_resolve",{reference:"ptr"})).toEqual(resolved);
    expect(lastRequest().url).toContain("/event-references/resolve");
  });
  it("CT-EXSG-03 sends the reviewed target and both delete revisions",async()=>{
    const call=(name:string,args:Record<string,unknown>)=>dispatchTool({name,args,toolset:"personal-assistant",ctx:httpCtx,baseUrl:BASE_URL});
    const id="f547a810-5927-4281-a5ea-2fb175083ff7";
    const previous={subscriptionId:id,connectionId:id,intentRevision:3,destinationRevision:2,maskedDestination:"example.org",purpose:"attention",enabled:true};
    const consentDigest="b".repeat(64);
    const input={action:"create",purpose:"attention",webhook:{url:"https://example.org/hook",signingSecretRef:"env:WEBHOOK"},eventTypes:["attention.digest"]};
    mockOnce(previous,201);
    expect(await call("notification_subscription_create",{...input,consentDigest})).toEqual(previous);
    expect(parsedBody(lastRequest().init)).toEqual({...input,consentDigest});
    fetchSpy.mockClear();
    fetchSpy.mockResolvedValueOnce(new Response(null,{status:204}));
    expect(await call("notification_subscription_delete",{previous,consentDigest})).toEqual({status:204});
    const headers=new Headers(lastRequest().init.headers);
    expect(headers.get("If-Match")).toBe('"3"');
    expect(headers.get("X-Maister-Destination-Revision")).toBe("2");
    expect(headers.get("X-Maister-Consent-Digest")).toBe(consentDigest);
    expect(lastRequest().url).toContain("/notification-subscriptions/"+id);
  });

  it("CT-EXSG-02 binds a CI signal, reads its receipt, and preserves a failed observation on 201",async()=>{
    const call=(name:string,args:Record<string,unknown>,toolset="project-integration")=>dispatchTool({name,args,toolset,ctx:httpCtx,baseUrl:BASE_URL});
    const address={runId:"run",waitId:"wait"};
    const receipt={receiptId:"signal-id",waitId:"wait",disposition:"accepted",application:"pending"};

    mockOnce(address,200);
    expect(await call("wait_callback_get",{slug:"p",signal:"build",ref:"refs/heads/release",headSha:"a".repeat(40)})).toEqual(address);
    expect(lastRequest().url).toContain("/projects/p/waits/callback?signal=build&ref=refs%2Fheads%2Frelease");
    fetchSpy.mockClear();
    mockOnce(receipt,202);
    expect(await call("wait_signal",{...address,name:"build",outcome:"success",operationKey:"sig-1"})).toEqual(receipt);
    expect(new Headers(lastRequest().init.headers).get("Idempotency-Key")).toBe("sig-1");
    expect(parsedBody(lastRequest().init)).toEqual({name:"build",outcome:"success"});
    fetchSpy.mockClear();
    mockOnce({application:"applied"},200);
    expect(await call("wait_status_get",{...address,receiptId:receipt.receiptId})).toEqual({application:"applied"});
    expect(lastRequest().url).toContain("/runs/run/waits/wait/status?receiptId=signal-id");
    fetchSpy.mockClear();
    const id="f547a810-5927-4281-a5ea-2fb175083ff7";
    const observed={observationId:id,stepId:id,stepStatus:"unknown",verdict:"failed",observedRef:"v1",recordedAt:"2026-12-01T00:00:00Z",replayed:false};

    mockOnce(observed,201);
    expect(await call("space_release_observe",{spaceId:id,stepId:id,leaseEpoch:1,sourceKind:"external_observer",observedRef:"v1",verdict:"failed",summary:"check failed",operationKey:"observer-key"},"personal-assistant")).toEqual(observed);
    expect(lastRequest().url).toContain("/spaces/"+id+"/release-steps/"+id+"/observations");
    expect(parsedBody(lastRequest().init)).not.toHaveProperty("operationKey");
  });

  it("CT-EDGE-EXSG-01 keeps absolute project webhooks and native assignment keys separate",async()=>{
    const call=(args:Record<string,unknown>,toolset="project-integration")=>dispatchTool({
      name:"agent_event_submit",toolset,ctx:httpCtx,baseUrl:BASE_URL,args,
    });
    const legacy={agentId:"rah:webhook-observer",variant:"legacy_project_webhook",eventId:17,payload:{build:2}};
    const company={agentId:legacy.agentId,variant:"company_assignment",operationKey:"webhook:17",payload:{
      schemaVersion:1,assignment:{owner:{kind:"company",companyId:"c"},specialistBindingId:"binding",
        objective:"review",expectedOutcome:"report",input:"",targetIds:[],inputRefs:[],constraints:[],verification:[]}}};

    for(const invalid of [{...company,variant:"project_assignment"},{...company,eventId:17},{...company,variant:"other"},legacy])
      expect(await call(invalid,"personal-assistant")).toMatchObject({isError:true});
    expect(await call({...legacy,operationKey:"webhook:17"})).toMatchObject({isError:true});
    expect(await call(company)).toMatchObject({isError:true});
    expect(fetchSpy).not.toHaveBeenCalled();
    mockOnce({code:"CONFLICT",outcome:"duplicate",runId:"run-1",payload:"secret"},409);
    expect(await call(legacy)).toMatchObject({isError:true,status:409,publicBody:{outcome:"duplicate",runId:"run-1"}});
    const {url,init}=lastRequest();
    expect(url).toBe(BASE_URL+"/api/agents/rah%3Awebhook-observer/event");
    expect(parsedBody(init)).toEqual(legacy.payload);
    expect(new Headers(init.headers).get("X-Maister-Trigger-Event-Id")).toBe("17");
    expect(new Headers(init.headers).has("Idempotency-Key")).toBe(false);
    fetchSpy.mockClear();
    mockOnce({id:"a",status:"active",runIds:["r"],objective:"secret"},200);
    expect(await call(company,"personal-assistant")).toEqual({id:"a",status:"active",runIds:["r"],duplicate:true});
    const request=lastRequest().init;
    expect(parsedBody(request)).toEqual(company.payload);
    expect(new Headers(request.headers).get("Idempotency-Key")).toBe("webhook:17");
    expect(new Headers(request.headers).get("X-Maister-Owner-Kind")).toBe("company");
    expect(new Headers(request.headers).has("X-Maister-Trigger-Event-Id")).toBe(false);
    fetchSpy.mockClear();
    const project={...company,variant:"project_assignment",payload:{...company.payload,
      assignment:{...company.payload.assignment,owner:{kind:"project",projectId:"p"}}}};
    const admission={kind:"qualification_wait",taskId:"task",reason:"qualification_required"};

    mockOnce({id:"b",status:"queued",runIds:[],admission},201);
    expect(await call(project,"personal-assistant")).toEqual({id:"b",status:"queued",runIds:[],admission,duplicate:false});
    expect(new Headers(lastRequest().init.headers).get("X-Maister-Owner-Kind")).toBe("project");
    expect(parsedBody(lastRequest().init)).toEqual(project.payload);
    mockOnce({},201);
    expect(await call(project,"personal-assistant")).toMatchObject({isError:true,publicBody:{details:{outcome:"unknown"}}});
  });

  it("IT-EXAS-07 measures scheduled request limits after normalization in Unicode code points",async()=>{
    const preview=(requestAtLaunch:string)=>dispatchTool({name:"agent_schedule_preview",toolset:"personal-assistant",ctx:httpCtx,baseUrl:BASE_URL,
      args:{slug:"p",agentId:"x:a",linkId:"link",linkRevision:1,expectedSchedulesRevision:1,installRevision:"pin",rules:[{
        kind:"cron",enabled:true,cron:"0 7 * * *",timezone:"UTC",requestAtLaunch}]}});
    mockOnce({digest:"checked"},200);
    const boundary="😀".repeat(8000);
    expect(await preview(boundary)).toEqual({digest:"checked"});
    expect(await preview(boundary+"a")).toMatchObject({isError:true});
  });

  it("IT-EXAS-05 forwards the quoted schedule guard only in If-Match", async () => {
    const schedule = {taskId:"task",at:"2090-01-01T02:00:00Z",timezone:"UTC",targetRevision:"2"};
    const receipt = {operationId:"op",nativeId:"s1",nativeKind:"scheduled_launch",revision:8,status:"stored"};

    mockOnce(receipt,200);
    const result = await dispatchTool({
      name:"scheduled_launch_reschedule",
      toolset:"personal-assistant",
      args:{slug:"p",scheduleId:"s1",ifMatch:'"7"',schedule,operationKey:"reschedule:7"},
      ctx:httpCtx,
      baseUrl:BASE_URL,
    });

    expect(result).toMatchObject(receipt);
    const {url,init}=lastRequest();

    expect(url).toBe(BASE_URL+"/api/v1/ext/projects/p/scheduled-launches/s1");
    expect(init.method).toBe("PATCH");
    expect(new Headers(init.headers).get("If-Match")).toBe('"7"');
    expect(new Headers(init.headers).get("Idempotency-Key")).toBe("reschedule:7");
    expect(parsedBody(init)).toEqual({schedule});
  });

  it("librarian_card_propose routes a human confirmation without performing it", async () => {
    mockOnce({ cardId: "c1", status: "pending" }, 201);

    await dispatchTool({
      name: "librarian_card_propose",
      args: { action: "run_discard", runId: "r1", operationKey: "card-1" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(url).toBe(`${BASE_URL}/api/v1/ext/librarian/cards`);
    expect(parsedBody(init)).toEqual({ action: "run_discard", runId: "r1" });
    expect(new Headers(init.headers).get("Idempotency-Key")).toBe("card-1");
  });

  it("run_operator_message passes the owner message and operation key", async () => {
    mockOnce({ runId: "r1", outcome: "queued" }, 202);

    await dispatchTool({
      name: "run_operator_message",
      args: {
        runId: "r1",
        message: "Continue with this detail",
        operationKey: "message-1",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/r1/operator-message`);
    expect(parsedBody(init)).toEqual({ message: "Continue with this detail" });
    expect(new Headers(init.headers).get("Idempotency-Key")).toBe("message-1");
  });

  it("run_stop calls the operator stop path with an operation key", async () => {
    mockOnce({ runId: "r1", status: "Review" }, 200);

    await dispatchTool({
      name: "run_stop",
      args: { runId: "r1", operationKey: "stop-1" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/r1/stop`);
    expect(parsedBody(init)).toEqual({});
    expect(new Headers(init.headers).get("Idempotency-Key")).toBe("stop-1");
  });

  it("task_publish_excerpt sends an explicit excerpt with its operation key", async () => {
    mockOnce({ comment: { id: "c1" } }, 201);

    await dispatchTool({
      name: "task_publish_excerpt",
      args: {
        slug: "demo",
        taskId: "t1",
        excerpt: "Decision text",
        operationKey: "excerpt-1",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/tasks/t1/publish-excerpt`,
    );
    expect(parsedBody(init)).toEqual({ excerpt: "Decision text" });
    expect(new Headers(init.headers).get("Idempotency-Key")).toBe("excerpt-1");
  });

  it("task_send_to_triage carries launch intent and idempotency key", async () => {
    mockOnce({ ok: true }, 200);

    await dispatchTool({
      name: "task_send_to_triage",
      args: {
        slug: "demo",
        taskId: "t1",
        launchIntent: "triage_only",
        operationKey: "triage-1",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/tasks/t1/send-to-triage`,
    );
    expect(parsedBody(init)).toEqual({ launchIntent: "triage_only" });
    expect(new Headers(init.headers).get("Idempotency-Key")).toBe("triage-1");
  });

  it("task_statement_accept sends the typed statement and operation key to the task route", async () => {
    mockOnce({ taskId: "t1", revision: 2 }, 200);
    const statement = {
      context: "Project",
      goal: "Ship",
      acceptance: ["Tests pass"],
      constraints: [],
      outOfScope: [],
      links: [],
      openQuestions: [],
    };

    await dispatchTool({
      name: "task_statement_accept",
      args: {
        slug: "demo",
        taskId: "t1",
        statement,
        expectedRevision: 1,
        operationKey: "accept-1",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/projects/demo/tasks/t1/statement`);
    expect(parsedBody(init)).toEqual({ statement, expectedRevision: 1 });
    expect(new Headers(init.headers).get("Idempotency-Key")).toBe("accept-1");
  });

  it("task_create refuses executorOverrideId before POST and forwards an explicit Flow", async () => {
    const args = { slug: "demo", title: "Fix bug", prompt: "Do the thing", flowId: "bugfix" };
    const request = { name: "task_create", ctx: httpCtx, baseUrl: BASE_URL };

    expect(await dispatchTool({
      ...request,
      args: { ...args, executorOverrideId: "exec-1" },
    })).toMatchObject({ isError: true, status: 422 });
    expect(fetchSpy).not.toHaveBeenCalled();
    mockOnce({ taskId: "t1" }, 201);
    await dispatchTool({ ...request, args });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/projects/demo/tasks`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toEqual({
      title: "Fix bug",
      prompt: "Do the thing",
      flowId: "bugfix",
    });
  });

  it("task_create forwards the structured source to the strict route (ADR-206)", async () => {
    const source = {
      kind: "github",
      instance: "github.com",
      scope: "acme/widgets",
      externalId: "I_1",
      externalKey: "#7",
      url: "https://github.com/acme/widgets/issues/7",
    };

    mockOnce({ taskId: "t1", source }, 201);
    await dispatchTool({
      name: "task_create",
      args: { slug: "demo", title: "Fix", prompt: "p", source },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    expect(parsedBody(lastRequest().init)).toEqual({
      title: "Fix",
      prompt: "p",
      source,
    });
  });

  it("task_find_by_source → GET …/tasks/by-source with only the identity triple", async () => {
    mockOnce({ task: null }, 200);
    await dispatchTool({
      name: "task_find_by_source",
      args: {
        slug: "demo",
        kind: "github",
        instance: "github.com",
        externalId: "I_1",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/tasks/by-source?kind=github&instance=github.com&externalId=I_1`,
    );
    expect(parsedBody(init)).toBeUndefined();
  });

  it("task_source_bind → PUT …/tasks/{taskId}/source with the source and expectedRevision", async () => {
    mockOnce({ task: { id: "t1" } }, 200);
    await dispatchTool({
      name: "task_source_bind",
      args: {
        slug: "demo",
        taskId: "t1",
        kind: "github",
        instance: "github.com",
        scope: "acme/widgets",
        externalId: "I_1",
        expectedRevision: 3,
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("PUT");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/projects/demo/tasks/t1/source`);
    expect(parsedBody(init)).toEqual({
      kind: "github",
      instance: "github.com",
      scope: "acme/widgets",
      externalId: "I_1",
      expectedRevision: 3,
    });
  });

  it("task_list → GET /api/v1/ext/projects/{slug}/tasks (no body)", async () => {
    mockOnce({ tasks: [] }, 200);

    await dispatchTool({
      name: "task_list",
      args: { slug: "demo" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/projects/demo/tasks`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toBeUndefined();
  });

  it("memory_recall → GET /api/v1/ext/projects/{slug}/memory with repeated kinds + conditional params", async () => {
    mockOnce({ items: [] }, 200);

    await dispatchTool({
      name: "memory_recall",
      args: {
        slug: "demo",
        q: "auth lessons",
        limit: 7,
        kinds: ["lesson", "state_fact"],
        minConfidence: 0.5,
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    // kinds repeat; limit/minConfidence appear only when set.
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/memory?q=auth+lessons&limit=7&minConfidence=0.5&kinds=lesson&kinds=state_fact`,
    );
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toBeUndefined();
  });

  it("memory_recall omits limit/minConfidence/kinds when not provided", async () => {
    mockOnce({ items: [] }, 200);

    await dispatchTool({
      name: "memory_recall",
      args: { slug: "demo", q: "x" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url } = lastRequest();

    expect(url).toBe(`${BASE_URL}/api/v1/ext/projects/demo/memory?q=x`);
  });

  it("memory_recall preserves indexed-hit pointer fields from the REST response", async () => {
    const payload = {
      items: [
        {
          tier: "indexed",
          chunkId: "chunk-1",
          preview: "indexed preview",
          confidence: 1,
          score: 0.91,
          pointer: {
            sourcePath: "docs/brain.md",
            stableId: "docs/brain.md#section:test",
            sourceRange: { startLine: 1, endLine: 4 },
          },
        },
      ],
    };

    mockOnce(payload, 200);

    const result = await dispatchTool({
      name: "memory_recall",
      args: { slug: "demo", q: "indexed" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    expect(result).toEqual(payload);
  });

  it("memory_retain → POST /api/v1/ext/projects/{slug}/memory with only-defined body keys", async () => {
    mockOnce({ reinforced: false, item: { id: "i1" } }, 200);

    await dispatchTool({
      name: "memory_retain",
      args: {
        slug: "demo",
        content: "use pnpm, never npm",
        kind: "state_fact",
        tags: ["tooling"],
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/projects/demo/memory`);
    expect(headerAuth(init)).toBe(AUTH);
    // `title` absent → key absent (not null); slug rides the path, never the body.
    expect(parsedBody(init)).toEqual({
      content: "use pnpm, never npm",
      kind: "state_fact",
      tags: ["tooling"],
    });
  });

  it("memory_clusters → GET /api/v1/ext/projects/{slug}/memory/clusters with filters", async () => {
    mockOnce({ clusters: [] }, 200);

    await dispatchTool({
      name: "memory_clusters",
      args: {
        slug: "demo",
        kinds: ["lesson"],
        minRecurrence: 3,
        limit: 5,
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/memory/clusters?kinds=lesson&minRecurrence=3&limit=5`,
    );
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toBeUndefined();
  });

  it("memory_propose → POST /api/v1/ext/projects/{slug}/memory/proposals", async () => {
    mockOnce({ proposalId: "p1", status: "pending", idempotent: false }, 201);

    await dispatchTool({
      name: "memory_propose",
      args: {
        slug: "demo",
        kind: "rule",
        evidenceItemIds: ["e1"],
        draft: { title: "Rule draft" },
        blastRadius: "low",
        clusterHash: "cluster-1",
        rationale: "recurs",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/projects/demo/memory/proposals`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toEqual({
      kind: "rule",
      evidenceItemIds: ["e1"],
      draft: { title: "Rule draft" },
      blastRadius: "low",
      clusterHash: "cluster-1",
      rationale: "recurs",
    });
  });

  it("task_get → GET /api/v1/ext/projects/{slug}/tasks/{taskId}", async () => {
    mockOnce({ id: "task-1" }, 200);

    await dispatchTool({
      name: "task_get",
      args: { slug: "demo", taskId: "task-1" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/projects/demo/tasks/task-1`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toBeUndefined();
  });

  it("task_target_list → GET /api/v1/ext/projects/{slug}/task-targets (no body)", async () => {
    mockOnce({ flows: [], agents: [] }, 200);

    await dispatchTool({
      name: "task_target_list",
      args: { slug: "demo" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/projects/demo/task-targets`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toBeUndefined();
  });

  it("flow_list → GET /api/v1/ext/projects/{slug}/flows (no body)", async () => {
    mockOnce({ flows: [] }, 200);

    await dispatchTool({
      name: "flow_list",
      args: { slug: "demo" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/projects/demo/flows`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toBeUndefined();
  });

  it("runner_list → GET /api/v1/ext/projects/{slug}/runners (no body)", async () => {
    mockOnce({ runners: [] }, 200);

    await dispatchTool({
      name: "runner_list",
      args: { slug: "demo" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/projects/demo/runners`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toBeUndefined();
  });

  it("task_update refuses executorOverrideId before PATCH and forwards the revision guard", async () => {
    const args = {
      slug: "demo", taskId: "task-1", title: "New title", prompt: "New prompt", expectedRevision: 0,
    };
    const request = { name: "task_update", ctx: httpCtx, baseUrl: BASE_URL };

    expect(await dispatchTool({
      ...request,
      args: { ...args, executorOverrideId: null },
    })).toMatchObject({ isError: true, status: 422 });
    expect(fetchSpy).not.toHaveBeenCalled();
    mockOnce({ id: "task-1" }, 200);
    await dispatchTool({ ...request, args });

    const { url, init } = lastRequest();

    expect(init.method).toBe("PATCH");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/projects/demo/tasks/task-1`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toEqual({
      title: "New title",
      prompt: "New prompt",
      expectedRevision: 0,
    });
  });

  it("task_complete → POST /api/v1/ext/projects/{slug}/tasks/{taskId}/complete", async () => {
    mockOnce({ taskId: "task-1", status: "Done", revision: 3 }, 200);

    await dispatchTool({
      name: "task_complete",
      args: { slug: "demo", taskId: "task-1", expectedRevision: "2" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/tasks/task-1/complete`,
    );
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toEqual({ expectedRevision: 2 });
  });

  it("ask_human → POST task-bound endpoint and omits an unspecified re-trigger mode", async () => {
    mockOnce({ hitlRequestId: "h1", activationState: "active" }, 201);
    const schema = {
      schemaVersion: 1,
      fields: [
        {
          name: "target",
          type: "enum",
          required: true,
          options: ["staging", "production"],
        },
      ],
    };

    await dispatchTool({
      name: "ask_human",
      args: {
        slug: "demo",
        taskId: "task-1",
        question: "Which deployment target should be used?",
        schema,
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/tasks/task-1/human-asks`,
    );
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toEqual({
      question: "Which deployment target should be used?",
      schema,
    });
  });

  it("run_launch forwards versioned intent fields and the compatibility runner/branch surface", async () => {
    mockOnce({ runId: "run-1", status: "Running" }, 202);

    await dispatchTool({
      name: "run_launch",
      args: {
        taskId: "task-1",
        expectedTaskRevision: 3,
        expectedSettingsToken: "settings-3",
        operationKey: "legacy-launch-3",
        runnerId: "claude-code",
        baseBranch: "main",
        targetBranch: "develop",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs`);
    expect(headerAuth(init)).toBe(AUTH);
    expect((init.headers as Record<string, string>)["Idempotency-Key"]).toBe(
      "legacy-launch-3",
    );
    expect(parsedBody(init)).toEqual({
      taskId: "task-1",
      expectedTaskRevision: 3,
      expectedSettingsToken: "settings-3",
      runnerId: "claude-code",
      baseBranch: "main",
      targetBranch: "develop",
    });
  });

  it("run_launch still forwards the deprecated executorOverrideId alias (back-compat)", async () => {
    mockOnce({ runId: "run-1", status: "Running" }, 202);

    await dispatchTool({
      name: "run_launch",
      args: { taskId: "task-1", executorOverrideId: "exec-2" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    // Only defined keys ride — runnerId/baseBranch/targetBranch omitted.
    expect(parsedBody(lastRequest().init)).toEqual({
      taskId: "task-1",
      executorOverrideId: "exec-2",
    });
  });

  it("run_get → GET /api/v1/ext/runs/{runId}, the terminal cause passed through", async () => {
    const payload = {
      id: "run-1",
      status: "Failed",
      terminalCause: {
        code: "BUDGET_EXCEEDED",
        reason: "budget_breach",
        source: "sweeper",
      },
    };

    mockOnce(payload, 200);

    const result = await dispatchTool({
      name: "run_get",
      args: { runId: "run-1" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/run-1`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toBeUndefined();
    expect(result).toEqual(payload);
  });

  it("activity_pulse → GET /api/v1/ext/activity with query args only", async () => {
    mockOnce(
      { happened: { items: [] }, now: { runs: [] }, needsYou: { items: [] } },
      200,
    );

    await dispatchTool({
      name: "activity_pulse",
      args: { since: "12", salience: "normal" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/activity?since=12&salience=normal`,
    );
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toBeUndefined();
  });

  it("run_activity → GET /api/v1/ext/runs/{runId}/activity with cursor, limit, and salience", async () => {
    mockOnce({ items: [], nextSinceId: "0", hasMore: false, now: null }, 200);

    await dispatchTool({
      name: "run_activity",
      args: {
        runId: "run-1",
        sinceId: "4",
        limit: 25,
        salience: "high",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/runs/run-1/activity?sinceId=4&limit=25&salience=high`,
    );
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toBeUndefined();
  });

  it("run_delegate → POST /api/v1/ext/runs/delegate with only defined keys", async () => {
    mockOnce({ childRunId: "child-1", childTaskId: "task-9" }, 202);

    await dispatchTool({
      name: "run_delegate",
      args: {
        target: { agentId: "pkg:worker" },
        mode: "task",
        operationKey: "delegate-operation",
        prompt: "Do the subtask",
        title: "Subtask",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/delegate`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(new Headers(init.headers).get("Idempotency-Key")).toBe(
      "delegate-operation",
    );
    // workspace + runnerOverride omitted (undefined) — only defined keys ride.
    expect(parsedBody(init)).toEqual({
      target: { agentId: "pkg:worker" },
      mode: "task",
      prompt: "Do the subtask",
      title: "Subtask",
    });
  });

  it("forwards exact native assignment work through run_delegate", async () => {
    mockOnce({ childRunId: "child-1", status: "Pending" }, 202);
    const assignmentWork = {
      selector: {
        schemaVersion: 1,
        assignmentId: "assignment-1",
        expectedRevision: 3,
        inputRevision: 1,
        contextRevision: 0,
        logicalWorkId: "diagnose",
        workRevision: 1,
      },
      expectedOutcome: "A typed health observation",
    };

    await dispatchTool({
      name: "run_delegate",
      args: {
        operationKey: "delegate-assignment",
        target: { agentId: "pkg:worker" },
        mode: "run",
        prompt: "Read the health witness",
        assignmentWork,
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    expect(parsedBody(lastRequest().init)).toEqual({
      target: { agentId: "pkg:worker" },
      mode: "run",
      prompt: "Read the health witness",
      assignmentWork,
    });
  });

  it("run_plan → POST /api/v1/ext/runs/plan forwarding the task DAG", async () => {
    mockOnce({ tasks: [{ key: "a", taskId: "t1", childRunId: "r1" }] }, 202);

    const planTasks = [
      {
        key: "a",
        target: { agentId: "pkg:worker" },
        prompt: "do a",
        dependsOn: [],
      },
      {
        key: "b",
        target: { agentId: "pkg:worker" },
        prompt: "do b",
        dependsOn: ["a"],
      },
    ];

    await dispatchTool({
      name: "run_plan",
      args: { tasks: planTasks, operationKey: "plan-operation" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/plan`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toEqual({ tasks: planTasks });
  });

  it("run_collect → POST /api/v1/ext/runs/collect with all:true", async () => {
    mockOnce([], 200);

    await dispatchTool({
      name: "run_collect",
      args: { all: true },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/collect`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toEqual({ all: true });
  });

  it("run_cancel → POST /api/v1/ext/runs/cancel", async () => {
    mockOnce({ childRunId: "child-1", status: "Abandoned" }, 200);

    await dispatchTool({
      name: "run_cancel",
      args: { childRunId: "child-1" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/cancel`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toEqual({ childRunId: "child-1" });
  });

  it.each([undefined, "retry-message-1"])(
    "run_message → POST /api/v1/ext/runs/message with request key %s",
    async (requestKey) => {
      mockOnce({ childRunId: "child-1", status: "Running" }, 200);

      await dispatchTool({
        name: "run_message",
        args: {
          addressableKey: "reviewer",
          prompt: "re-review the diff",
          ...(requestKey === undefined ? {} : { requestKey }),
        },
        ctx: httpCtx,
        baseUrl: BASE_URL,
      });

      const { url, init } = lastRequest();

      expect(init.method).toBe("POST");
      expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/message`);
      expect(headerAuth(init)).toBe(AUTH);
      // childRunId omitted (undefined) — only defined keys ride.
      expect(parsedBody(init)).toEqual({
        addressableKey: "reviewer",
        prompt: "re-review the diff",
        ...(requestKey === undefined ? {} : { requestKey }),
      });
    },
  );

  // ADR-182: `mode` rides to the route verbatim; omitted, the route's default
  // (`queue`) applies.
  it("run_message forwards mode steer", async () => {
    mockOnce(
      {
        childRunId: "child-1",
        status: "Running",
        messageId: "m-1",
        messageState: "applied",
        delivery: "steered",
      },
      200,
    );

    await dispatchTool({
      name: "run_message",
      args: { childRunId: "child-1", prompt: "also X", mode: "steer" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    expect(parsedBody(lastRequest().init)).toEqual({
      childRunId: "child-1",
      prompt: "also X",
      mode: "steer",
    });
  });

  it("run_promote → POST /api/v1/ext/runs/promote", async () => {
    mockOnce({ childRunId: "child-1", status: "Done" }, 200);

    await dispatchTool({
      name: "run_promote",
      args: { childRunId: "child-1" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/promote`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toEqual({ childRunId: "child-1" });
  });

  it("run_rework → POST /api/v1/ext/runs/rework", async () => {
    mockOnce({ childRunId: "child-1", status: "Running" }, 200);

    await dispatchTool({
      name: "run_rework",
      args: { childRunId: "child-1", prompt: "address the review" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/rework`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toEqual({
      childRunId: "child-1",
      prompt: "address the review",
    });
  });

  it("readiness_get → GET /api/v1/ext/runs/{runId}/readiness", async () => {
    mockOnce({ readiness: "ready" }, 200);

    await dispatchTool({
      name: "readiness_get",
      args: { runId: "run-1" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/run-1/readiness`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toBeUndefined();
  });

  it("gate_report → POST /api/v1/ext/runs/{runId}/gates/{gateId}/report", async () => {
    mockOnce({ gateId: "g1", status: "passed", artifactId: "a1" }, 200);

    await dispatchTool({
      name: "gate_report",
      args: {
        runId: "run-1",
        gateId: "g1",
        status: "passed",
        externalRunUrl: "https://ci/run/9",
        commitSha: "abc123",
        summary: "all green",
        payload: { passed: 42 },
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/run-1/gates/g1/report`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toEqual({
      status: "passed",
      externalRunUrl: "https://ci/run/9",
      commitSha: "abc123",
      summary: "all green",
      payload: { passed: 42 },
    });
  });

  it("hitl_list → GET /api/v1/ext/runs/{runId}/hitl (no body)", async () => {
    mockOnce({ hitl: [] }, 200);

    await dispatchTool({
      name: "hitl_list",
      args: { runId: "run-1" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/run-1/hitl`);
    expect(headerAuth(init)).toBe(AUTH);
  });

  it("hitl_inbox → GET /api/v1/ext/hitl (no body)", async () => {
    mockOnce({ hitl: [] }, 200);

    await dispatchTool({
      name: "hitl_inbox",
      args: {},
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/hitl`);
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toBeUndefined();
  });

  it("hitl_respond → POST /api/v1/ext/runs/{runId}/hitl/{hitlRequestId}/respond with only defined keys", async () => {
    mockOnce({ ok: true, runStatus: "NeedsInput" }, 200);

    await dispatchTool({
      name: "hitl_respond",
      args: {
        runId: "run-1",
        hitlRequestId: "hitl-1",
        response: { approved: true },
        confidence: 0.8,
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(`${BASE_URL}/api/v1/ext/runs/run-1/hitl/hitl-1/respond`);
    expect(headerAuth(init)).toBe(AUTH);
    // optionId omitted (undefined) — only defined keys are forwarded.
    expect(parsedBody(init)).toEqual({
      response: { approved: true },
      confidence: 0.8,
    });
  });

  it("IT-RWS-03: hitl_review_preview and hitl_respond forward sessionPolicy and confirmationFingerprint inside response", async () => {
    const fp = "a".repeat(64);
    mockOnce(
      {
        reviewSourceFingerprint: `sha256:${"1".repeat(64)}`,
        reviewFeedbackFingerprint: `sha256:${"2".repeat(64)}`,
        confirmationFingerprint: fp,
        reworkTargets: [],
      },
      200,
    );
    await dispatchTool({
      name: "hitl_review_preview",
      args: {
        runId: "run-1",
        hitlRequestId: "hitl-1",
        response: {
          decision: "rework",
          comments: "Redo",
          workspacePolicy: "rewind-to-node-checkpoint",
          sessionPolicy: "new_session",
        },
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });
    expect(parsedBody(lastRequest().init)).toEqual({
      response: {
        decision: "rework",
        comments: "Redo",
        workspacePolicy: "rewind-to-node-checkpoint",
        sessionPolicy: "new_session",
      },
    });

    fetchSpy.mockClear();
    mockOnce({ ok: true, runStatus: "NeedsInput", sessionPolicy: "new_session" }, 200);
    await dispatchTool({
      name: "hitl_respond",
      args: {
        runId: "run-1",
        hitlRequestId: "hitl-1",
        response: {
          decision: "rework",
          comments: "Redo",
          workspacePolicy: "rewind-to-node-checkpoint",
          sessionPolicy: "new_session",
          confirmationFingerprint: fp,
        },
        reviewSourceFingerprint: `sha256:${"1".repeat(64)}`,
        reviewFeedbackFingerprint: `sha256:${"2".repeat(64)}`,
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });
    expect(parsedBody(lastRequest().init)).toEqual({
      response: {
        decision: "rework",
        comments: "Redo",
        workspacePolicy: "rewind-to-node-checkpoint",
        sessionPolicy: "new_session",
        confirmationFingerprint: fp,
      },
      reviewSourceFingerprint: `sha256:${"1".repeat(64)}`,
      reviewFeedbackFingerprint: `sha256:${"2".repeat(64)}`,
    });
  });

  it("comment_list → GET /api/v1/ext/projects/{slug}/tasks/{taskId}/comments with paging query", async () => {
    mockOnce({ comments: [] }, 200);

    await dispatchTool({
      name: "comment_list",
      args: { slug: "demo", taskId: "task-1", limit: 5, offset: 10 },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/tasks/task-1/comments?limit=5&offset=10`,
    );
    expect(headerAuth(init)).toBe(AUTH);
  });

  it("comment_list omits the query string when no paging args are given", async () => {
    mockOnce({ comments: [] }, 200);

    await dispatchTool({
      name: "comment_list",
      args: { slug: "demo", taskId: "task-1" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url } = lastRequest();

    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/tasks/task-1/comments`,
    );
  });

  it("comment_create → POST /api/v1/ext/projects/{slug}/tasks/{taskId}/comments", async () => {
    mockOnce({ comment: { id: "c1" } }, 201);

    await dispatchTool({
      name: "comment_create",
      args: { slug: "demo", taskId: "task-1", body: "see MAI-7" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/tasks/task-1/comments`,
    );
    expect(headerAuth(init)).toBe(AUTH);
    expect(parsedBody(init)).toEqual({ body: "see MAI-7" });
  });

  it("triage_set, task_create, task_find_by_source, and task_source_bind URL-encode slug and taskId path segments", async () => {
    mockOnce({ ok: true }, 200);
    await dispatchTool({
      name: "triage_set",
      args: { slug: "org demo", taskId: "task 1+2", flag: true },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });
    expect(lastRequest().url).toBe(
      `${BASE_URL}/api/v1/ext/projects/org%20demo/tasks/task%201%2B2/triage`,
    );

    fetchSpy.mockClear();
    mockOnce({ ok: true }, 201);
    await dispatchTool({
      name: "task_create",
      args: { slug: "org demo", title: "Encoded", prompt: "test" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });
    expect(lastRequest().url).toBe(
      `${BASE_URL}/api/v1/ext/projects/org%20demo/tasks`,
    );

    fetchSpy.mockClear();
    mockOnce({ task: null }, 200);
    await dispatchTool({
      name: "task_find_by_source",
      args: {
        slug: "org demo",
        kind: "github_issue",
        instance: "github.com",
        externalId: "42",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });
    expect(lastRequest().url).toContain(
      `${BASE_URL}/api/v1/ext/projects/org%20demo/tasks/by-source?`,
    );

    fetchSpy.mockClear();
    mockOnce({ ok: true }, 200);
    await dispatchTool({
      name: "task_source_bind",
      args: {
        slug: "org demo",
        taskId: "task 1+2",
        kind: "github_issue",
        instance: "github.com",
        externalId: "42",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });
    expect(lastRequest().url).toBe(
      `${BASE_URL}/api/v1/ext/projects/org%20demo/tasks/task%201%2B2/source`,
    );

    // Path delimiters remain rejected before fetch (ADR-247 path-segment guard)
    fetchSpy.mockClear();
    const rejected = await dispatchTool({
      name: "triage_set",
      args: { slug: "org/demo", taskId: "task/1?x=2", flag: true },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });
    expect(rejected.isError).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("triage_set → POST /api/v1/ext/projects/{slug}/tasks/{taskId}/triage with only provided fields", async () => {
    mockOnce({ ok: true, triageStatus: "triaged" }, 200);

    await dispatchTool({
      name: "triage_set",
      args: {
        slug: "demo",
        taskId: "task-1",
        flowId: "bugfix",
        promotionMode: "pull_request",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/tasks/task-1/triage`,
    );
    expect(parsedBody(init)).toEqual({
      flowId: "bugfix",
      promotionMode: "pull_request",
    });
  });

  it("triage_set forwards the full verdict surface (baseBranch/enqueue + ADR-121 priority/confidence)", async () => {
    mockOnce({ ok: true, triageStatus: "triaged" }, 200);

    await dispatchTool({
      name: "triage_set",
      args: {
        slug: "demo",
        taskId: "task-1",
        flowId: "bugfix",
        runnerId: "runner-1",
        baseBranch: "main",
        targetBranch: "develop",
        promotionMode: "local_merge",
        enqueue: true,
        priority: "high",
        confidence: 0.9,
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { init } = lastRequest();

    expect(parsedBody(init)).toEqual({
      flowId: "bugfix",
      runnerId: "runner-1",
      baseBranch: "main",
      targetBranch: "develop",
      promotionMode: "local_merge",
      enqueue: true,
      priority: "high",
      confidence: 0.9,
    });
  });

  it("triage_set forwards a flag-only hold (the dedup/unroutable path)", async () => {
    mockOnce({ ok: true, triageStatus: "flagged" }, 200);

    await dispatchTool({
      name: "triage_set",
      args: { slug: "demo", taskId: "task-1", flag: true, priority: "urgent" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { init } = lastRequest();

    expect(parsedBody(init)).toEqual({ flag: true, priority: "urgent" });
  });

  it("triage_set forwards null priority/confidence (the explicit clear path — null is not dropped)", async () => {
    mockOnce({ ok: true }, 200);

    await dispatchTool({
      name: "triage_set",
      args: {
        slug: "demo",
        taskId: "task-1",
        priority: null,
        confidence: null,
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    // null ≠ undefined, so the clear intent reaches the route (priority →
    // 'normal', confidence → NULL) instead of being silently dropped.
    expect(parsedBody(lastRequest().init)).toEqual({
      priority: null,
      confidence: null,
    });
  });

  it("triage_set forwards structured routing union (agent/flow/none) and expectedTargetRevision", async () => {
    mockOnce({ qualificationId: "q-1", publicationState: "candidate" }, 202);
    const attachmentId = "11111111-1111-4111-8111-111111111111";

    await dispatchTool({
      name: "triage_set",
      args: {
        slug: "demo",
        taskId: "task-1",
        requestKey: "22222222-2222-4222-8222-222222222222",
        expectedInputRevision: 2,
        expectedQualificationRevision: null,
        expectedTargetRevision: 1,
        routing: {
          targetKind: "agent",
          attachmentId,
          expectedLinkRevision: 3,
          enqueue: false,
        },
        qualification: readyQualification,
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    expect(parsedBody(lastRequest().init)).toMatchObject({
      expectedInputRevision: 2,
      expectedQualificationRevision: null,
      expectedTargetRevision: 1,
      routing: {
        targetKind: "agent",
        attachmentId,
        expectedLinkRevision: 3,
        enqueue: false,
      },
    });
  });

  // The description is the ONLY signal the agent gets that a ref is accepted —
  // main.ts registers a passthrough z.record, so the per-field inputSchema is
  // never advertised. Losing this text silently strands agents on UUIDs.
  it("advertises ref-or-UUID flowId on triage_set and task_create, and on no other tool", async () => {
    for (const tool of ["triage_set", "task_create"]) {
      // Exact phrase, not a loose "ref" substring ("reference"/"prefer" would
      // satisfy that while saying nothing about the ref namespace).
      expect(TOOL_SPECS[tool].description).toContain(
        "accepts either the flow's UUID or its ref",
      );
      expect(TOOL_SPECS[tool].description).toContain("flow_list");
    }

    // The scope fence: delegate's target.flowId is a Phase-3 stub and
    // run_launch has no flowId param (the ext runs route refuses one per
    // ADR-085) — neither may start advertising ref acceptance.
    for (const tool of ["run_launch", "run_delegate"]) {
      expect(TOOL_SPECS[tool].description).not.toContain("or its ref");
    }
  });

  it("triage_set coerces a stringified numeric confidence to a number (an LLM emits 0.8 as a string; the strict ext route needs a number)", async () => {
    mockOnce({ ok: true, triageStatus: "triaged" }, 200);

    await dispatchTool({
      name: "triage_set",
      args: {
        slug: "demo",
        taskId: "task-1",
        flowId: "bugfix",
        runnerId: "runner-1",
        baseBranch: "main",
        confidence: "0.8",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    // The MCP seam normalizes numeric args to their declared inputSchema type,
    // so the string never reaches the ext route's strict z.number() gate.
    expect(parsedBody(lastRequest().init)).toEqual({
      flowId: "bugfix",
      runnerId: "runner-1",
      baseBranch: "main",
      confidence: 0.8,
    });
  });

  it("triage_set leaves a non-numeric confidence string untouched (genuine bad input surfaces at the route, is not silently zeroed)", async () => {
    mockOnce({ ok: true }, 200);

    await dispatchTool({
      name: "triage_set",
      args: { slug: "demo", taskId: "task-1", confidence: "high" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    // "high" is not a finite number → forwarded verbatim so the ext route
    // returns a clear invalid_type error, rather than the seam turning it into
    // NaN/0 and hiding the mistake.
    expect(parsedBody(lastRequest().init)).toEqual({ confidence: "high" });
  });

  it("relation_add coerces a stringified integer toNumber (the numeric normalization spans integer fields, not just confidence)", async () => {
    mockOnce({ ok: true }, 200);

    await dispatchTool({
      name: "relation_add",
      args: {
        slug: "demo",
        taskId: "task-1",
        kind: "depends_on",
        toNumber: "5",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    expect(parsedBody(lastRequest().init)).toEqual({
      kind: "depends_on",
      toNumber: 5,
    });
  });

  it("relation_list → GET /api/v1/ext/projects/{slug}/tasks/{taskId}/relations", async () => {
    mockOnce({ relations: [] }, 200);

    await dispatchTool({
      name: "relation_list",
      args: { slug: "demo", taskId: "task-1" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("GET");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/tasks/task-1/relations`,
    );
  });

  it("relation_add → POST .../relations with {kind, toNumber}", async () => {
    mockOnce({ ok: true, created: true }, 201);

    await dispatchTool({
      name: "relation_add",
      args: { slug: "demo", taskId: "task-1", kind: "blocks", toNumber: 7 },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("POST");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/tasks/task-1/relations`,
    );
    expect(parsedBody(init)).toEqual({ kind: "blocks", toNumber: 7 });
  });

  it("relation_remove → DELETE .../relations with {kind, toNumber}", async () => {
    mockOnce({ ok: true, removed: true }, 200);

    await dispatchTool({
      name: "relation_remove",
      args: { slug: "demo", taskId: "task-1", kind: "blocks", toNumber: 7 },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { url, init } = lastRequest();

    expect(init.method).toBe("DELETE");
    expect(url).toBe(
      `${BASE_URL}/api/v1/ext/projects/demo/tasks/task-1/relations`,
    );
    expect(parsedBody(init)).toEqual({ kind: "blocks", toNumber: 7 });
  });

  // ADR-155: dispatchTool destructures known keys, so a schema-only change
  // ships a facade that ACCEPTS toTaskKey and silently never sends it.
  it("relation_add FORWARDS toTaskKey and omits toNumber entirely", async () => {
    mockOnce({ ok: true, created: true }, 201);

    await dispatchTool({
      name: "relation_add",
      args: {
        slug: "demo",
        taskId: "task-1",
        kind: "depends_on",
        toTaskKey: "API-42",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    expect(parsedBody(lastRequest().init)).toEqual({
      kind: "depends_on",
      toTaskKey: "API-42",
    });
  });

  it("relation_remove FORWARDS a requires edge addressed by toTaskKey", async () => {
    mockOnce({ ok: true, removed: true }, 200);

    await dispatchTool({
      name: "relation_remove",
      args: {
        slug: "demo",
        taskId: "task-1",
        kind: "requires",
        toTaskKey: "API-42",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    const { init } = lastRequest();

    expect(init.method).toBe("DELETE");
    expect(parsedBody(init)).toEqual({
      kind: "requires",
      toTaskKey: "API-42",
    });
  });
});

describe("dispatchTool — ADR-047 transport-auth invariant", () => {
  it("http context with NO inbound bearer → 401-equivalent error, fetch NEVER called", async () => {
    const result = await dispatchTool({
      name: "task_list",
      args: { slug: "demo" },
      ctx: { transport: "http" },
      baseUrl: BASE_URL,
    });

    if (!result.isError) throw new Error("Expected an MCP error result");
    expect(result.status).toBe(401);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });

  it("http context WITH inbound bearer → fetch called once, exact bearer forwarded", async () => {
    mockOnce({ tasks: [] }, 200);

    await dispatchTool({
      name: "task_list",
      args: { slug: "demo" },
      ctx: { transport: "http", inboundAuthorization: AUTH },
      baseUrl: BASE_URL,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(headerAuth(lastRequest().init)).toBe(AUTH);
  });

  it("surfaces a faithful upstream error without escalating authority (422 stays 422)", async () => {
    mockOnce({ code: "VALIDATION", message: "flowId not in project" }, 422);

    const result = await dispatchTool({
      name: "task_create",
      args: {
        slug: "demo",
        title: "T",
        prompt: "P",
        flowId: "nope",
      },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    if (!result.isError) throw new Error("Expected an MCP error result");
    expect(result.status).toBe(422);
    expect(result.code).toBe("VALIDATION");
  });
});

// HIGH-1 regression: fetch rejection (e.g. ECONNREFUSED) must resolve, not throw
describe("dispatchTool — network failure resilience", () => {
  it("resolves to isError:true when fetch rejects (ECONNREFUSED)", async () => {
    fetchSpy.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const result = await dispatchTool({
      name: "task_list",
      args: { slug: "demo" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    if (!result.isError) throw new Error("Expected an MCP error result");
    expect(result.status).toBeDefined();
    expect(result.code).toBe("NETWORK");
  });
});

// LOW-3 regression: AbortSignal must be threaded through to fetch
describe("dispatchTool — AbortSignal forwarding", () => {
  it("forwards signal to fetch", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ tasks: [] }), { status: 200 }),
    );

    const controller = new AbortController();

    await dispatchTool({
      name: "task_list",
      args: { slug: "demo" },
      ctx: httpCtx,
      baseUrl: BASE_URL,
      signal: controller.signal,
    });

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];

    expect(init.signal).toBe(controller.signal);
  });
});

describe("dispatchTool — path traversal rejection, observatory validation, and hints", () => {
  it("rejects path traversal payloads before fetch across legacy and modular tools", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["run_get", { runId: "../work#" }],
      ["run_get", { runId: ".." }],
      ["run_get", { runId: "a/b" }],
      ["run_get", { runId: "a?b" }],
      ["project_get", { slug: "../work#" }],
      ["project_get", { slug: "a/b" }],
      ["task_get", { slug: "demo", taskId: "../other" }],
      ["hitl_respond", { runId: "r1", hitlRequestId: "../x?y=1", optionId: "ok" }],
      ["task_launch_status", { intentId: "../work#" }],
      ["task_launch_status", { intentId: ".." }],
      ["task_launch_status", { intentId: "a?b" }],
      ["knowledge_revisions_list", { recordId: "../secret" }],
      ["agent_vault_view", { vaultId: "../secret", path: "/memories/index.md" }],
    ];

    for (const [name, args] of cases) {
      const before = fetchSpy.mock.calls.length;
      const result = await dispatchTool({
        name,
        args,
        ctx: httpCtx,
        baseUrl: BASE_URL,
      });

      expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      if (result.isError) {
        expect(result.status).toBe(422);
        expect(result.code).toBe("CONFIG");
      }
      expect(fetchSpy.mock.calls.length).toBe(before);
    }
  });

  it("returns bounded 422 CONFIG for invalid observatory_summary args without throwing", async () => {
    const result = await dispatchTool({
      name: "observatory_summary",
      args: { window: "invalid-window", unexpectedField: 123 },
      ctx: httpCtx,
      baseUrl: BASE_URL,
    });

    expect(result.isError).toBe(true);
    if (result.isError) {
      expect(result.status).toBe(422);
      expect(result.code).toBe("CONFIG");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("marks notification_subscription_preview as readOnlyHint: true", () => {
    expect(
      TOOL_SPECS.notification_subscription_preview?.annotations?.readOnlyHint,
    ).toBe(true);
  });

  it("rejects invalid gate_report operationKey, non-ASCII contextKey, and purpose/eventTypes mismatches locally with 422 CONFIG", async () => {
    const invalidCases: Array<[string, Record<string, unknown>, string?]> = [
      [
        "gate_report",
        {
          runId: "r1",
          gateId: "build",
          status: "passed",
          operationKey: "bad\nkey",
        },
      ],
      [
        "run_stop",
        {
          runId: "r1",
          operationKey: "bad\u0080key",
        },
      ],
      [
        "notification_subscription_preview",
        {
          action: "create",
          purpose: "attention",
          webhook: { url: "https://example.org/h", signingSecretRef: "env:S" },
          eventTypes: ["task.changed"],
        },
        "personal-assistant",
      ],
      [
        "notification_subscription_preview",
        {
          action: "create",
          purpose: "reference_events",
          webhook: { url: "https://example.org/h", signingSecretRef: "env:S" },
          eventTypes: ["initiative.hold_changed"],
          projectIds: ["11111111-1111-4111-8111-111111111111"],
        },
        "personal-assistant",
      ],
    ];

    for (const [name, args, toolset] of invalidCases) {
      const before = fetchSpy.mock.calls.length;
      const res = await dispatchTool({
        name,
        args,
        toolset: toolset as Parameters<typeof dispatchTool>[0]["toolset"],
        ctx: httpCtx,
        baseUrl: BASE_URL,
      });

      expect(res.isError, name).toBe(true);
      if (res.isError) {
        expect(res.status).toBe(422);
        expect(res.code).toBe("CONFIG");
      }
      expect(fetchSpy.mock.calls.length).toBe(before);
    }
  });
});
