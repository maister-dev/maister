import type { BrowserAuthorizationAction } from "../../../runtime/execution-host-enrollment";
import type { BrowserEnrollment, BrowserPresentation, ConnectorState } from "./state";

import { createPrivateKey, randomUUID, sign } from "node:crypto";
import { hostname } from "node:os";

import pino from "pino";
import { z } from "zod";

import {
  browserAuthorizationPayloadDigest,
  browserAuthorizationProofBytes,
  decodeMachinePublicKey,
} from "../../../runtime/execution-host-enrollment";

import {
  challengeShape,
  ConnectorRequestError,
  generateEnrollmentKey,
  post,
  RetryableEnrollmentError,
  workloadIdentity,
} from "./enrollment";
import { credentialShape, readConnectorState, saveConnectorState } from "./state";

const log = pino({ name:"connector-browser-authorization",level:process.env.LOG_LEVEL??"info" },pino.destination(2));
const revision = z.string().regex(/^[1-9][0-9]{0,18}$/u);
const publicRef = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const pollSeconds = z.number().int().min(5).max(60);
const browserOptions = z.strictObject({
  protocolVersion:z.literal(1),instanceId:z.uuid(),instanceOrigin:z.url(),
  pollIntervalSeconds:pollSeconds,ttlSeconds:z.literal(600),policyRevision:revision,serverTime:z.iso.datetime(),
});
const browserBegin = z.strictObject({
  authorizationId:z.uuid(),publicLaunchRef:publicRef.nullable(),userCode:z.string().regex(/^[A-HJ-NP-Z2-9]{4}(?:-[A-HJ-NP-Z2-9]{4}){2}$/u),
  expiresAt:z.iso.datetime(),pollIntervalSeconds:pollSeconds,state:z.enum(["pending","browser_bound","reviewing","approved"]),
  presentationGeneration:z.number().int().positive(),
});
const browserTerminal = z.enum(["authorization_cancelled","authorization_expired","authorization_rejected","personal_registration_disabled"]);
const browserStatus = z.discriminatedUnion("state",[
  z.strictObject({state:z.literal("pending"),pollIntervalSeconds:pollSeconds}),
  z.strictObject({state:z.literal("approved"),decisionWitness:publicRef}),
  z.strictObject({state:z.literal("terminal"),reason:browserTerminal}),
  z.strictObject({state:z.literal("committed"),credential:credentialShape}),
]);
const browserCancel = z.union([credentialShape,z.strictObject({state:z.enum(["cancelled","expired","rejected","policy_invalid"])})]);
type Credential = z.infer<typeof credentialShape>;
type BrowserAttempt = NonNullable<BrowserEnrollment["browser"]>;
type Pending = BrowserEnrollment & { browser:BrowserAttempt };
type BrowserActionPath = "begin"|"bind"|"status"|"complete"|"cancel";
type BrowserStep = { state:"pending"; pollIntervalSeconds:number } | {state:"retry"; pollIntervalSeconds:number}
  | {state:"enrolled";credential:Credential} | {state:"terminal";reason:string};
const browserPaths: Record<BrowserAuthorizationAction,BrowserActionPath> = {
  browserBegin:"begin",browserBind:"bind",browserStatus:"status",browserComplete:"complete",browserCancel:"cancel",
};

function assertBrowserIdentity(enrollment:BrowserEnrollment, origin:string, identity:Awaited<ReturnType<typeof workloadIdentity>>):void {
  if (enrollment.origin !== origin || enrollment.storeId !== identity.storeId || enrollment.hostKey !== identity.hostKey)
    throw new Error("The browser authorization belongs to another instance or workload store");
}

async function signedBrowserRequest(
  enrollment:Pending, action:BrowserAuthorizationAction, actionFields:Readonly<Record<string,unknown>>,
  requestFields:Readonly<Record<string,unknown>>,
):Promise<unknown> {
  const {origin,instanceId,attemptId,hostKey,storeId,publicKey,privateKey,browser} = enrollment;
  const {label,platform,arch,protocolVersion} = browser;
  const challenge = challengeShape.parse(await post(origin,"challenge",{instanceId,attemptId,action}));
  if (challenge.instanceId !== instanceId) throw new Error("The browser challenge belongs to another instance");
  const {challengeId,nonce} = challenge;
  const proof = {instanceId,attemptId,hostKey,storeId,publicKey,challengeId,displayDigest:browserAuthorizationPayloadDigest({
    label,platform,arch,protocolVersion,
  })};
  const key = createPrivateKey({key:Buffer.from(privateKey,"base64url"),format:"der",type:"pkcs8"});
  const signature = sign(null,browserAuthorizationProofBytes({
    ...proof, instanceOrigin:origin, nonce, action, actionPayloadDigest:browserAuthorizationPayloadDigest(actionFields),
  }),key).toString("base64url");
  return post(origin,`browser/${browserPaths[action]}`,{...proof,...requestFields,signature});
}

