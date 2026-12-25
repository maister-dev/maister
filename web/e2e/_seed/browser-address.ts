export function browserPort(
  name:
    | "E2E_LIBRARIAN_WEB_PORT"
    | "E2E_LIBRARIAN_WEB_CONTROL_PORT"
    | "E2E_LIBRARIAN_SUPERVISOR_PORT"
    | "E2E_LIBRARIAN_SUPERVISOR_CONTROL_PORT"
    | "E2E_LIVE_WEB_PORT"
    | "MAISTER_SUPERVISOR_PORT"
    | "E2E_PORT"
    | "E2E_SUPERVISOR_PORT"
    | "E2E_AB_WEB_PORT"
    | "E2E_AB_SUPERVISOR_PORT"
    | "PORT",
  value: string | undefined,
): number {
  const port = Number(value);

  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new RangeError(`${name} must be an integer from 1 to 65535`);

  return port;
}

export function browserBaseURL(baseURL: string | undefined): string {
  if (!baseURL) throw new Error("Browser scenario requires Playwright baseURL");

  return baseURL;
}
