export type ClipboardItemLike = {
  readonly kind: string;
  readonly type: string;
  getAsFile(): File | null;
};

export type ClipboardDataLike = {
  readonly items?: ArrayLike<ClipboardItemLike> | null;
  readonly files?: ArrayLike<File> | null;
  readonly types?: ArrayLike<string> | null;
  getData?(format: string): string;
};

export type PasteRejectionReason =
  | "unsupported_type"
  | "file_too_large"
  | "too_many_files"
  | "total_too_large"
  | "conversion_failed";

export type RejectedPasteFile = Readonly<{
  fileName: string;
  reason: PasteRejectionReason;
}>;

export type NormalizePasteOptions = Readonly<{
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  /** When null/undefined, any file MIME type is accepted (used by Scratch picker/drop). */
  allowedMimeTypes?: readonly string[] | null;
  existingCount?: number;
  existingTotalBytes?: number;
  /** Override for tests or custom rasterizers converting non-PNG/JPEG images to PNG. */
  rasterizeToPng?: (file: File) => Promise<File>;
}>;

export type NormalizePasteResult = Readonly<{
  accepted: File[];
  rejected: RejectedPasteFile[];
}>;

export const DIALOGUE_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
] as const;

export const DIALOGUE_IMAGE_LIMITS: NormalizePasteOptions = {
  maxFiles: 6,
  maxFileBytes: 8 * 1024 * 1024,
  maxTotalBytes: 24 * 1024 * 1024,
  allowedMimeTypes: DIALOGUE_IMAGE_MIME_TYPES,
};

export const SCRATCH_FILE_LIMITS: NormalizePasteOptions = {
  maxFiles: 10,
  maxFileBytes: 25 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
  allowedMimeTypes: null,
};

const CONVERTIBLE_IMAGE_MIMES = new Set([
  "image/webp",
  "image/bmp",
  "image/gif",
  "image/avif",
  "image/tiff",
]);

const GENERIC_CLIPBOARD_NAMES = new Set([
  "",
  "image.png",
  "image.jpg",
  "image.jpeg",
  "image.webp",
  "image.bmp",
  "image.gif",
  "blob",
  "clipboard.png",
  "screenshot.png",
]);

export function pasteDebugEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (window.localStorage.getItem("maister:debug:paste") === "1") return true;
  } catch {
    // Ignore storage access errors.
  }

  return (
    process.env.NODE_ENV !== "production" && process.env.NODE_ENV !== "test"
  );
}

export function logPasteDebug(
  scope: string,
  level: "debug" | "warn",
  message: string,
  data?: Record<string, unknown>,
): void {
  if (!pasteDebugEnabled()) return;
  const fn = level === "warn" ? console.warn : console.debug;

  if (data) fn(`[${scope}] ${message}`, data);
  else fn(`[${scope}] ${message}`);
}

function fileIdentityKey(file: File): string {
  return `${file.name}\0${file.type.toLowerCase()}\0${file.size}`;
}

/**
 * Extracts image files from a clipboard paste event.
 * Checks `clipboardData.items` first (required by Safari/Chrome for screenshots
 * where `files` may be empty or partial) and falls back to `clipboardData.files`
 * with deduplication so the same screenshot is never extracted twice even when
 * browsers assign distinct `lastModified` timestamps to `items` vs `files`.
 */
export function extractClipboardImageFiles(
  clipboardData: ClipboardDataLike | null | undefined,
): File[] {
  if (!clipboardData) return [];
  const extracted: File[] = [];
  const seenCounts = new Map<string, number>();
  const items = clipboardData.items;

  if (items && items.length > 0) {
    for (let index = 0; index < items.length; index++) {
      const item = items[index];

      if (!item || item.kind !== "file") continue;
      if (!item.type.toLowerCase().startsWith("image/")) continue;
      const file = item.getAsFile();

      if (!file) continue;
      const key = fileIdentityKey(file);

      seenCounts.set(key, (seenCounts.get(key) ?? 0) + 1);
      extracted.push(file);
    }
  }

  const files = clipboardData.files;

  if (files && files.length > 0) {
    const fileListSeen = new Map<string, number>();

    for (let index = 0; index < files.length; index++) {
      const file = files[index];

      if (!file) continue;
      if (!file.type.toLowerCase().startsWith("image/")) continue;
      const key = fileIdentityKey(file);
      const nth = (fileListSeen.get(key) ?? 0) + 1;

      fileListSeen.set(key, nth);
      if (nth <= (seenCounts.get(key) ?? 0)) continue;
      extracted.push(file);
    }
  }

  logPasteDebug("clipboard-images", "debug", "extracted clipboard images", {
    itemCount: items?.length ?? 0,
    fileCount: files?.length ?? 0,
    extractedCount: extracted.length,
  });

  return extracted;
}

