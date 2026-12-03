export const LIVE_PREVIEW_DRAFT_EVENT = "maister:live-preview-draft";
export type LivePreviewDraft = Readonly<{ runId: string; file: File }>;
const receipts = new WeakMap<File, string>();

export function livePreviewDraftReceipt(file: File): string | undefined {
  return receipts.get(file);
}

export function stageLivePreviewDraft(runId: string, file: File, receipt: string): boolean {
  const accepted = !window.dispatchEvent(new CustomEvent<LivePreviewDraft>(LIVE_PREVIEW_DRAFT_EVENT, {
    cancelable: true, detail: { runId, file },
  }));
  if (accepted) receipts.set(file, receipt);
  return accepted;
}
