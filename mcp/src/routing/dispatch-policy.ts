import type { ResolvedRoute } from "./types";

import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";

import { isSpaceRepositoryTool } from "../../../runtime/space-repository-tools";

import { isAgentTool, validAgentArguments, validEventProfile } from "../agent-tools";
import { isInitiativeTool, validInitiativeArguments } from "../initiative-tools";
import { isKnowledgeTool, parseKnowledgeToolArguments } from "../knowledge-tools";
import { isScheduleTool, validScheduleArguments } from "../schedule-tools";
import { isScratchTool, validScratchArguments } from "../scratch-tools";
import { isSignalTool, validSignalArguments } from "../signal-tools";
import {
  routeSpaceRepositoryTool,
  spaceRepositoryInputs,
} from "../space-repository-tools";
import { isSpaceTool, validSpaceArguments } from "../space-tools";
import {
  compiledInputValidator,
  installationPageInputs,
  isInstallationPageTool,
  toolSpecForToolset,
} from "../specs";
import { agentMemoryInput } from "../specs/memory-specs";
import { operationSelector } from "../specs/stand-and-ops-specs";
import { internalListForToolset } from "../specs/tasks-specs";
import {
  clarificationRecipient,
  librarianStatementInput,
  recipientGuidance,
} from "../specs/types";
import {
  isLaunchAdmissionTool,
  isVersionedTaskLaunchTool,
  TASK_LAUNCH_V2_MEDIA_TYPE,
  taskLaunchArgumentIssues,
} from "../task-launch-tools";

export type DispatchError = {
  isError: true;
  status: number;
  code?: string;
  message?: string;
  publicBody?: Record<string, unknown>;
};

export type ValidatedDispatchPlan = {
  normalizedArgs: Record<string, unknown>;
  contextKey: unknown;
  confirmation: Record<string, unknown> | null;
  installationPageData?: z.infer<
    (typeof installationPageInputs)[keyof typeof installationPageInputs]
  >;
  repositoryRoute?: ResolvedRoute;
};

function isDelegationAdmissionTool(
  name: string,
): name is "run_delegate" | "run_plan" {
  return name === "run_delegate" || name === "run_plan";
}

function configError(message: string): DispatchError {
  return { isError: true, status: 422, code: "CONFIG", message };
}

// Compile the advertised object including its anyOf and not constraints.
// Projecting an invalid input onto a PATCH body could silently change the edit.
const taskValidator = new AjvJsonSchemaValidator();
function taskInputs(toolset?: "librarian") {
  const compile = (name: string) =>
    taskValidator.getValidator(toolSpecForToolset(name, toolset).inputSchema);

  return {
    task_create: compile("task_create"),
    task_creation_preview: compile("task_creation_preview"),
    task_update: compile("task_update"),
  };
}
const publicTaskInputs = taskInputs();
const librarianTaskInputs = taskInputs("librarian");