/**
 * Determines whether a paste event should call `preventDefault()`.
 * Returns `false` when no images were extracted (plain-text paste stays untouched)
 * or when the clipboard carries substantial user prose alongside an image.
 * Returns `true` when images are pasted with empty text or only copied filenames
 * (single or multi-line, e.g. Finder/Explorer/browser "Copy Image").
 */
export function shouldPreventDefaultPaste(
  clipboardData: ClipboardDataLike | null | undefined,
  extractedFiles: readonly File[],
): boolean {
  if (extractedFiles.length === 0) return false;
  const plain = clipboardData?.getData?.("text/plain")?.trim() ?? "";

  if (plain.length === 0) return true;
  const extractedNames = new Set(
    extractedFiles
      .map((file) => file.name.trim().toLowerCase())
      .filter((name) => name.length > 0),
  );
  const lines = plain
    .split(/\r?\n/u)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line.length > 0);

  return lines.length > 0 && lines.every((line) => extractedNames.has(line));
}

function extensionForMime(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case "image/png":
      return ".png";
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    default:
      return "";
  }
}

function sanitizeBaseName(raw: string): string {
  return raw
    .trim()
    .replace(/[/\\]/g, "-")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 140);
}

function allocateUniqueFileName(
  rawName: string,
  mimeType: string,
  usedNames: Set<string>,
): string {
  const ext = extensionForMime(mimeType);
  const trimmedRaw = rawName.trim();
  const normalizedRaw = trimmedRaw.toLowerCase();

  const allocateFallback = (suffix: string): string => {
    for (let counter = 1; ; counter++) {
      const candidate = `pasted-image-${counter}${suffix}`;

      if (!usedNames.has(candidate.toLowerCase())) {
        usedNames.add(candidate.toLowerCase());

        return candidate;
      }
    }
  };

  if (GENERIC_CLIPBOARD_NAMES.has(normalizedRaw)) {
    return allocateFallback(ext || ".png");
  }

  // Split extension BEFORE sanitizing so non-ASCII stems (e.g. Cyrillic
  // "Снимок экрана.png") never collapse into ".png.png".
  const rawDot = trimmedRaw.lastIndexOf(".");
  const rawHasExt = rawDot > 0 && rawDot < trimmedRaw.length - 1;
  const rawStem = rawHasExt ? trimmedRaw.slice(0, rawDot) : trimmedRaw;
  const rawExt = rawHasExt ? trimmedRaw.slice(rawDot + 1) : "";
  const sanitizedStem = sanitizeBaseName(rawStem).replace(/^\.+/u, "");
  const sanitizedRawExt = sanitizeBaseName(rawExt).replace(/^\.+/u, "");
  const finalExt = ext || (sanitizedRawExt ? `.${sanitizedRawExt}` : "");

  if (!sanitizedStem) {
    return allocateFallback(finalExt || ".png");
  }

  const initial = `${sanitizedStem}${finalExt}`.slice(0, 160);

  if (!usedNames.has(initial.toLowerCase())) {
    usedNames.add(initial.toLowerCase());

    return initial;
  }

  for (let counter = 2; ; counter++) {
    const candidate = `${sanitizedStem.slice(0, 148)}-${counter}${finalExt}`.slice(
      0,
      160,
    );

    if (!usedNames.has(candidate.toLowerCase())) {
      usedNames.add(candidate.toLowerCase());

      return candidate;
    }
  }
}

async function defaultBrowserRasterizeToPng(file: File): Promise<File> {
  if (typeof document === "undefined") {
    throw new Error("Canvas rasterization requires a browser environment");
  }
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");

  if (!ctx) throw new Error("2D canvas context unavailable");

  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(file);

    try {
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      ctx.drawImage(bitmap, 0, 0);
    } finally {
      bitmap.close();
    }
  } else {
    const url = URL.createObjectURL(file);

    try {
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();

        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Image decode failed"));
        el.src = url;
      });

      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      ctx.drawImage(image, 0, 0);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((next) => {
      if (next) resolve(next);
      else reject(new Error("Canvas PNG encoding failed"));
    }, "image/png");
  });

  const nextName = file.name
    ? file.name.replace(/\.[^.]+$/, "") + ".png"
    : "image.png";

  return new File([blob], nextName, {
    type: "image/png",
    lastModified: file.lastModified || Date.now(),
  });
}

function renameFile(file: File, nextName: string, nextType: string): File {
  if (file.name === nextName && file.type === nextType) return file;

  return new File([file], nextName, {
    type: nextType,
    lastModified: file.lastModified || Date.now(),
  });
}

/**
 * Normalizes and validates pasted/picked/dropped files against surface bounds.
 * Converts convertible non-PNG/JPEG images (e.g. WebP) to PNG when the surface
 * restricts to PNG/JPEG, assigns collision-free safe filenames, and reports
 * typed per-file rejection reasons.
 */
