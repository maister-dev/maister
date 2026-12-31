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
