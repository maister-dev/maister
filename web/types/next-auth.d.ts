import type { DefaultSession } from "next-auth";
import type { GlobalRole } from "@/lib/db/schema";

declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      role: GlobalRole;
      mustChangePassword: boolean;
      authProvider?: string;
      oidcSub?: string;
      oidcSid?: string;
      oidcLogoutHintId?: string;
      sessionIssuedAtMs?: number;
    } & DefaultSession["user"];
  }

  interface User {
    role?: GlobalRole;
    mustChangePassword?: boolean;
    authProvider?: string;
    oidcSub?: string;
    oidcSid?: string;
    oidcLogoutHintId?: string;
    sessionIssuedAtMs?: number;
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    id?: string;
    role?: GlobalRole;
    mustChangePassword?: boolean;
    authProvider?: string;
    oidcSub?: string;
    oidcSid?: string;
    oidcLogoutHintId?: string;
    sessionIssuedAtMs?: number;
  }
}
