import type { ProductWorkspaceMode } from "./preferences";

export function workspaceModeDestination(
  pathname: string,
  mode: ProductWorkspaceMode,
): string | null {
  if (pathname === "/" || pathname === "/projects" || pathname === "/product") {
    return mode === "product" ? "/product" : "/";
  }

  const project = /^\/(?:product\/)?projects\/([^/]+)$/.exec(pathname);
  if (project && project[1] !== "new") {
    return mode === "product"
      ? `/product/projects/${project[1]}`
      : `/projects/${project[1]}`;
  }

  return null;
}
