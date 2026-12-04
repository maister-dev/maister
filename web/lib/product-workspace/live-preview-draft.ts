export type AttachLivePreviewCapture = (file: File, receipt: string) => void;
const receipts = new WeakMap<File, string>();

export function livePreviewDraftReceipt(file: File): string | undefined {
  return receipts.get(file);
}

export function rememberLivePreviewDraftReceipt(file: File, receipt: string): void {
  receipts.set(file, receipt);
}