export async function normalizePastedImageFiles(
  incoming: readonly File[],
  existingFileNames: readonly string[],
  options: NormalizePasteOptions,
): Promise<NormalizePasteResult> {
  const accepted: File[] = [];
  const rejected: RejectedPasteFile[] = [];
  const usedNames = new Set(existingFileNames.map((n) => n.toLowerCase()));
  const allowedSet = options.allowedMimeTypes
    ? new Set(options.allowedMimeTypes.map((m) => m.toLowerCase()))
    : null;
  const rasterize = options.rasterizeToPng ?? defaultBrowserRasterizeToPng;
  let currentCount = options.existingCount ?? existingFileNames.length;
  let currentBytes = options.existingTotalBytes ?? 0;

  for (const original of incoming) {
    let candidate = original;
    const lowerMime = (candidate.type || "").toLowerCase();
    const displayName = candidate.name || "attachment";

    if (allowedSet && !allowedSet.has(lowerMime)) {
      if (
        allowedSet.has("image/png") &&
        CONVERTIBLE_IMAGE_MIMES.has(lowerMime)
      ) {
        if (currentCount + 1 > options.maxFiles) {
          logPasteDebug(
            "clipboard-images",
            "warn",
            "file exceeds max file count",
            {
              reason: "too_many_files",
              byteSize: candidate.size,
              mimeType: lowerMime,
            },
          );
          rejected.push({ fileName: displayName, reason: "too_many_files" });
          continue;
        }
        if (candidate.size === 0) {
          rejected.push({ fileName: displayName, reason: "conversion_failed" });
          continue;
        }
        try {
          candidate = await rasterize(candidate);
        } catch {
          logPasteDebug("clipboard-images", "warn", "image conversion failed", {
            reason: "conversion_failed",
            byteSize: original.size,
            mimeType: lowerMime,
          });
          rejected.push({
            fileName: displayName,
            reason: "conversion_failed",
          });
          continue;
        }
      } else {
        logPasteDebug("clipboard-images", "warn", "unsupported file type", {
          reason: "unsupported_type",
          byteSize: original.size,
          mimeType: lowerMime,
        });
        rejected.push({ fileName: displayName, reason: "unsupported_type" });
        continue;
      }
    }

    if (candidate.size === 0 && (allowedSet !== null || lowerMime.startsWith("image/"))) {
      rejected.push({ fileName: displayName, reason: "conversion_failed" });
      continue;
    }

    if (candidate.size > options.maxFileBytes) {
      logPasteDebug("clipboard-images", "warn", "file exceeds per-file limit", {
        reason: "file_too_large",
        byteSize: candidate.size,
        mimeType: candidate.type,
      });
      rejected.push({ fileName: displayName, reason: "file_too_large" });
      continue;
    }

    if (currentCount + 1 > options.maxFiles) {
      logPasteDebug("clipboard-images", "warn", "file exceeds max file count", {
        reason: "too_many_files",
        byteSize: candidate.size,
        mimeType: candidate.type,
      });
      rejected.push({ fileName: displayName, reason: "too_many_files" });
      continue;
    }

    if (currentBytes + candidate.size > options.maxTotalBytes) {
      logPasteDebug(
        "clipboard-images",
        "warn",
        "file exceeds aggregate byte limit",
        {
          reason: "total_too_large",
          byteSize: candidate.size,
          mimeType: candidate.type,
        },
      );
      rejected.push({ fileName: displayName, reason: "total_too_large" });
      continue;
    }

    const effectiveType = candidate.type || "application/octet-stream";
    const uniqueName = allocateUniqueFileName(
      candidate.name,
      effectiveType,
      usedNames,
    );
    const normalized = renameFile(candidate, uniqueName, effectiveType);

    accepted.push(normalized);
    currentCount += 1;
    currentBytes += normalized.size;
  }

  logPasteDebug("clipboard-images", "debug", "normalized pasted files", {
    incomingCount: incoming.length,
    acceptedCount: accepted.length,
    rejectedCount: rejected.length,
    totalBytes: currentBytes,
  });

  return { accepted, rejected };
}

export type ByteUnits = Readonly<{ b: string; kb: string; mb: string }>;

const DEFAULT_BYTE_UNITS: ByteUnits = { b: "B", kb: "KB", mb: "MB" };

export function formatAttachmentBytes(
  bytes: number,
  units: ByteUnits = DEFAULT_BYTE_UNITS,
): string {
  if (bytes < 1024) return `${bytes} ${units.b}`;
  const kib = bytes / 1024;

  if (kib < 1024) return `${kib.toFixed(kib >= 10 ? 0 : 1)} ${units.kb}`;
  const mib = kib / 1024;

  return `${mib.toFixed(mib >= 10 ? 0 : 1)} ${units.mb}`;
}

export function filesFingerprint(files: readonly File[]): string {
  if (files.length === 0) return "";

  return files
    .map((file) => `${file.name}:${file.size}:${file.lastModified}:${file.type}`)
    .join("|");
}
