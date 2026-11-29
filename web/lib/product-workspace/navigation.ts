import type { ProductWorkspaceMode } from "./preferences";

const engineeringProject = /^\/projects\/(?!new$)([^/]+)$/;
const productProject = /^\/product\/projects\/([^/]+)(?:\/requests\/[^/]+)?$/;

export function workspacePresentation(
  pathname: string,
  preference: ProductWorkspaceMode,
): ProductWorkspaceMode {
  if (pathname === "/product" || productProject.test(pathname))
    return "product";
  if (engineeringProject.test(pathname)) return "engineering";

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
