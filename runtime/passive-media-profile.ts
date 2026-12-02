export type RasterMediaType = "image/png" | "image/jpeg";
export type PassiveMediaType =
  RasterMediaType | "text/plain" | "application/json" | "text/html";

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
    case "txt":
    case "md":
    case "log":
      return "text/plain";
    default:
      return null;
  }
}
