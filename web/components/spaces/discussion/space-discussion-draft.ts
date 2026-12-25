import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { SpaceDiscussionStreamState } from "@/components/spaces/discussion/use-space-discussion-stream";

import { useEffect } from "react";
import type {
  SpaceDiscussionBindPreviewDTO,
  SpaceDiscussionBindReceiptDTO,
  SpaceDiscussionDetail,
  SpaceDiscussionMessageDTO,
  SpaceDiscussionTargetScopeKind,
  SpaceDiscussionTurnDTO,
} from "@/lib/spaces/types";

export interface UseSpaceDiscussionOptions {
  discussionId: string | null;
  viewerId: string;
  enabled?: boolean;
  streamEnabled?: boolean;
  initialDetail?: SpaceDiscussionDetail | null;
  initialMessages?: SpaceDiscussionMessageDTO[];
  initialHasMoreBefore?: boolean;
  initialViewerRevision?: number;
  anchorMessageId?: string | null;
}

export interface UseSpaceDiscussionResult {
  detail: SpaceDiscussionDetail | null;
  messages: SpaceDiscussionMessageDTO[];
  hasMoreBefore: boolean;
  loadingOlder: boolean;
  viewerRevision: number;
  loading: boolean;
  accessLost: boolean;
  proposalAccessEpoch: number;
  errorKey: string | null;
  sending: boolean;
  turnBusy: boolean;
  archiveBusy: boolean;
  draft: string;
  setDraft: (next: string) => void;
  selectedProjectIds: string[];
  setSelectedProjectIds: (next: string[]) => void;
  toggleProjectSelection: (projectId: string) => void;
  streamState: SpaceDiscussionStreamState;
  retryableTurn: SpaceDiscussionTurnDTO | null;
  refresh: (opts?: { fullReset?: boolean }) => Promise<void>;
  loadOlder: () => Promise<void>;
  sendMessage: (opts?: {
    body?: string;
    selectedProjectIds?: string[];
    invokeLibrarian?: boolean;
    files?: readonly File[];
  }) => Promise<boolean>;
  cancelTurn: (turn: SpaceDiscussionTurnDTO) => Promise<boolean>;
  retryTurn: (turn: SpaceDiscussionTurnDTO) => Promise<boolean>;
  toggleArchive: (archived: boolean) => Promise<boolean>;
  markReadThrough: (seq: string) => Promise<void>;
  previewBind: (
    targetScopeKind: SpaceDiscussionTargetScopeKind,
    targetScopeId: string,
  ) => Promise<{
    preview: SpaceDiscussionBindPreviewDTO | null;
    errorKey: string | null;
  }>;
  confirmBind: (
    previewToken: string,
    expectedScopeGeneration: number,
  ) => Promise<{
    receipt: SpaceDiscussionBindReceiptDTO | null;
    errorKey: string | null;
  }>;
  clearError: () => void;
}

export const DRAFT_SYNC_EVENT = "maister:space-discussion-draft";
export const THREAD_SYNC_EVENT = "maister:space-discussion-sync";
export const PAGE_LIMIT = 50;
export const SEQ_RE = /^(0|[1-9][0-9]{0,18})$/;

export function spaceDiscussionDraftKey(
  viewerId: string,
  discussionId: string,
): string {
  return `maister.space-discussion.draft.${viewerId}.${discussionId}`;
}

export function spaceNewDiscussionDraftKey(
  viewerId: string,
  spaceId: string,
): string {
  return `maister.space-discussion.draft.${viewerId}.space:${spaceId}`;
}

export function readStoredSpaceDraft(key: string): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function writeStoredSpaceDraft(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
    window.dispatchEvent(
      new CustomEvent(DRAFT_SYNC_EVENT, { detail: { key, value } }),
    );
  } catch {
    // Storage may be blocked; keep draft in memory.
  }
}

export function emitThreadSync(
  discussionId: string,
  extra?: { origin?: object; reset?: boolean; accessLost?: boolean },
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(THREAD_SYNC_EVENT, {
      detail: { discussionId, ...extra },
    }),
  );
}

export function useSpaceDiscussionDraftSync({
  viewerId,
  discussionId,
  activeKeyRef,
  setDraftState,
}: {
  viewerId: string;
  discussionId: string | null;
  activeKeyRef: MutableRefObject<string | null>;
  setDraftState: Dispatch<SetStateAction<string>>;
}): void {
  useEffect(() => {
    if (!discussionId) {
      activeKeyRef.current = null;
      queueMicrotask(() => {
        if (activeKeyRef.current === null) setDraftState("");
      });

      return undefined;
    }
    const key = spaceDiscussionDraftKey(viewerId, discussionId);

    activeKeyRef.current = key;
    queueMicrotask(() => {
      if (activeKeyRef.current === key)
        setDraftState(readStoredSpaceDraft(key));
    });
    const onStorage = (e: StorageEvent) => {
      if (e.key === key) setDraftState(e.newValue ?? "");
    };
    const onDraftSync = (e: Event) => {
      const detailEvent = (e as CustomEvent<{ key: string; value: string }>)
        .detail;

      if (detailEvent?.key === key) setDraftState(detailEvent.value);
    };

    window.addEventListener("storage", onStorage);
    window.addEventListener(DRAFT_SYNC_EVENT, onDraftSync);

    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(DRAFT_SYNC_EVENT, onDraftSync);
    };
  }, [activeKeyRef, discussionId, setDraftState, viewerId]);
}
