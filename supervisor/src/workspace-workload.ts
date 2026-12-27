import type {
  WorkspaceWorkloadRequest,
  WorkspaceInputObject,
  WorkspaceWorkloadResult,
} from "../../runtime/workspace-prepare";
import type { AppendRuntimeEventInput, CommandReceiptRow, HostState } from "./host-state";
import type { RuntimeObjectRegistry } from "./runtime-objects";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type { Logger } from "pino";

import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import {
  WORKSPACE_ANSWER_ALIAS,
  WORKSPACE_MAX_ANSWER_FILES,
  WORKSPACE_FLOW_SETUP_COMMAND,
  WORKSPACE_FLOW_SETUP_ID,
  WORKSPACE_FLOW_SETUP_TIMEOUT_MS,
  WORKSPACE_MAX_ARTIFACTS,
  type WorkspaceArtifact,
  workspaceArtifactKey,
  workspaceArtifactName,
  WORKSPACE_WORKLOAD_FILE,
  WORKSPACE_RUN_OPERATION,
  workspaceCommandRequestDigest,
  WORKSPACE_WORKLOAD_FILE_MAX_BYTES,
  WORKSPACE_WORKLOAD_KINDS,
  WORKSPACE_WORKLOAD_MAX_COMMAND_LENGTH,
  WORKSPACE_WORKLOAD_MAX_DECLARATIONS,
  WORKSPACE_WORKLOAD_MAX_TIMEOUT_MS,
  WORKSPACE_TEMPLATE_CONTEXT_MAX_BYTES,
  WORKSPACE_TEMPLATE_CONTEXT_NAME,
} from "../../runtime/workspace-prepare";
import { flowTemplateEnvironment } from "../../runtime/flow-template-environment";
import { renderStrict } from "../../runtime/flow-template-render";
import { inspectProcessGroup } from "./workload-process-group";
import { WORKSPACE_CONTEXT_INPUT } from "../../runtime/workspace-context-input";
import { isPublicChangePath, retainedArtifactTextType } from "../../runtime/workspace-change-preview";
import { MAX_LOGICAL_OBJECT_BYTES, STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../runtime/object-integrity";

import { openPrivateOutput, verifyPrivateOutput } from "./runtime-object-files";
import { SupervisorError } from "./types";
import type { IsolationRegistration } from "./isolation-store";
import { isUnconfirmedWorkspaceReceipt } from "./host-state";
import { workspaceShellLaunch } from "./workspace-platform";
import { readHostProcessContext, workspaceProcessSchema } from "./session-process-context";
import {
  materializeWorkspaceFlowAssets,
  readRetainedWorkspaceInput,
} from "./workspace-input-materialization";
import {
  executeWorkspaceWorkloadProcess,
  supportsQualifiedOfflineWorkload,
  type QualifiedWorkspaceCommand,
} from "./workspace-workload-process";
import { protectWorkspaceProcess } from "./workspace-read-only-process";
import { loadWorkspaceContextMounts, parseWorkspaceContextInputs } from "./workspace-context-inputs";
import { sealWorkspaceOutput, stageWorkspaceOutput } from "./workspace-output-object";
import { copyPreparedFlowAssets, runFlowSetup, runProtectedFlowSetup, type ProtectedFlowSetupIdentity } from "./workspace-flow-setup";

const declarationsSchema = z
  .array(
    z
      .object({
        id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
        workload: z.enum(WORKSPACE_WORKLOAD_KINDS),
        command: z
          .string()
          .min(1)
          .max(WORKSPACE_WORKLOAD_MAX_COMMAND_LENGTH)
          .refine((command) => !command.includes("\0")),
        timeoutMs: z
          .number()
          .int()
          .min(1)
          .max(WORKSPACE_WORKLOAD_MAX_TIMEOUT_MS),
        structuredOutput: z.enum(["json", "jsonFile"]).optional(),
        flowAssets: z.literal(true).optional(),
        flowSetup: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u).optional(),
        artifacts: z.array(z.strictObject({
          id: z.string().min(1),
          path: z.string().refine(isPublicChangePath),
        })).min(1).max(WORKSPACE_MAX_ARTIFACTS).optional(),
        answerAliases: z.array(z.string().regex(WORKSPACE_ANSWER_ALIAS)).min(1).max(WORKSPACE_MAX_ANSWER_FILES).optional(),
      })
      .strict(),
  )
  .max(WORKSPACE_WORKLOAD_MAX_DECLARATIONS);

