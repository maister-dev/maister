"use client";

import type { ClipboardEvent, DragEvent } from "react";
import type {
  NormalizePasteOptions,
  PasteRejectionReason,
} from "@/lib/attachments/clipboard-images";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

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
  const [prevDisabled, setPrevDisabled] = useState(disabled);
  const [errorReason, setErrorReason] = useState<PasteRejectionReason | null>(
    null,
  );

  if (prevDisabled !== disabled) {
    setPrevDisabled(disabled);
    if (disabled) setIsDragging(false);
  }
  const filesRef = useRef<File[]>(files);
  const previewsRef = useRef<Map<File, string>>(previews);
  const limitsRef = useRef(limits);
  const disabledRef = useRef(disabled);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  useEffect(() => {
    limitsRef.current = limits;
  }, [limits]);

  useEffect(() => {
    disabledRef.current = disabled;
  }, [disabled]);

  // Track mount lifecycle and revoke any remaining blob URLs on unmount.
  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
      for (const url of previewsRef.current.values()) {
        URL.revokeObjectURL(url);
      }
      previewsRef.current = new Map();
    };
  }, []);

  const syncPreviews = useCallback((nextFiles: readonly File[]): void => {
    if (!mountedRef.current) return;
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
    (
      incoming: readonly File[] | FileList,
      source: PasteSource,
    ): Promise<File[]> => {
      if (disabledRef.current || !mountedRef.current) {
        return Promise.resolve([]);
      }
      setIsDragging(false);
      const incomingList = Array.isArray(incoming)
        ? incoming
        : Array.from(incoming);

      if (incomingList.length === 0) return Promise.resolve([]);

      const run = async (): Promise<File[]> => {
        if (disabledRef.current || !mountedRef.current) return [];
        const generation = generationRef.current;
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

        // Discard results if unmounted, disabled, or cleared/mutated while normalizing.
        if (
          !mountedRef.current ||
          disabledRef.current ||
          generationRef.current !== generation
        ) {
          return [];
        }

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
      };

      const nextPromise = queueRef.current.then(run, run);

      queueRef.current = nextPromise.catch(() => undefined);

      return nextPromise;
    },
    [syncPreviews],
  );

  const removeFile = useCallback(
    (index: number): void => {
      const current = filesRef.current;

      if (index < 0 || index >= current.length) return;
      generationRef.current += 1;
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
    generationRef.current += 1;
    const previous = filesRef.current;

    filesRef.current = [];
    setFiles([]);
    syncPreviews([]);
    setErrorReason(null);

    return previous;
  }, [syncPreviews]);

  const restoreFiles = useCallback(
    (previous: readonly File[]): void => {
      if (
        !mountedRef.current ||
        filesRef.current.length > 0 ||
        previous.length === 0
      ) {
        return;
      }
      generationRef.current += 1;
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
    if (event.dataTransfer?.types?.includes("Files")) {
      event.preventDefault();
      if (!disabledRef.current) {
        setIsDragging(true);
      }
    }
  }, []);

  const handleDragLeave = useCallback((event: DragEvent<HTMLElement>): void => {
    const related = event.relatedTarget;

    if (related instanceof Node && event.currentTarget.contains(related)) {
      return;
    }
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLElement>): void => {
      setIsDragging(false);
      const dropped = event.dataTransfer?.files;

      if (!dropped || dropped.length === 0) return;
      event.preventDefault();
      if (disabledRef.current) return;
      void addFiles(dropped, "drop");
    },
    [addFiles],
  );

  const totalBytes = useMemo(
    () => files.reduce((sum, file) => sum + file.size, 0),
    [files],
  );
  const fingerprint = useMemo(() => filesFingerprint(files), [files]);

  return useMemo(
    () => ({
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
    }),
    [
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
    ],
  );
}
