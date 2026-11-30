import type { ProductWorkspaceMode } from "./preferences";

const engineeringProject = /^\/projects\/(?!new$)([^/]+)$/;
const productProject = /^\/product\/projects\/([^/]+)(?:\/requests\/[^/]+)?$/;
const engineeringSpace = /^\/spaces\/([^/]+)$/;
const productSpace = /^\/product\/spaces\/([^/]+)$/;
const productDiscussion = /^\/product\/discussions\/([^/]+)$/;
const productInitiative = /^\/product\/initiatives\/([^/]+)$/;
const uuidRegex =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function workspacePresentation(
  pathname: string,
  preference: ProductWorkspaceMode,
): ProductWorkspaceMode {
  if (
    pathname === "/product" ||
    productProject.test(pathname) ||
    productSpace.test(pathname) ||
    productDiscussion.test(pathname) ||
    productInitiative.test(pathname)
  ) {
    return "product";
  }
  if (engineeringProject.test(pathname) || engineeringSpace.test(pathname)) {
    return "engineering";
  }

  // Read-only shares and unsent drafts stay in place when the preference changes.
  return preference;
}

export function workspaceModeDestination(
  pathname: string,
  mode: ProductWorkspaceMode,
): string | null {
  if (pathname === "/" || pathname === "/projects" || pathname === "/product") {
    return mode === "product" ? "/product" : "/";
  }

  const space = engineeringSpace.exec(pathname) ?? productSpace.exec(pathname);

  if (space) {
    return mode === "product"
      ? `/product/spaces/${space[1]}`
      : `/spaces/${space[1]}`;
  }

  const project =
    engineeringProject.exec(pathname) ?? productProject.exec(pathname);

  if (project) {
    if (mode === "product" && productProject.test(pathname)) return pathname;

    return mode === "product"
      ? `/product/projects/${project[1]}`
      : `/projects/${project[1]}`;
  }

  return null;
}

export function parseSpaceOriginParam(
  raw: string | string[] | undefined,
): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;

  if (typeof value !== "string") return null;
  const trimmed = value.trim();

  return uuidRegex.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function productProjectHref(
  slug: string,
  fromSpaceId?: string | null,
): string {
  const validOrigin = parseSpaceOriginParam(fromSpaceId ?? undefined);

  return validOrigin
    ? `/product/projects/${slug}?fromSpace=${validOrigin}`
    : `/product/projects/${slug}`;
}

export interface SpaceNavOrigin {
  id: string;
  slug: string;
  name: string;
}

export type SpaceBackNavigationResult<
  T extends SpaceNavOrigin = SpaceNavOrigin,
> =
  | { kind: "direct"; space: T }
  | { kind: "chooser"; spaces: readonly T[] }
  | { kind: "none" };

export function resolveSpaceBackNavigation<T extends SpaceNavOrigin>(
  visibleSpaces: readonly T[],
  fromSpaceId?: string | null,
): SpaceBackNavigationResult<T> {
  if (visibleSpaces.length === 0) {
    return { kind: "none" };
  }

  const normalizedOrigin = parseSpaceOriginParam(fromSpaceId ?? undefined);

  if (normalizedOrigin) {
    const match = visibleSpaces.find(
      (space) => space.id.toLowerCase() === normalizedOrigin,
    );

    if (match) {
      return { kind: "direct", space: match };
    }
  }

  if (visibleSpaces.length === 1) {
    return { kind: "direct", space: visibleSpaces[0] };
  }

  return { kind: "chooser", spaces: visibleSpaces };
}
