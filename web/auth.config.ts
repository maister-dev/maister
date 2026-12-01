import type { NextAuthConfig } from "next-auth";
import type { GlobalRole } from "@/lib/db/schema";

import { sanitizeRelativeRedirect } from "@/lib/auth/safe-redirect";

const THIRTY_DAYS_SECONDS = 60 * 60 * 24 * 30;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Edge-safe Auth.js config shared by the Node `auth.ts` (which adds the
 * runtime providers and DB-refreshing JWT callback) and the request `proxy.ts`.
 * Contains no DB/bcrypt/Node imports so it can run in the proxy runtime.
 */
export const authConfig = {
  trustHost: true,
  pages: {
    signIn: "/login",
  },
  session: {
    strategy: "jwt",
    maxAge: THIRTY_DAYS_SECONDS,
  },
  providers: [],
  callbacks: {
    redirect({ url, baseUrl }) {
      if (url.startsWith("/")) {
        return `${baseUrl}${sanitizeRelativeRedirect(url)}`;
      }

      try {
        const target = new URL(url);
        const base = new URL(baseUrl);

        if (target.origin === base.origin) {
          return url;
        }

        // Next.js 16 NextRequest normalizes 127.0.0.1/[::1] to localhost; preserve
        // the browser's loopback hostname on matching scheme+port so session
        // cookies set on 127.0.0.1 are not lost across the callback redirect.
        if (
          target.protocol === base.protocol &&
          target.port === base.port &&
          LOOPBACK_HOSTS.has(target.hostname) &&
          LOOPBACK_HOSTS.has(base.hostname)
        ) {
          return url;
        }
      } catch {
        // Fall through to baseUrl for malformed targets.
      }

      return baseUrl;
    },
    // Edge-safe JWT callback (no DB). Seeds claims from `user` at sign-in.
    // The Node `auth.ts` overrides this with a DB-refreshing + OIDC revocation
    // variant so role, status, and revocations stay authoritative on every request.
    jwt({ token, user }) {
      if (user) {
        const u = user as {
          id?: string;
          role?: GlobalRole;
          mustChangePassword?: boolean;
          authProvider?: string;
          oidcSub?: string;
          oidcSid?: string;
          sessionIssuedAtMs?: number;
        };

        token.id = u.id;
        token.role = u.role ?? "member";
        token.mustChangePassword = u.mustChangePassword ?? false;
        token.authProvider = u.authProvider ?? "credentials";
        token.oidcSub = u.oidcSub;
        token.oidcSid = u.oidcSid;
        token.sessionIssuedAtMs = u.sessionIssuedAtMs ?? Date.now();
      }

      return token;
    },
    session({ session, token }) {
      if (session.user) {
        session.user.id = (token.id as string) ?? session.user.id;
        session.user.role = (token.role as GlobalRole) ?? "member";
        session.user.mustChangePassword = Boolean(token.mustChangePassword);
        session.user.authProvider =
          typeof token.authProvider === "string"
            ? token.authProvider
            : "credentials";
        if (typeof token.oidcSub === "string") {
          session.user.oidcSub = token.oidcSub;
        }
        if (typeof token.oidcSid === "string") {
          session.user.oidcSid = token.oidcSid;
        }
        if (typeof token.sessionIssuedAtMs === "number") {
          session.user.sessionIssuedAtMs = token.sessionIssuedAtMs;
        }
      }

      return session;
    },
  },
} satisfies NextAuthConfig;

export default authConfig;
