import type { Logger } from "pino";
import type { CommandEnvelope } from "./types";

export const PRIVATE_CONVERSATION_PURPOSE = "project_agent_conversation";

export function isPrivateConversation(
  purpose: unknown,
): purpose is typeof PRIVATE_CONVERSATION_PURPOSE {
  return purpose === PRIVATE_CONVERSATION_PURPOSE;
}

/** Keep only a fixed discriminator. Even sizes, digests and opaque IDs can
 * identify the private turn. Durable command and runtime evidence stays intact. */
export function conversationSafeLogFields(
  purpose: unknown,
  fields: object,
): object {
  return isPrivateConversation(purpose) ? { purpose } : fields;
}

/** ACP callbacks and their callees share the session's logging policy. */
export function conversationLogger(logger: Logger, purpose: unknown): Logger {
  if (!isPrivateConversation(purpose)) return logger;

  return logger.child(
    {},
    {
      formatters: {
        log: (fields) => conversationSafeLogFields(purpose, fields),
      },
    },
  );
}

/** Follow-up envelopes and late replays lack purpose and may outlive the
 * registry entry. Suppress identifiers unless the request rules out privacy. */
export function isPrivateConversationCommand(
  envelope: CommandEnvelope,
): boolean {
  if (envelope.command.kind === "session.create")
    return isPrivateConversation(envelope.payload.purpose);

  return (
    envelope.command.kind.startsWith("session.") ||
    envelope.command.kind.startsWith("workspace.") ||
    envelope.command.kind.startsWith("runtime_object.")
  );
}

export function commandSafeLogFields(
  envelope: CommandEnvelope,
  fields: object,
): object {
  return isPrivateConversationCommand(envelope)
    ? { kind: envelope.command.kind }
    : fields;
}

export type WorkspacePrivacySignals = Readonly<{
  kind?: string | null;
  preparationMode?: string | null;
  requestMode?: string | null;
  disposition?: string | null;
}>;

const NON_PRIVATE_WORKSPACE_MODES = new Set([
  "ownWorktree",
  "sharedWorktree",
  "readOnlyCheckout",
]);

const NON_PRIVATE_DISPOSITIONS = new Set(["archive", "clean_verified"]);

/** Private conversation workspaces use directory/emptyDirectory allocations and
 * empty_verified dispositions. Fail closed unless a non-private git worktree
 * signal rules out privacy. */
export function isPrivateWorkspace(signals: WorkspacePrivacySignals): boolean {
  const { kind, preparationMode, requestMode, disposition } = signals;

  if (
    kind === "directory" ||
    preparationMode === "emptyDirectory" ||
    preparationMode === "directory" ||
    requestMode === "emptyDirectory" ||
    requestMode === "directory" ||
    disposition === "empty_verified"
  ) {
    return true;
  }

  if (
    kind === "git_worktree" ||
    (preparationMode != null &&
      NON_PRIVATE_WORKSPACE_MODES.has(preparationMode)) ||
    (requestMode != null && NON_PRIVATE_WORKSPACE_MODES.has(requestMode)) ||
    (disposition != null && NON_PRIVATE_DISPOSITIONS.has(disposition))
  ) {
    return false;
  }

  return true;
}

const PRIVATE_WORKSPACE_REDACTED_FIELDS = new Set([
  "runId",
  "commandId",
  "assignmentId",
  "workspaceHandle",
  "executionWorkspaceId",
  "claimId",
  "fence",
  "dispositionId",
  "outcomeSha256",
  "projectSlug",
]);

export function workspaceSafeLogFields(
  isPrivate: boolean,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  if (!isPrivate) return fields;

  const safe: Record<string, unknown> = { privateWorkspace: true };

  for (const [key, value] of Object.entries(fields)) {
    if (!PRIVATE_WORKSPACE_REDACTED_FIELDS.has(key)) {
      safe[key] = value;
    }
  }

  return safe;
}