export function validateDispatchArguments(opts: {
  name: string;
  rawArgs: Record<string, unknown>;
  args: Record<string, unknown>;
  toolset?: string;
  nativeAskOwner?: string;
}): ValidatedDispatchPlan | DispatchError {
  const { name, rawArgs, args, toolset, nativeAskOwner } = opts;
  const internalList = internalListForToolset(name, toolset);

  if (internalList && !internalList.validator.safeParse(args).success)
    return configError(`Invalid ${name} arguments. ${internalList.spec.description}`);
  if (
    (toolset === "personal-assistant" || toolset === "project-integration") &&
    [
      "task_create",
      "task_update",
      "triage_set",
      "comment_create",
      "relation_add",
      "relation_remove",
      "run_operator_message",
      "gate_report",
    ].includes(name) &&
    Object.hasOwn(args, "operationKey") &&
    (typeof args.operationKey !== "string" ||
      !/^[A-Za-z0-9._:-]{8,128}$/.test(args.operationKey))
  )
    return configError("Invalid public operationKey");

  if (
    toolset !== "installation" &&
    (name === "activity_feed" || name === "task_list") &&
    [
      "cursor",
      "resumeCursor",
      "waitMs",
      "status",
      ...(name === "task_list" ? ["limit"] : []),
    ].some((key) => key in args) &&
    args.pagination !== "snapshot"
  )
    return configError(
      "Select snapshot pagination before supplying a cursor or filter",
    );

  if (isInitiativeTool(name) && !validInitiativeArguments(name, args))
    return configError("Invalid initiative input");
  if (isSpaceTool(name) && !validSpaceArguments(name, args))
    return configError("Invalid Space input");
  if (isScratchTool(name) && !validScratchArguments(name, args))
    return configError("Invalid Scratch input");
  if (isSignalTool(name) && !validSignalArguments(name, args))
    return configError("Invalid signal or observation input");
  if (isScheduleTool(name) && !validScheduleArguments(name, args))
    return configError("Invalid schedule selection");
  if (
    (name === "agent_event_sources" || name === "agent_event_submit") &&
    !validEventProfile(args.variant, toolset)
  )
    return configError("Event variant is unavailable in this profile");
  if (isAgentTool(name) && !validAgentArguments(name, args))
    return configError("Invalid agent operation input");

  if (name === "operation_get" && !operationSelector.safeParse(args).success)
    return configError(
      "Supply operationId or the original kind, version, destination and key",
    );

  if (
    name === "hitl_delivery_retry" &&
    !compiledInputValidator(name).safeParse(args).success
  )
    return configError("Provide only the original Run, question and acceptedId");

  if (
    name === "clarification_answer" &&
    !compiledInputValidator(name).safeParse(args).success
  )
    return configError("Provide the addressed task, clarification and answer");

  if (
    name === "hitl_media_upload_cancel" &&
    !compiledInputValidator(name).safeParse(args).success
  )
    return configError(
      "Provide the upload identity and the observed draft version",
    );

  if (
    name === "observatory_summary" &&
    !compiledInputValidator(name).safeParse(args).success
  )
    return configError("Invalid observatory summary query");

  if (name === "memory" && !agentMemoryInput.safeParse(args).success)
    return configError("Invalid agent memory command");

  if (isDelegationAdmissionTool(name)) {
    const parsed = compiledInputValidator(name).safeParse(args);
    const taskBacked =
      name === "run_plan" ||
      args.mode !== "run" ||
      args.target === null ||
      typeof args.target !== "object" ||
      !("agentId" in args.target);

    if (!parsed.success || (taskBacked && args.operationKey === undefined)) {
      const publicBody = {
        code: "CONFIG",
        message:
          "Delegation launch arguments are invalid; supply a stable operationKey for task-backed work",
        details: {
          reason: "delegation_launch_arguments_invalid",
          issues: parsed.success
            ? [{ path: ["operationKey"], code: "required" }]
            : parsed.error.issues.map((issue) => ({
                path: issue.path.map(String),
                code: issue.code,
              })),
        },
      };

      return { isError: true, status: 422, ...publicBody, publicBody };
    }
  }

  if (isLaunchAdmissionTool(name)) {
    const issues = taskLaunchArgumentIssues(name, rawArgs);

    if (issues) {
      const publicBody = {
        code: "CONFIG",
        message: "Task launch arguments are invalid",
        details: { reason: "task_launch_arguments_invalid", issues },
      };

      return { isError: true, status: 422, ...publicBody, publicBody };
    }
  }

  const nativeArguments = isKnowledgeTool(name)
    ? parseKnowledgeToolArguments(name, rawArgs, nativeAskOwner)
    : args;

  if (nativeArguments === null) {
    const publicBody = {
      code: "CONFIG",
      message: "Invalid structured knowledge tool input",
      details: { reason: "knowledge_tool_input_invalid" },
    };

    return {
      isError: true,
      status: 400,
      code: publicBody.code,
      message: publicBody.message,
      publicBody,
    };
  }

  // ADR-187: the librarian's operation key rides the `Idempotency-Key` header,
  // never the body — the ext routes validate their bodies strictly.
  const { operationKey, ...normalizedArgs } = nativeArguments;
  const installationPage =
    toolset === "installation" && isInstallationPageTool(name)
      ? installationPageInputs[name].safeParse(normalizedArgs)
      : null;

  if (installationPage && !installationPage.success)
    return configError("Invalid installation pagination or selection");

  let repositoryRoute: ResolvedRoute | undefined;

  if (isSpaceRepositoryTool(name)) {
    const input = spaceRepositoryInputs[name].safeParse(normalizedArgs);

    if (!input.success)
      return configError("Invalid Space repository source selection");
    repositoryRoute = routeSpaceRepositoryTool(name, input.data);
  }

  if (
    name === "clarification_request" &&
    !clarificationRecipient.safeParse(args.recipientUserId).success
  )
    return configError(recipientGuidance);

  const librarian = toolset === "librarian";

  if (librarian && (name === "task_create" || name === "task_update")) {
    if (
      typeof operationKey !== "string" ||
      !operationKey.trim() ||
      operationKey.trim().length > 128
    )
      return configError("Supply a stable operationKey of 1–128 characters");
    if (name === "task_create") {
      if (Object.hasOwn(args, "source"))
        return configError("A Librarian task cannot have an external source");
      if (!librarianStatementInput.safeParse(args.statement).success)
        return configError(
          "Supply a typed statement with context and goal strings and acceptance, constraints, outOfScope, links and openQuestions arrays of strings",
        );
    }
  }

  if (
    (name.startsWith("task_") &&
      "selection" in args &&
      (!librarian || !["task_create", "task_update"].includes(name))) ||
    (name === "librarian_card_propose" &&
      ("selection" in args ||
        (args.action !== "task_files" &&
          ("sources" in args || "destination" in args))))
  )
    return configError("Unexpected task selection");

  if (name === "task_create" || name === "task_creation_preview" || name === "task_update") {
    const validate = (librarian ? librarianTaskInputs : publicTaskInputs)[name];

    if (!validate(args).valid)
      return configError(`Invalid ${name} input. Check the required fields and routing selection.`);
  }

  const confirmation =
    name === "agent_vault_propose_edit"
      ? {
          action: "vault_edit",
          vaultId: normalizedArgs.vaultId,
          command: normalizedArgs.command,
        }
      : librarian && name === "knowledge_propose"
        ? { action: "knowledge_proposal", content: normalizedArgs.content }
        : librarian && name === "memory_propose"
          ? {
              action: "brain_proposal",
              projectSlug: normalizedArgs.slug,
              kind: normalizedArgs.kind,
              draft: normalizedArgs.draft,
              blastRadius: normalizedArgs.blastRadius,
              evidenceItemIds: normalizedArgs.evidenceItemIds,
            }
          : null;

  const contextKey =
    librarian && name === "knowledge_propose"
      ? normalizedArgs.idempotencyKey
      : operationKey;

  return {
    normalizedArgs,
    contextKey,
    confirmation,
    installationPageData: installationPage ? installationPage.data : undefined,
    repositoryRoute,
  };
}