async function persistBrowserCredential(directory:string,state:ConnectorState,enrollment:BrowserEnrollment,credential:Credential):Promise<BrowserStep> {
  if (credential.instanceId !== enrollment.instanceId) throw new Error("The authorized credential belongs to another instance");
  await saveConnectorState(directory,{...state,enrollment:{...enrollment,browser:undefined,credential}});
  log.info({state:"enrolled"}, "browser enrollment credential saved");
  return {state:"enrolled",credential};
}

async function pendingBrowser(directory:string,origin:string):Promise<{state:ConnectorState;pending:Pending}> {
  const state = await readConnectorState(directory);
  const enrollment = state.enrollment;
  if (!enrollment || !("kind" in enrollment) || !enrollment.browser || state.unpaired)
    throw new Error("No pending browser authorization is stored");
  assertBrowserIdentity(enrollment,origin,await workloadIdentity());
  return {state,pending:{...enrollment,browser:enrollment.browser}};
}

function retryBrowserAuthorization(error: RetryableEnrollmentError): Extract<BrowserStep, { state: "retry" }> {
  const pollIntervalSeconds = Math.max(5, error.retryAfterSeconds ?? 5);
  log.warn({ pollIntervalSeconds }, "browser authorization temporarily unavailable");
  return { state: "retry", pollIntervalSeconds };
}

export async function beginConnectorBrowserAuthorization(
  directory:string,origin:string,presentation:BrowserPresentation,
) {
  try {
    return await prepareBrowserPresentation(directory, origin, presentation);
  } catch (error) {
    if (error instanceof RetryableEnrollmentError) return retryBrowserAuthorization(error);
    if (!(error instanceof ConnectorRequestError) || error.operation !== "browser/begin" ||
        error.reason !== "discovery_window_expired") throw error;
    const { state, pending } = await pendingBrowser(directory, origin);
    if (pending.browser.authorizationId) throw error;
    // The signed refusal is possible only when Web found no earlier attempt.
    await saveConnectorState(directory, { ...state, enrollment: undefined });
    return { state: "retry" as const, pollIntervalSeconds: 5 };
  }
}

async function prepareBrowserPresentation(directory: string, origin: string, presentation: BrowserPresentation) {
  const state = await readConnectorState(directory);
  const identity = await workloadIdentity();
  if (state.unpaired || state.pendingConversion)
    throw new Error("This workload store needs an administrator invitation or unpair recovery");
  let pending:Pending;
  if (state.enrollment) {
    const existing = state.enrollment;
    if (!("kind" in existing) || !existing.browser) throw new Error("The workload store already has an enrollment");
    assertBrowserIdentity(existing,origin,identity);
    if (existing.browser.cancelRequested) return cancelConnectorBrowserAuthorization(directory,origin);
    const status = await observeConnectorBrowserAuthorization(directory,origin);
    if (status?.state === "enrolled" || status?.state === "terminal" || status?.state === "retry") return status;
    let enrollment: Pending = { ...existing, browser: existing.browser };
    let resumed: Awaited<ReturnType<typeof sendBrowserPresentation>> | undefined;
    if (enrollment.browser.presentationPending || !enrollment.browser.authorizationId) {
      resumed = await sendBrowserPresentation(directory, state, enrollment);
      enrollment = resumed.enrollment;
    }
    const previous = enrollment.browser.presentation;
    const requested = previous.mode === "manual" ? previous :
      presentation.mode === "manual" || presentation.launchGeneration !== previous.launchGeneration
        ? {...presentation,previousLaunchGeneration:previous.launchGeneration}
        : previous;
    if (resumed && requested === previous) return resumed.presentation;
    pending = { ...enrollment, browser: { ...enrollment.browser, presentation: requested } };
  } else {
    const configured = await post(origin,"browser/options",{protocolVersions:[1]}).catch((error:unknown) => {
      if (error instanceof ConnectorRequestError && [403,404,405,426].includes(error.status)) {
        const reason = error.reason === "personal_registration_disabled" ? "Personal registration is disabled on this instance."
          : "This Web version does not support browser authorization.";
        throw new Error(`${reason} Use an issued invitation with --invitation or --invitation-stdin.`);
      }
      throw error;
    });
    const discovered = browserOptions.parse(configured);
    if (discovered.instanceOrigin !== origin) throw new Error("Browser authorization discovered a different MAIster origin");
    const platform = z.enum(["darwin","linux","win32"]).parse(process.platform);
    const arch = z.enum(["arm64","x64"]).parse(process.arch);
    const label = hostname().replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu," ").trim().slice(0,128);
    if (!label) throw new Error("The host has no usable computer name");
    pending = {
      kind:"browser",origin,instanceId:discovered.instanceId,attemptId:randomUUID(),
      hostKey:identity.hostKey,storeId:identity.storeId,...generateEnrollmentKey(),
      browser:{discoveryAt:discovered.serverTime,policyRevision:discovered.policyRevision,protocolVersion:1, label,platform,arch,presentation},
    };
  }
  return (await sendBrowserPresentation(directory, state, pending)).presentation;
}

