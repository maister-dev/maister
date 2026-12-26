"use client";

import type {
  UseSpaceDiscussionOptions,
  UseSpaceDiscussionResult,
} from "@/components/spaces/discussion/space-discussion-draft";

import { useCallback, useEffect, useRef } from "react";

import { useSpaceDiscussionActions } from "@/components/spaces/discussion/space-discussion-actions";
import { writeStoredSpaceDraft } from "@/components/spaces/discussion/space-discussion-draft";
import { isRetryableTurnStatus } from "@/components/spaces/discussion/space-discussion-messages";
import { useSpaceDiscussionState } from "@/components/spaces/discussion/use-space-discussion-state";
import { useSpaceDiscussionStream } from "@/components/spaces/discussion/use-space-discussion-stream";

export {
  readStoredSpaceDraft,
  spaceDiscussionDraftKey,
  spaceNewDiscussionDraftKey,
  writeStoredSpaceDraft,
  type UseSpaceDiscussionOptions,
  type UseSpaceDiscussionResult,
} from "@/components/spaces/discussion/space-discussion-draft";
export type { SpaceDiscussionStreamState } from "@/components/spaces/discussion/use-space-discussion-stream";

export function useSpaceDiscussion({
  discussionId,
  viewerId,
  enabled = true,
  streamEnabled = true,
  initialDetail = null,
  initialMessages = [],
  initialHasMoreBefore = false,
  initialViewerRevision = 1,
  anchorMessageId = null,
}: UseSpaceDiscussionOptions): UseSpaceDiscussionResult {
  const state = useSpaceDiscussionState({
    discussionId,
    viewerId,
    enabled,
    initialDetail,
    initialMessages,
    initialHasMoreBefore,
    initialViewerRevision,
  });

  const actions = useSpaceDiscussionActions({
    discussionId,
    anchorMessageId,
    initialReadThroughSeq: initialDetail?.discussion.readThroughSeq ?? "0",
    ...state,
  });

  const initialLoadedIdRef = useRef<string | null>(
    initialDetail?.discussion.id ?? null,
  );
  const { refresh } = actions;
  const { setLoading, setDetail, setMessages, setProposalAccessEpoch } = state;

  useEffect(() => {
    if (!discussionId || !enabled || initialLoadedIdRef.current === discussionId)
      return;
    initialLoadedIdRef.current = discussionId;
    let active = true;

    queueMicrotask(() => {
      if (active) {
        setLoading(true);
        void refresh({ fullReset: true });
      }
    });

    return () => {
      active = false;
    };
  }, [discussionId, enabled, refresh, setLoading]);

  const setDetailNull = useCallback(() => setDetail(null), [setDetail]);
  const setMessagesEmpty = useCallback(() => setMessages([]), [setMessages]);
  const bumpProposalAccessEpoch = useCallback(
    () => setProposalAccessEpoch((epoch) => epoch + 1),
    [setProposalAccessEpoch],
  );

  useSpaceDiscussionStream({
    discussionId,
    enabled,
    streamEnabled,
    accessLost: state.accessLost,
    accessLostRef: state.accessLostRef,
    lastEventIdRef: state.lastEventIdRef,
    streamOrigin: state.streamOrigin,
    refresh,
    setAccessLost: state.setAccessLost,
    setStreamState: state.setStreamState,
    setDetailNull,
    setMessagesEmpty,
    setHasMoreBefore: state.setHasMoreBefore,
    bumpProposalAccessEpoch,
  });

  const { setDraftState, setSelectedProjectIds, setErrorKey, activeKeyRef } =
    state;
  const setDraft = useCallback(
    (next: string) => {
      setDraftState(next);
      if (activeKeyRef.current) writeStoredSpaceDraft(activeKeyRef.current, next);
    },
    [activeKeyRef, setDraftState],
  );
  const toggleProjectSelection = useCallback(
    (projectId: string) => {
      setSelectedProjectIds((cur) =>
        cur.includes(projectId)
          ? cur.filter((id) => id !== projectId)
          : [...cur, projectId],
      );
    },
    [setSelectedProjectIds],
  );
  const clearError = useCallback(() => setErrorKey(null), [setErrorKey]);
  const retryableTurn =
    state.detail?.activeTurn &&
    isRetryableTurnStatus(state.detail.activeTurn.status)
      ? state.detail.activeTurn
      : state.lastSettledTurn &&
          isRetryableTurnStatus(state.lastSettledTurn.status)
        ? state.lastSettledTurn
        : null;

  return {
    detail: state.detail,
    messages: state.messages,
    hasMoreBefore: state.hasMoreBefore,
    viewerRevision: state.viewerRevision,
    loading: state.loading,
    accessLost: state.accessLost,
    proposalAccessEpoch: state.proposalAccessEpoch,
    errorKey: state.errorKey,
    draft: state.draft,
    setDraft,
    selectedProjectIds: state.selectedProjectIds,
    setSelectedProjectIds,
    toggleProjectSelection,
    streamState: state.streamState,
    retryableTurn,
    clearError,
    ...actions,
  };
}