const templateContextSchema = z
  .object({
    version: z.literal(1),
    declarationId: z.string(),
    values: z
      .record(z.string(), z.json())
      .refine((values) => !Object.hasOwn(values, "env")),
  })
  .strict();

async function resolveWorkloadAnswerFiles(
  objects: RuntimeObjectRegistry,
  { owner, payload }: WorkspaceWorkloadRequest,
  aliases: readonly string[],
): Promise<Record<string, string>> {
  const allowed = new Set(aliases);
  const files: Record<string, string> = {};
  for (const reference of payload.answerFiles ?? []) {
    const key = `MAISTER_ANSWER_${reference.alias}`;
    if (!["cli", "check"].includes(payload.workload) || !allowed.has(reference.alias) || Object.hasOwn(files, key))
      throw new SupervisorError("PRECONDITION", "Workload answer file is outside its sealed declaration", {
        details: { reason: "tool_not_declared" },
      });
    const { metadata, path } = await objects.resolvePromptReference({
      runId: owner.runId,
      assignmentId: owner.assignmentId,
      assignmentEpoch: owner.assignmentEpoch,
      objectId: reference.objectId,
      expectedKind: "attachment",
    });
    if (metadata.logicalName !== STRUCTURED_ASK_UPLOAD_OBJECT_NAME || metadata.sha256 !== reference.sha256)
      throw new SupervisorError("PRECONDITION", "Workload answer file failed its seal check", {
        details: { reason: "runtime_object_integrity_mismatch" },
      });
    files[key] = path;
  }
  return files;
}

/** The host executes only its retained template with a sealed, assignment-bound view. */
async function resolveWorkloadCommand(
  objects: RuntimeObjectRegistry,
  request: WorkspaceWorkloadRequest,
  template: string,
): Promise<string> {
  const { owner, payload } = request;
  const reference = payload.templateContext;
  const needsContext =
    ["cli", "check"].includes(payload.workload) && template.includes("{{");
  if (!needsContext && reference === undefined) return template;
  const invalid = () =>
    new SupervisorError(
      "PRECONDITION",
      "Workspace template context is invalid or unavailable",
      {
        details: { reason: "workspace_template_context_invalid" },
      },
    );
  if (!needsContext || !reference) throw invalid();

  const { metadata } = await objects.resolvePromptReference({
    runId: owner.runId,
    assignmentId: owner.assignmentId,
    assignmentEpoch: owner.assignmentEpoch,
    objectId: reference.objectId,
    expectedKind: "capability_profile",
  });
  if (
    metadata.logicalName !== WORKSPACE_TEMPLATE_CONTEXT_NAME ||
    metadata.mimeType !== "application/json" ||
    metadata.sha256 !== reference.sha256 ||
    metadata.sizeBytes == null ||
    metadata.sizeBytes > WORKSPACE_TEMPLATE_CONTEXT_MAX_BYTES
  )
    throw invalid();

  const { stream } = await objects.read(reference.objectId);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const bytes = Buffer.concat(chunks);
  if (createHash("sha256").update(bytes).digest("hex") !== reference.sha256)
    throw invalid();
  try {
    const context = templateContextSchema.parse(
      JSON.parse(bytes.toString("utf8")),
    );
    if (context.declarationId !== payload.declarationId) throw invalid();
    const command = renderStrict(
      template,
      { ...context.values, env: flowTemplateEnvironment(process.env) },
      {
        maxLength: WORKSPACE_WORKLOAD_MAX_COMMAND_LENGTH,
      },
    );
    if (command.length === 0 || command.includes("\0")) throw invalid();

    return command;
  } catch {
    throw invalid();
  }
}

export async function readDeclaredResult(
  path: string,
  maxBytes = 262_144,
): Promise<
  { kind: "absent" | "invalid" } | { kind: "present"; bytes: Buffer }