async function sendBrowserPresentation(directory: string, state: ConnectorState, pending: Pending) {
  await saveConnectorState(directory, {
    ...state,
    enrollment: { ...pending, browser: { ...pending.browser, presentationPending: true } },
  });
  const saved = pending.browser;
  const {mode,previousLaunchGeneration} = saved.presentation;
  const action = {
    discoveryAt:saved.discoveryAt,policyRevision:saved.policyRevision,presentationMode:mode,
    loopbackPort:saved.presentation.mode==="loopback"?saved.presentation.loopbackPort:null,
    launchGeneration:saved.presentation.mode==="loopback"?saved.presentation.launchGeneration:null,previousLaunchGeneration,
  };
  const reply = browserBegin.parse(await signedBrowserRequest(pending,"browserBegin",action,{
    label:saved.label,platform:saved.platform,arch:saved.arch,protocolVersion:saved.protocolVersion,
    discoveryAt:saved.discoveryAt,policyRevision:saved.policyRevision,presentation:saved.presentation,
  }));
  if (saved.authorizationId && reply.authorizationId !== saved.authorizationId) throw new Error("The Web authorization attempt changed");
  const enrollment: Pending = { ...pending, browser: {
    ...saved, authorizationId: reply.authorizationId, expiresAt: reply.expiresAt, presentationPending: undefined,
  } };
  await saveConnectorState(directory, { ...state, enrollment });
  const fingerprint = decodeMachinePublicKey(pending.publicKey)?.keyFingerprint;
  if (!fingerprint) throw new Error("The browser enrollment public key is invalid");
  return { enrollment, presentation: {state:"present" as const,publicLaunchRef:reply.publicLaunchRef,userCode:reply.userCode,
    expiresAt:reply.expiresAt,pollIntervalSeconds:reply.pollIntervalSeconds,
    label:saved.label,platform:saved.platform,arch:saved.arch,fingerprint} };
}

async function observeConnectorBrowserAuthorization(directory:string,origin:string):Promise<BrowserStep|undefined> {
  try {
    return await advanceConnectorBrowserAuthorization(directory,origin);
  } catch (error) {
    if (error instanceof ConnectorRequestError && error.operation === "browser/status" &&
        error.reason === "authorization_conflict") return undefined;
    throw error;
  }
}

export async function advanceConnectorBrowserAuthorization(directory:string,origin:string):Promise<BrowserStep> {
  const previously = await readConnectorState(directory);
  const existing = previously.enrollment;
  if (existing && "kind" in existing && existing.credential) {
    assertBrowserIdentity(existing,origin,await workloadIdentity());
    return {state:"enrolled",credential:existing.credential};
  }
  const {state,pending} = await pendingBrowser(directory,origin);
  if (pending.browser.cancelRequested) return cancelConnectorBrowserAuthorization(directory,origin);
  if (state.pausedForStop) throw new Error("The supervisor is stopping. Start again when the workload is available.");
  const scope = {authorizationId:pending.browser.authorizationId??null};
  try {
    const result = browserStatus.parse(await signedBrowserRequest(pending,"browserStatus",scope,scope));
    if (result.state === "committed") return persistBrowserCredential(directory,state,pending,result.credential);
    if (result.state === "terminal") {
      await saveConnectorState(directory,{...state,enrollment:undefined});
      log.info({state:"terminal",reason:result.reason},"browser authorization ended");
      return result;
    }
    if (result.state === "approved") {
      if (!scope.authorizationId) throw new Error("Resume the saved presentation before activating the host");
      const payload = {...scope,decisionWitness:result.decisionWitness};
      const credential = credentialShape.parse(await signedBrowserRequest(pending,"browserComplete",payload,payload));
      return persistBrowserCredential(directory,state,pending,credential);
    }
    return result;
  } catch (error) {
    if (error instanceof RetryableEnrollmentError) return retryBrowserAuthorization(error);
    throw error;
  }
}

export async function cancelConnectorBrowserAuthorization(directory:string,origin:string):Promise<BrowserStep> {
  const {state,pending} = await pendingBrowser(directory,origin);
  const scope = {authorizationId:pending.browser.authorizationId??null};
  await saveConnectorState(directory,{...state,enrollment:{...pending,browser:{...pending.browser,cancelRequested:true}}});
  const result = browserCancel.parse(await signedBrowserRequest(pending,"browserCancel",scope,scope));
  if ("credentialId" in result) return persistBrowserCredential(directory,state,pending,result);
  await saveConnectorState(directory,{...state,enrollment:undefined});
  return {state:"terminal",reason:`authorization_${result.state}`};
}

export async function bindConnectorBrowserAuthorization(directory:string,origin:string,candidateChallenge:string):Promise<void> {
  const {pending} = await pendingBrowser(directory,origin);
  const {authorizationId,presentation} = pending.browser;
  if (!authorizationId || presentation.mode !== "loopback" || pending.browser.cancelRequested)
    throw new Error("No automatic browser presentation is pending");
  const scope = {authorizationId,launchGeneration:presentation.launchGeneration,candidateChallenge:publicRef.parse(candidateChallenge)};
  const response = await signedBrowserRequest(pending,"browserBind",scope,scope);
  z.strictObject({state:z.literal("browser_bound"),boundAt:z.iso.datetime(),expiresAt:z.iso.datetime()}).parse(response);
}
