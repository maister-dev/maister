"use client";

import type { LaunchPopoverProps } from "@/components/board/launch/launch-pure";
import type { ReactElement, ReactNode } from "react";

import { createContext, useContext, useEffect, useRef, useState } from "react";

import {
  LaunchPopoverContent,
  LaunchPopoverTrigger,
} from "@/components/board/launch/launch-popover-content";
import { useTaskLaunchIntent } from "@/components/board/use-task-launch-intent";
import { useIsClient } from "@/lib/use-is-client";

export { BudgetScopeFields } from "@/components/board/launch/launch-budget-fields";
export {
  budgetTextHasInvalid,
  buildLaunchBody,
  buildScheduledLaunchBody,
  deriveInitialDisclosureState,
  effectiveLaunchVerdict,
  isBudgetFieldInvalid,
  launchPreconditionMessage,
  launchPreviewMatches,
  launchRunnerResolutionWarnings,
  launchUnavailableReasonMessage,
  launchVerdictReasonMessage,
  pruneBudgetText,
  runnerLaunchErrorLabel,
  type LaunchPopoverProps,
} from "@/components/board/launch/launch-pure";

type BoardLaunchDialog = Readonly<{
  props: LaunchPopoverProps;
  opener: HTMLButtonElement | null;
  board: HTMLElement | null;
}>;

const BoardLaunchContext = createContext<
  ((dialog: BoardLaunchDialog) => void) | null
>(null);

/** Board cards can change columns while admission is still being observed. */
export function BoardLaunchDialogs({
  children,
}: {
  children: ReactNode;
}): ReactElement {
  const [dialog, setDialog] = useState<BoardLaunchDialog | null>(null);
  const closing = useRef<BoardLaunchDialog | null>(null);

  const close = (): void => {
    closing.current = dialog;
    setDialog(null);
  };

  useEffect(() => {
    const closed = closing.current;

    if (dialog || !closed) return;
    closing.current = null;
    if (closed.opener?.isConnected) closed.opener.focus();
    else closed.board?.focus();
  }, [dialog]);

  return (
    <BoardLaunchContext.Provider value={setDialog}>
      {children}
      {dialog ? (
        <LaunchPopoverContent {...dialog.props} dismissBoardDialog={close} />
      ) : null}
    </BoardLaunchContext.Provider>
  );
}

function BoardLaunchTrigger({
  props,
  open,
}: {
  props: LaunchPopoverProps;
  open: (dialog: BoardLaunchDialog) => void;
}): ReactElement {
  const opener = useRef<HTMLButtonElement | null>(null);
  const intent = useTaskLaunchIntent(
    props.taskId,
    props.forceRelaunch ? "concurrent" : "ordinary",
  );
  const isClient = useIsClient();
  const tracking =
    intent.receipt !== null ||
    Boolean(intent.versionedReceipt) ||
    intent.uncertain;

  return (
    <LaunchPopoverTrigger
      {...props}
      buttonRef={opener}
      disabled={
        !isClient || intent.busy || (Boolean(props.disabledReason) && !props.trackingOnly && !tracking)
      }
      onOpen={() =>
        open({
          props,
          opener: opener.current,
          board: opener.current?.closest<HTMLElement>("[data-board]") ?? null,
        })
      }
    />
  );
}

export function LaunchPopover(props: LaunchPopoverProps): ReactElement {
  const open = useContext(BoardLaunchContext);

  return open ? (
    <BoardLaunchTrigger open={open} props={props} />
  ) : (
    <LaunchPopoverContent {...props} />
  );
}
