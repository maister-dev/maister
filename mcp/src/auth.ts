export type AuthContext =
  | { transport: "http"; inboundAuthorization?: string }
  | {
      transport: "stdio";
      env: { MAISTER_PROJECT_TOKEN?: string; MAISTER_ACCESS_TOKEN?: string };
    };

export function resolveAuthHeader(ctx: AuthContext): string | null {
  if (ctx.transport === "http") {
    return ctx.inboundAuthorization?.length ? ctx.inboundAuthorization : null;
  }
  // stdio
  const token = ctx.env.MAISTER_PROJECT_TOKEN?.length
    ? ctx.env.MAISTER_PROJECT_TOKEN
    : ctx.env.MAISTER_ACCESS_TOKEN;

  return token?.length ? `Bearer ${token}` : null;
}

/** Node's headersDistinct preserves repeated Authorization fields. */
export function httpAuthContext(
  raw: string | readonly string[] | undefined,
): Extract<AuthContext, { transport: "http" }> {
  const value = typeof raw === "string" ? raw : raw?.length === 1 ? raw[0] : undefined;
  return value && /^Bearer +[a-z0-9._~+/-]+=*$/i.test(value)
    ? { transport: "http", inboundAuthorization: value }
    : { transport: "http" };
}
