export type RasterMediaType = "image/png" | "image/jpeg";
export type DelimitedMediaType = "text/csv" | "text/tab-separated-values";
export type PassiveMediaType =
  RasterMediaType | DelimitedMediaType | "text/plain" | "application/json" | "text/html";

export const SCRATCH_UPLOAD_PREFIX = "scratch-upload-";

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;
const JPEG_SIGNATURE = [255, 216, 255] as const;

/** Identify raster signatures without trusting a filename or a declared media type. */
export function sniffRasterMediaType(bytes: Uint8Array): RasterMediaType | null {
  if (PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) return "image/png";
  if (JPEG_SIGNATURE.every((byte, index) => bytes[index] === byte)) return "image/jpeg";

  return null;
}

/** A filename selects the validator that the server applies before any preview bytes are returned. */
export function passiveMediaTypeForPath(path: string): PassiveMediaType | null {
  switch (path.split(".").at(-1)?.toLowerCase()) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "html":
    case "htm":
      return "text/html";
    case "json":
      return "application/json";
    case "csv":
      return "text/csv";
    case "tsv":
      return "text/tab-separated-values";
    case "txt":
    case "md":
    case "log":
      return "text/plain";
    default:
      return null;
  }
}

export function isDelimitedMediaType(value: string): value is DelimitedMediaType {
  return value === "text/csv" || value === "text/tab-separated-values";
}

export function isPdfReviewCandidate(name: string): boolean {
  return /\.pdf$/iu.test(name);
}
