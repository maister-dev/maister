import type { useLibrarian } from "@/components/librarian/librarian-provider";
import type { ReceiptAttachments } from "@/lib/librarian/action-history";
import type { LibrarianSubject } from "@/lib/librarian/types";
import type {
  LibrarianMessageDto,
  LibrarianUpdateDto,
  LibrarianWorkView,
} from "@/lib/librarian/view";
import type { useTranslations } from "next-intl";

export type ActiveLibrarianContext = NonNullable<
  ReturnType<typeof useLibrarian>
>;

export type WorkMessages = {
  historyGeneration: number | null;
  currentSegmentId: string | null;
  messages: LibrarianMessageDto[];
  hasMore: boolean;
  receiptAttachments: ReceiptAttachments;
};

export type ClearPreviewData = {
  previewDigest: string;
  messages: number;
  summaries: number;
  snapshots: number;
  cards: number;
  linksUnavailable: number;
  operationsKept: number;
};

export const STICK_THRESHOLD_PX = 32;
export const PAGE_LIMIT = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SendBlock =
  | "disabled"
  | "no_runner"
  | "resetting"
  | "question"
  | "empty"
  | "sending";

export type RefusalBody = {
  code?: string;
  details?: { reason?: string };
} | null;

export function draftStorageKey(ownerId: string): string {
  return `maister.librarian.draft.${ownerId}`;
}

export function readDraft(ownerId: string): string {
  try {
    return window.localStorage.getItem(draftStorageKey(ownerId)) ?? "";
  } catch {
    return "";
  }
}

export function writeDraft(ownerId: string, draft: string): void {
  try {
    if (draft) window.localStorage.setItem(draftStorageKey(ownerId), draft);
    else window.localStorage.removeItem(draftStorageKey(ownerId));
  } catch {
    // Storage may be blocked; the draft then lives only in memory.
  }
}

/** The page the owner may attach explicitly — a run or a project by the id
 * or slug in the URL, never the page's history (ADR-191 D6). */
export function attachableSubject(pathname: string): LibrarianSubject | null {
  const run = /^\/runs\/([^/]+)/.exec(pathname);

  if (run && UUID.test(run[1])) return { runId: run[1] };
  const project = /^\/projects\/([^/]+)/.exec(pathname);

  if (project && project[1] !== "new") return { projectSlug: project[1] };

  return null;
}

export function refusalKey(body: RefusalBody): string {
  const reason = body?.details?.reason;

  if (reason === "invalid_media" || reason === "payload_too_large") {
    return "errorInvalidMedia";
  }

  switch (body?.code) {
    case "CONFIG":
      return reason === "librarian_disabled" ? "errorDisabled" : "errorSend";
    case "EXECUTOR_UNAVAILABLE":
      return "errorNoRunner";
    case "BUDGET_EXCEEDED":
      return "errorBudget";
    case "CONFLICT":
      if (reason === "reset_in_progress") return "errorResetting";
      if (reason === "question_awaiting_answer") return "sendBlocked_question";

      return "errorSend";
    case "PRECONDITION":
      return reason === "not_found" ? "errorSubjectNotFound" : "errorSend";
    default:
      return "errorSend";
  }
}

export function sendBlockOf(
  view: LibrarianWorkView | null,
  draft: string,
  sending: boolean,
  hasFiles = false,
): SendBlock | null {
  if (view && view.conversation.resetState !== "none") return "resetting";
  if (view?.activeTurn?.status === "awaiting_answer") return "question";
  if (view?.availability.state === "disabled") return "disabled";
  if (view && view.availability.state !== "ready") return "no_runner";
  if (sending) return "sending";
  if (!draft.trim() && !hasFiles) return "empty";

  return null;
}

export function systemText(
  t: ReturnType<typeof useTranslations>,
  body: string | null,
): string {
  if (body === "private_answer_queued") return t("questionAccepted");
  if (body === "turn_stopped") return t("systemTurnStopped");
  if (body?.startsWith("turn_failed:")) {
    const reason = body.slice("turn_failed:".length);

    return t.has(`systemTurnFailed_${reason}`)
      ? t(`systemTurnFailed_${reason}`)
      : t("systemTurnFailed");
  }

  return body ?? "";
}

export function mergeMessages(
  current: LibrarianMessageDto[],
  incoming: LibrarianMessageDto[],
): LibrarianMessageDto[] {
  const byId = new Map(current.map((message) => [message.id, message]));

  for (const message of incoming) byId.set(message.id, message);

  return [...byId.values()].sort((a, b) =>
    BigInt(a.seq) < BigInt(b.seq) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : 0,
  );
}

export function updateTaskPath(update: LibrarianUpdateDto | null): string | null {
  const task = update?.task;
  const number = task?.taskKey?.match(/-(\d+)$/)?.[1];

  return task?.available && task.projectSlug && number
    ? `/projects/${task.projectSlug}/tasks/${number}`
    : null;
}

export function effectiveLibrarianSubject(
  subject: LibrarianSubject | null,
  includeWorkspaceKnowledge: boolean,
): LibrarianSubject | null {
  if (!subject && includeWorkspaceKnowledge) return null;

  return {
    ...(subject ?? {}),
    ...(includeWorkspaceKnowledge ? {} : { includeWorkspaceKnowledge: false }),
  };
}
