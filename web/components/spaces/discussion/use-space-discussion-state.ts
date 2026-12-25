"use client";

import type { SpaceDiscussionStreamState } from "@/components/spaces/discussion/use-space-discussion-stream";
import type {
  SpaceDiscussionDetail,
  SpaceDiscussionMessageDTO,
  SpaceDiscussionTurnDTO,
} from "@/lib/spaces/types";

import { useEffect, useRef, useState } from "react";

import {
  spaceDiscussionDraftKey,
  useSpaceDiscussionDraftSync,
} from "@/components/spaces/discussion/space-discussion-draft";

export function useSpaceDiscussionState({
  discussionId,
  viewerId,
  enabled,
  initialDetail,
  initialMessages,
  initialHasMoreBefore,
  initialViewerRevision,
}: {
  discussionId: string | null;
  viewerId: string;
  enabled: boolean;
  initialDetail: SpaceDiscussionDetail | null;
  initialMessages: SpaceDiscussionMessageDTO[];
  initialHasMoreBefore: boolean;
  initialViewerRevision: number;
}) {
  const [detail, setDetail] = useState<SpaceDiscussionDetail | null>(
    initialDetail,
  );
  const [messages, setMessages] =
    useState<SpaceDiscussionMessageDTO[]>(initialMessages);
  const [hasMoreBefore, setHasMoreBefore] = useState(initialHasMoreBefore);
  const [viewerRevision, setViewerRevision] = useState(initialViewerRevision);
  const [loading, setLoading] = useState(
    Boolean(discussionId && enabled && !initialDetail),
  );
  const [accessLost, setAccessLost] = useState(false);
  const [proposalAccessEpoch, setProposalAccessEpoch] = useState(0);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [draft, setDraftState] = useState("");
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [streamState, setStreamState] = useState<SpaceDiscussionStreamState>(
    discussionId && enabled ? "connecting" : "idle",
  );
  const [lastSettledTurn, setLastSettledTurn] =
    useState<SpaceDiscussionTurnDTO | null>(null);

  const detailRef = useRef<SpaceDiscussionDetail | null>(detail);
  const viewerRevisionRef = useRef(viewerRevision);
  const refreshSeqRef = useRef(0);
  const lastEventIdRef = useRef<string | null>(
    initialDetail?.discussion.lastEventSeq &&
      initialDetail.discussion.lastEventSeq !== "0"
      ? initialDetail.discussion.lastEventSeq
      : null,
  );
  const activeKeyRef = useRef<string | null>(
    discussionId ? spaceDiscussionDraftKey(viewerId, discussionId) : null,
  );
  const streamOrigin = useRef<object>({});
  const accessLostRef = useRef(false);

  useEffect(() => {
    detailRef.current = detail;
    viewerRevisionRef.current = viewerRevision;
    accessLostRef.current = accessLost;
  }, [detail, viewerRevision, accessLost]);

  useSpaceDiscussionDraftSync({
    viewerId,
    discussionId,
    activeKeyRef,
    setDraftState,
  });

  return {
    detail,
    setDetail,
    messages,
    setMessages,
    hasMoreBefore,
    setHasMoreBefore,
    viewerRevision,
    setViewerRevision,
    loading,
    setLoading,
    accessLost,
    setAccessLost,
    proposalAccessEpoch,
    setProposalAccessEpoch,
    errorKey,
    setErrorKey,
    draft,
    setDraftState,
    selectedProjectIds,
    setSelectedProjectIds,
    streamState,
    setStreamState,
    lastSettledTurn,
    setLastSettledTurn,
    detailRef,
    viewerRevisionRef,
    refreshSeqRef,
    lastEventIdRef,
    activeKeyRef,
    streamOrigin,
    accessLostRef,
  };
}