> {
  let output: Awaited<ReturnType<typeof openPrivateOutput>> | undefined;

  try {
    output = await openPrivateOutput(path);
    if (output.initial.size > maxBytes) return { kind: "invalid" };
    const buffer = Buffer.alloc(Number(output.initial.size) + 1);
    let length = 0;

    while (length < buffer.length) {
      const { bytesRead } = await output.file.read(
        buffer,
        length,
        buffer.length - length,
        length,
      );

      if (bytesRead === 0) break;
      length += bytesRead;
    }

    await verifyPrivateOutput(path, output);

    return length !== Number(output.initial.size)
      ? { kind: "invalid" }
      : { kind: "present", bytes: buffer.subarray(0, length) };
  } catch (error) {
    if (
      error instanceof SupervisorError &&
      error.details?.reason === "runtime_object_integrity_mismatch"
    )
      return { kind: "invalid" };
    if (
      error instanceof SupervisorError &&
      error.details?.reason === "runtime_object_missing"
    )
      return { kind: "absent" };
    const causeCode =
      error instanceof Error &&
      error.cause &&
      typeof error.cause === "object" &&
      "code" in error.cause
        ? (error.cause as NodeJS.ErrnoException).code
        : (error as NodeJS.ErrnoException)?.code;
    if (
      causeCode === "ENOTDIR" ||
      causeCode === "EACCES" ||
      causeCode === "EISDIR"
    )
      return { kind: "invalid" };
    throw error;
  } finally {
    await output?.file.close();
  }
}

function jsonValidity(bytes: Uint8Array): "valid" | "invalid" {
  try {
    JSON.parse(
      Buffer.from(bytes)
        .toString("utf8")
        .replace(/^\uFEFF/u, ""),
    );

    return "valid";
  } catch {
    return "invalid";
  }
}