export function buildDispatchHeaders(opts: {
  name: string;
  toolset?: string;
  normalizedArgs: Record<string, unknown>;
  contextKey: unknown;
  body: unknown;
}): Record<string, string> {
  const { name, toolset, normalizedArgs, contextKey, body } = opts;

  return {
    ...(toolset === "personal-assistant" || toolset === "project-integration"
      ? { "X-Maister-MCP-Profile": toolset }
      : {}),
    ...(name === "agent_event_submit"
      ? normalizedArgs.variant === "legacy_project_webhook"
        ? { "X-Maister-Trigger-Event-Id": String(normalizedArgs.eventId) }
        : {
            Accept: "application/vnd.maister.agent-event.v1+json",
            "X-Maister-Owner-Kind":
              normalizedArgs.variant === "company_assignment"
                ? "company"
                : "project",
          }
      : {}),
    ...(name === "notification_subscription_delete"
      ? {
          "If-Match":
            '"' +
            String(
              (normalizedArgs.previous as { intentRevision: number })
                .intentRevision,
            ) +
            '"',
          "X-Maister-Destination-Revision": String(
            (normalizedArgs.previous as { destinationRevision: number })
              .destinationRevision,
          ),
          "X-Maister-Consent-Digest": String(normalizedArgs.consentDigest),
        }
      : {}),
    ...((isScheduleTool(name) || isSpaceTool(name)) &&
    typeof normalizedArgs.ifMatch === "string"
      ? { "If-Match": normalizedArgs.ifMatch }
      : {}),
    ...(typeof contextKey === "string" && contextKey.length > 0
      ? { "Idempotency-Key": contextKey }
      : {}),
    ...(isVersionedTaskLaunchTool(name)
      ? {
          Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
          ...(body !== undefined
            ? { "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE }
            : {}),
        }
      : {}),
  };
}
