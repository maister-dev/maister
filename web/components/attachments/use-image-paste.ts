"use client";

import type { ClipboardEvent, DragEvent } from "react";
import type {
  NormalizePasteOptions,
  PasteRejectionReason,
} from "@/lib/attachments/clipboard-images";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  DIALOGUE_IMAGE_LIMITS,
  extractClipboardImageFiles,
  filesFingerprint,
  logPasteDebug,
  normalizePastedImageFiles,
  shouldPreventDefaultPaste,
} from "@/lib/attachments/clipboard-images";

export type PasteSource = "paste" | "picker" | "drop";

export type UseImagePasteOptions = Readonly<{
  limits?: NormalizePasteOptions;
  disabled?: boolean;
}>;

export type UseImagePasteResult = Readonly<{
  files: File[];
  previews: ReadonlyMap<File, string>;
  totalBytes: number;
  fingerprint: string;
  isDragging: boolean;
  errorReason: PasteRejectionReason | null;
  addFiles: (
    incoming: readonly File[] | FileList,
    source: PasteSource,
  ) => Promise<File[]>;
  removeFile: (index: number) => void;
  clearFiles: () => File[];
  restoreFiles: (previous: readonly File[]) => void;
  clearError: () => void;
  handlePaste: (event: ClipboardEvent<HTMLElement>) => void;
  handleDragOver: (event: DragEvent<HTMLElement>) => void;
  handleDragLeave: (event: DragEvent<HTMLElement>) => void;
  handleDrop: (event: DragEvent<HTMLElement>) => void;
}>;

export function useImagePaste(
  options: UseImagePasteOptions = {},
): UseImagePasteResult {
  const limits = options.limits ?? DIALOGUE_IMAGE_LIMITS;
  const disabled = options.disabled ?? false;
  const [files, setFiles] = useState<File[]>([]);
  const [previews, setPreviews] = useState<Map<File, string>>(() => new Map());
  const [isDragging, setIsDragging] = useState(false);
  const [errorReason, setErrorReason] = useState<PasteRejectionReason | null>(
    null,
  );
  const filesRef = useRef<File[]>(files);
  const previewsRef = useRef<Map<File, string>>(previews);
  const limitsRef = useRef(limits);
  const disabledRef = useRef(disabled);

  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  useEffect(() => {
    previewsRef.current = previews;
  }, [previews]);

  useEffect(() => {
    limitsRef.current = limits;
  }, [limits]);

  useEffect(() => {
    disabledRef.current = disabled;
  }, [disabled]);

  // Revoke any remaining blob URLs on unmount.
  useEffect(
    () => () => {
      for (const url of previewsRef.current.values()) {
        URL.revokeObjectURL(url);
      }
    },
    [],
  );

  const syncPreviews = useCallback((nextFiles: readonly File[]): void => {
    const keep = new Set(nextFiles);
    const nextMap = new Map<File, string>();

    for (const [file, url] of previewsRef.current.entries()) {
      if (keep.has(file)) {
        nextMap.set(file, url);
      } else {
        URL.revokeObjectURL(url);
      }
    }

    for (const file of nextFiles) {
      if (file.type.startsWith("image/") && !nextMap.has(file)) {
        nextMap.set(file, URL.createObjectURL(file));
      }
    }

    previewsRef.current = nextMap;
    setPreviews(nextMap);
  }, []);

  const addFiles = useCallback(
    async (
      incoming: readonly File[] | FileList,
      source: PasteSource,
    ): Promise<File[]> => {
      if (disabledRef.current) return [];
      const incomingList = Array.isArray(incoming)
        ? incoming
        : Array.from(incoming);

      if (incomingList.length === 0) return [];

      const current = filesRef.current;
      const existingBytes = current.reduce((sum, file) => sum + file.size, 0);
      const { accepted, rejected } = await normalizePastedImageFiles(
        incomingList,
        current.map((file) => file.name),
        {
          ...limitsRef.current,
          existingCount: current.length,
          existingTotalBytes: existingBytes,
        },
      );

      if (rejected.length > 0) {
        const firstReason = rejected[0]?.reason ?? null;

        setErrorReason(firstReason);
        logPasteDebug("useImagePaste", "warn", "file rejected on attach", {
          source,
          reason: firstReason,
          rejectedCount: rejected.length,
        });
      } else if (accepted.length > 0) {
        setErrorReason(null);
      }

      if (accepted.length > 0) {
        const nextFiles = [...filesRef.current, ...accepted];

        filesRef.current = nextFiles;
        setFiles(nextFiles);
        syncPreviews(nextFiles);
        logPasteDebug("useImagePaste", "debug", "files staged", {
          source,
          added: accepted.length,
          totalCount: nextFiles.length,
          totalBytes: nextFiles.reduce((sum, file) => sum + file.size, 0),
        });
      }

      return accepted;
    },
    [syncPreviews],
  );

  const removeFile = useCallback(
    (index: number): void => {
      const current = filesRef.current;

      if (index < 0 || index >= current.length) return;
      const nextFiles = current.filter((_, itemIndex) => itemIndex !== index);

      filesRef.current = nextFiles;
      setFiles(nextFiles);
      syncPreviews(nextFiles);
      setErrorReason(null);
      logPasteDebug("useImagePaste", "debug", "file removed", {
        removedIndex: index,
        totalCount: nextFiles.length,
      });
    },
    [syncPreviews],
  );

  const clearFiles = useCallback((): File[] => {
    const previous = filesRef.current;

    filesRef.current = [];
    setFiles([]);
    syncPreviews([]);
    setErrorReason(null);

    return previous;
  }, [syncPreviews]);

  const restoreFiles = useCallback(
    (previous: readonly File[]): void => {
      if (filesRef.current.length > 0 || previous.length === 0) return;
      const nextFiles = [...previous];

      filesRef.current = nextFiles;
      setFiles(nextFiles);
      syncPreviews(nextFiles);
    },
    [syncPreviews],
  );

  const clearError = useCallback((): void => {
    setErrorReason(null);
  }, []);

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLElement>): void => {
      if (disabledRef.current) return;
      const extracted = extractClipboardImageFiles(event.clipboardData);

      if (extracted.length === 0) return;
      if (shouldPreventDefaultPaste(event.clipboardData, extracted)) {
        event.preventDefault();
      }
      void addFiles(extracted, "paste");
    },
    [addFiles],
  );

  const handleDragOver = useCallback((event: DragEvent<HTMLElement>): void => {
    if (disabledRef.current) return;
    if (event.dataTransfer?.types?.includes("Files")) {
      event.preventDefault();
      setIsDragging(true);
    }
  }, []);

  const handleDragLeave = useCallback((): void => {
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLElement>): void => {
      setIsDragging(false);
      if (disabledRef.current) return;
      const dropped = event.dataTransfer?.files;

      if (!dropped || dropped.length === 0) return;
      event.preventDefault();
      void addFiles(dropped, "drop");
    },
    [addFiles],
  );

  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const fingerprint = filesFingerprint(files);

  return {
    files,
    previews,
    totalBytes,
    fingerprint,
    isDragging,
    errorReason,
    addFiles,
    removeFile,
    clearFiles,
    restoreFiles,
    clearError,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  };
}