export async function runWorkspaceWorkload(
  input: Readonly<{
    request: WorkspaceWorkloadRequest;
    state: HostState;
    objects: RuntimeObjectRegistry;
    events: RuntimeEventPublisher;
    handle: string;
    runtimeRoot: string;
    assertOwner: () => void;
    signal: AbortSignal;
    logger: Logger;
    qualifiedCommand?: QualifiedWorkspaceCommand;
    hasVerifiedScopeRetirement?: () => boolean;
    recordQualifiedOutput?: (event: AppendRuntimeEventInput) => void;
  }>,
): Promise<WorkspaceWorkloadResult> {
  const { state, handle, request, assertOwner, runtimeRoot } = input;
  const scope = state.isolation.getCommand(request.command.id);
  const qualifiedCommand = input.qualifiedCommand;

  function isolationUnavailable(): never {
    throw new SupervisorError(
      "PRECONDITION",
      "The workspace command has no qualified isolation profile",
      {
        details: { reason: "isolation_unavailable" },
      },
    );
  }

  if (
    scope
      ? scope.owner_kind !== "workspace_command" || !qualifiedCommand
      : qualifiedCommand || request.payload.isolationIntent
  )
    isolationUnavailable();
  if (scope && scope.request_digest !== workspaceCommandRequestDigest(request, {
    operationId: WORKSPACE_RUN_OPERATION,
    target: { kind: "workspace", handle, generation: request.payload.generation },
  })) isolationUnavailable();
  const workspace = state.getWorkspace(handle);
  const retained = state.getWorkspaceExecutionState(handle);
  const { payload, owner } = request;
  if (
    !workspace ||
    workspace.runId !== owner.runId ||
    workspace.releasedAt ||
    retained?.generation !== payload.generation ||
    retained.materializationGeneration !== payload.inputGeneration ||
    retained.materializationDigest !== payload.inputDigest
  )
    throw new SupervisorError(
      "FENCED",
      "Workload workspace inputs have changed",
      {
        details: { reason: "stale_workspace_generation" },
      },
    );
  if ((await realpath(workspace.realPath)) !== workspace.realPath)
    throw new SupervisorError(
      "PRECONDITION",
      "Workload directory no longer matches its canonical root",
      {
        details: { reason: "workspace_rejected" },
      },
    );
  const runDirectory = join(
    await realpath(runtimeRoot),
    ".maister",
    workspace.projectSlug,
    "runs",
    workspace.runId,
  );
  const inputDirectory = join(runDirectory, "inputs", payload.inputDigest);
  const bytes = await readRetainedWorkspaceInput(
    inputDirectory,
    payload.inputDigest,
    WORKSPACE_WORKLOAD_FILE,
    WORKSPACE_WORKLOAD_FILE_MAX_BYTES,
  );
  const declarations = (() => {
    if (!bytes) return null;
    try {
      return declarationsSchema.safeParse(JSON.parse(bytes.toString("utf8")));
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  })();
  const matches = declarations?.success
    ? declarations.data.filter(
        ({ id, workload }) =>
          id === payload.declarationId && workload === payload.workload,
      )
    : [];
  if (matches.length !== 1)
    throw new SupervisorError(
      "PRECONDITION",
      "Workload does not match a single sealed declaration",
      {
        details: { reason: "tool_not_declared" },
      },
    );
  const [declaration] = matches;
  const artifacts = declaration.artifacts ?? [];
  const keys = artifacts.map(workspaceArtifactKey);
  if (keys.length !== (payload.artifactKeys?.length ?? 0) ||
      keys.some((key, index) => key !== payload.artifactKeys?.[index]) ||
      new Set(artifacts.map(({ id }) => id)).size !== keys.length ||
      (keys.length && declaration.workload !== "cli" && declaration.workload !== "check"))
    throw new SupervisorError("PRECONDITION", "Workload outputs differ from the frozen declaration", {
      details: { reason: "tool_not_declared" },
    });
  const isSetup = declaration.workload === "setup";
  if ((declaration.flowSetup && !declaration.flowAssets) ||
    (isSetup && (!declaration.flowSetup ||
      declaration.command !== WORKSPACE_FLOW_SETUP_COMMAND ||
      declaration.id !== WORKSPACE_FLOW_SETUP_ID ||
      declaration.timeoutMs > WORKSPACE_FLOW_SETUP_TIMEOUT_MS ||
      declaration.structuredOutput)) ||
    (declaration.flowAssets && declaration.workload === "requirementProbe"))
    throw new SupervisorError(
      "PRECONDITION",
      "Flow package setup or assets do not match the sealed declaration",
    );
  if (
    qualifiedCommand &&
    (!supportsQualifiedOfflineWorkload(declaration.workload) ||
      (declaration.workload === "requirementProbe" && declaration.structuredOutput) ||
      (declaration.flowAssets && !isSetup) ||
      declaration.answerAliases?.length ||
      payload.templateContext ||
      payload.answerFiles?.length ||
      declaration.command.includes("{{") ||
      retained.preparationMode !== "ownWorktree")
  )
    isolationUnavailable();
  const setupSource = declaration.flowSetup ? {
    inputDirectory,
    manifestDigest: payload.inputDigest,
    runtimeRoot,
    revision: declaration.flowSetup,
    projectSlug: workspace.projectSlug,
    owner,
  } : undefined;
  const command = await resolveWorkloadCommand(
    input.objects,
    request,
    declaration.command,
  );
  const answerFiles = await resolveWorkloadAnswerFiles(input.objects, request, declaration.answerAliases ?? []);
  const contextMounts = await loadWorkspaceContextMounts({
    runDir: runDirectory,
    manifestDigest: payload.inputDigest,
    contexts: parseWorkspaceContextInputs(await readRetainedWorkspaceInput(
      inputDirectory, payload.inputDigest, WORKSPACE_CONTEXT_INPUT, 64 * 1024,
    )),
  });
  if (qualifiedCommand && contextMounts.length) isolationUnavailable();
  const launch = qualifiedCommand
    ? undefined
    : await protectWorkspaceProcess(
        {
          ownershipKind: "host_owned",
          cwd: workspace.realPath,
          readOnlyCheckout:
            retained.preparationMode === "readOnlyCheckout" ? true : undefined,
          contextMounts,
          readOnlyFiles: Object.values(answerFiles),
          ...(contextMounts.length
            ? { contextRoot: join(runDirectory, "context") }
            : {}),
        },
        workspaceShellLaunch(command),
      );

  assertOwner();
  let processGroup: number | undefined;
  let outputDirectory: string | undefined;
  if (artifacts.length || declaration.structuredOutput === "jsonFile" || (declaration.flowAssets && !isSetup)) {
    const outputRoot = join(runDirectory, "workload-results");
    await mkdir(outputRoot, { recursive: true, mode: 0o700 });
    if ((await realpath(outputRoot)) !== outputRoot)
      throw new SupervisorError(
        "PRECONDITION",
        "Workload result root is not canonical",
      );
    outputDirectory = await mkdtemp(join(outputRoot, ".result-"));
  }
  // Keep package assets outside the attempt's declared artifact root.
  const artifactRoot = outputDirectory && artifacts.length ? join(outputDirectory, "outputs") : undefined;
  if (artifactRoot) await mkdir(artifactRoot, { mode: 0o700 });
  const rootIdentity = artifactRoot ? await lstat(artifactRoot, { bigint: true }) : undefined;
  const outputFile = artifactRoot
    ? join(artifactRoot, "output.json")
    : outputDirectory && declaration.structuredOutput === "jsonFile" ? join(outputDirectory, "output.json") : undefined;
  const source = { workspaceWorkloadCommandId: request.command.id };
  async function sealOutput(
    output: Readonly<{ logicalName: string; mimeType: string; bytes: Buffer }>,
  ): Promise<WorkspaceInputObject> {
    if (!input.recordQualifiedOutput) return sealWorkspaceOutput(input, owner, { ...output, source });
    const sealed = await stageWorkspaceOutput(input, owner, { ...output, source });
    input.recordQualifiedOutput(sealed.event);

    return sealed.reference;
  }
  const sealedArtifacts: WorkspaceInputObject[] = [];
  let result: Awaited<ReturnType<typeof executeWorkspaceWorkloadProcess>>;
  let declaredOutput:
    Awaited<ReturnType<typeof readDeclaredResult>> | undefined;
  let canRemoveOutput = true;

  async function publishArtifact(
    artifact: WorkspaceArtifact,
    bytes: Buffer,
  ): Promise<void> {
    assertOwner();
    const reference = await sealOutput({
      logicalName: workspaceArtifactName(
        request.command.id,
        workspaceArtifactKey(artifact),
      ),
      mimeType:
        retainedArtifactTextType(artifact.path) ?? "application/octet-stream",
      bytes,
    });

    sealedArtifacts.push(reference);
    input.logger.info(
      {
        commandId: request.command.id,
        artifactId: artifact.id,
        runId: owner.runId,
        objectId: reference.objectId,
        byteCount: bytes.length,
      },
      "workload-artifact-sealed",
    );
  }

  function unavailableOutput(
    value: Awaited<ReturnType<typeof executeWorkspaceWorkloadProcess>>,
  ): WorkspaceWorkloadResult {
    return {
      generation: payload.generation,
      processOutcome: value.processOutcome,
      exitCode: value.exitCode,
      signal: value.signal,
      checkValidity: "unavailable",
      outputState: value.truncated ? "truncated" : "unavailable",
      objects: [],
      quiescence: value.retired ? "proved" : "uncertain",
    };
  }

  const execute = async (
    cwd: string,
    flowInstallPath?: string,
    flowSetup?: ProtectedFlowSetupIdentity,
  ) => {
    function register(
      pid: number,
      ownerToken?: string,
      isolation?: IsolationRegistration,
    ): void {
      assertOwner();
      const physicalKey = createHash("sha256")
        .update(workspace!.realPath)
        .digest("hex");

      if (
        !state.recordWorkspaceWorkloadProcess(
          request.command.id,
          pid,
          physicalKey,
          ownerToken,
          isolation,
        )
      )
        throw new SupervisorError(
          "CONFLICT",
          "The workload lost its assignment or another group owns the workspace",
          { details: { reason: "workspace_in_use" } },
        );
      processGroup = pid;
      canRemoveOutput = false;
    }

    const common = {
      cwd,
      timeoutMs: declaration.timeoutMs,
      signal: input.signal,
    };
    const completed = qualifiedCommand
      ? await qualifiedCommand({
          ...common,
          register: (pid, isolation) => register(pid, undefined, isolation),
          command,
          request,
          outputRoot: artifactRoot ?? outputDirectory,
          flowSetup,
        })
      : await executeWorkspaceWorkloadProcess({
          ...common,
          register: (pid, ownerToken) => register(pid, ownerToken),
          launch: launch!,
          outputFile,
          flowInstallPath,
          answerFiles,
        });

    if (
      qualifiedCommand &&
      completed.retired &&
      (processGroup === undefined ||
        !(input.hasVerifiedScopeRetirement?.() ??
          state.isolation.getCommand(request.command.id)?.retirement_kind === "scope_empty"))
    )
      throw new SupervisorError(
        "PRECONDITION",
        "The qualified command has no verified native retirement",
      );
    if (completed.retired && processGroup !== undefined)
      state.recordWorkspaceWorkloadRetirement(request.command.id, processGroup);

    return completed;
  };

  try {
    if (isSetup && setupSource && qualifiedCommand) {
      const stateDir = state.stateDirReal;
      if (!stateDir) isolationUnavailable();
      const allocation = { stateDir, storeId: state.storeId, runId: owner.runId, handle, generation: payload.generation };
      result = await runProtectedFlowSetup(setupSource, allocation,
        (cwd, identity) => execute(cwd, undefined, identity), assertOwner);
      assertOwner();
      if (result.retired && result.processOutcome === "exited" &&
          result.exitCode === 0 && !result.truncated)
        return { ...unavailableOutput(result), checkValidity: "notRequested", outputState: "sealed" };
      return unavailableOutput(result);
    }
    if (isSetup && setupSource) {
      const setup = await runFlowSetup(setupSource, (cwd) => execute(cwd, cwd), assertOwner);
      if (setup.kind === "reused") {
        input.logger.info({ commandId: request.command.id, runId: owner.runId, revision: setupSource.revision }, "workspace-flow-setup-reused");
        return {
          generation: payload.generation,
          exitCode: 0,
          signal: null,
          processOutcome: "exited",
          checkValidity: "notRequested",
          outputState: "sealed",
          objects: [],
          quiescence: "proved",
          setupReused: true,
        };
      }
      result = setup.result;
    } else {
      const flowInstallPath =
        outputDirectory && declaration.flowAssets
          ? setupSource
            ? await copyPreparedFlowAssets(setupSource, outputDirectory)
            : await materializeWorkspaceFlowAssets({
                inputDirectory,
                manifestDigest: payload.inputDigest,
                commandDirectory: outputDirectory,
              })
          : undefined;
      result = await execute(workspace.realPath, flowInstallPath);
    }
    canRemoveOutput = result.retired;
    if (
      qualifiedCommand &&
      (!result.retired ||
        result.processOutcome !== "exited" ||
        result.exitCode !== 0 ||
        result.truncated)
    )
      return unavailableOutput(result);
    if (
      outputFile &&
      declaration.structuredOutput === "jsonFile" &&
      result.retired
    )
      declaredOutput = await readDeclaredResult(outputFile);
    if (
      qualifiedCommand &&
      ((declaration.structuredOutput === "json" &&
        jsonValidity(result.stdout) !== "valid") ||
        (declaration.structuredOutput === "jsonFile" &&
          (declaredOutput?.kind !== "present" ||
            jsonValidity(declaredOutput.bytes) !== "valid")))
    )
      return unavailableOutput(result);
    if (artifactRoot && rootIdentity && result.retired) {
      const verified: {
        artifact: (typeof artifacts)[number];
        bytes: Buffer;
      }[] = [];
      let outputBytes = 0;

      for (const artifact of artifacts) {
        assertOwner();
        const candidate = await readDeclaredResult(
          join(artifactRoot, artifact.path),
          qualifiedCommand
            ? 4 * 1024 * 1024 - outputBytes
            : MAX_LOGICAL_OBJECT_BYTES,
        );

        if (candidate.kind !== "present") {
          if (qualifiedCommand) return unavailableOutput(result);
          input.logger.warn(
            {
              commandId: request.command.id,
              artifactId: artifact.id,
              runId: owner.runId,
              validity: candidate.kind,
            },
            "workload-artifact-unavailable",
          );
          continue;
        }
        const current = await lstat(artifactRoot, { bigint: true });

        if (
          !current.isDirectory() ||
          current.ino !== rootIdentity.ino ||
          current.dev !== rootIdentity.dev
        )
          throw new SupervisorError(
            "PRECONDITION",
            "Workload artifact directory changed",
          );
        if (qualifiedCommand) {
          outputBytes += candidate.bytes.length;
          verified.push({ artifact, bytes: candidate.bytes });
        } else {
          await publishArtifact(artifact, candidate.bytes);
        }
      }
      for (const { artifact, bytes } of verified)
        await publishArtifact(artifact, bytes);
    }
  } finally {
    if (outputDirectory && canRemoveOutput)
      await rm(outputDirectory, { recursive: true, force: true });
  }
  if (qualifiedCommand) assertOwner();
  const objects = [
    await sealOutput({
      logicalName: "workload-stdout.txt",
      mimeType: "text/plain",
      bytes: result.stdout,
    }),
    await sealOutput({
      logicalName: "workload-stderr.txt",
      mimeType: "text/plain",
      bytes: result.stderr,
    }),
  ];
  let checkValidity: WorkspaceWorkloadResult["checkValidity"] = "notRequested";
  if (declaration.structuredOutput === "json") {
    checkValidity =
      !result.truncated && result.processOutcome === "exited"
        ? jsonValidity(result.stdout)
        : "unavailable";
  } else if (declaration.structuredOutput === "jsonFile") {
    checkValidity =
      declaredOutput?.kind === "invalid" ? "invalid" : "unavailable";
    if (declaredOutput?.kind === "present") {
      checkValidity = jsonValidity(declaredOutput.bytes);
      objects.push(
        await sealOutput({
          logicalName: "workload-result.json",
          mimeType: "application/json",
          bytes: declaredOutput.bytes,
        }),
      );
    }
  }

  objects.push(...sealedArtifacts);
  input.logger.info(
    {
      runId: owner.runId,
      commandId: request.command.id,
      hostKey: owner.hostKey,
      assignmentEpoch: owner.assignmentEpoch,
      processGroup,
      processOutcome: result.processOutcome,
      exitCode: result.exitCode,
      quiescence: result.retired ? "proved" : "uncertain",
      outputObjectIds: objects.map(({ objectId }) => objectId),
    },
    "workspace-workload-settled",
  );
  return {
    generation: payload.generation,
    processOutcome: result.processOutcome,
    exitCode: result.exitCode,
    signal: result.signal,
    checkValidity,
    outputState: result.truncated ? "truncated" : "sealed",
    objects,
    quiescence: result.retired ? "proved" : "uncertain",
  };
}

/** A supervisor restart never repeats a shell that may have passed its gate. */
export async function recoverWorkspaceWorkload(
  receipt: CommandReceiptRow,
  generation: number,
  isolation: Pick<HostState["isolation"], "hasCommandHold">,
): Promise<WorkspaceWorkloadResult | null> {
  if (isolation.hasCommandHold(receipt.commandId)) return null;
  const { workspaceProcess: witness, workspaceProcessRetired, result } = receipt.body as {
    workspaceProcess?: unknown;
    workspaceProcessRetired?: boolean;
    result?: WorkspaceWorkloadResult;
  };
  if (isUnconfirmedWorkspaceReceipt(receipt) && witness === undefined) return null;
  let quiescence: WorkspaceWorkloadResult["quiescence"] = "proved";
  if (witness !== undefined && workspaceProcessRetired !== true) {
    const current = readHostProcessContext();
    const process = workspaceProcessSchema(current).safeParse(witness);

    if (!process.success) quiescence = "uncertain";
    else if (process.data.osBootIdentity === current.osBootIdentity) {
      if (process.data.pidNamespace !== current.pidNamespace) {
        quiescence = "uncertain";
      } else {
        const observed = await inspectProcessGroup(process.data.group, 5_000, process.data.processOwnerToken);
        // Keep the accepted receipt and its group fence while the same native
        // group is still visible. Replaying the command can later observe retirement.
        if (observed.state === "active") return null;
        if (observed.state === "unavailable") quiescence = "uncertain";
      }
    }
  }

  if (result) return { ...result, quiescence };

  return {
    generation,
    processOutcome: "interrupted",
    exitCode: null,
    signal: null,
    checkValidity: "unavailable",
    outputState: "unavailable",
    objects: [],
    quiescence,
  };
}
