import type { AddressInfo } from "node:net";

import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";

import { exportJWK, generateKeyPair, SignJWT } from "jose";

const BACKCHANNEL_LOGOUT_EVENT =
  "http://schemas.openid.net/event/backchannel-logout";

export interface MockOidcPersona {
  sub: string;
  email: string;
  emailVerified?: boolean;
  name: string;
  preferredUsername?: string;
  roles: string[];
  groups?: string[];
}

export interface RecordedLogoutRequest {
  clientId: string | null;
  idTokenHint: string | null;
  postLogoutRedirectUri: string | null;
}

interface IssuedAuthCode {
  persona: MockOidcPersona;
  nonce: string;
  redirectUri: string;
  sid: string;
  codeChallenge: string;
  codeChallengeMethod: string;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];

    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export interface StartedMockOidcIdp {
  issuer: string;
  clientId: string;
  clientSecret: string;
  setPersona(persona: MockOidcPersona): void;
  getLastSid(): string | null;
  getLogoutRequests(): RecordedLogoutRequest[];
  clearLogoutRequests(): void;
  sendBackchannelLogout(
    endpointUrl: string,
    target: { sub?: string; sid?: string },
  ): Promise<{ status: number; cacheControl: string | null }>;
  stop(): Promise<void>;
}

export async function startMockOidcIdp(
  initialPersona: MockOidcPersona,
  options: { clientId?: string; clientSecret?: string } = {},
): Promise<StartedMockOidcIdp> {
  const clientId = options.clientId ?? "maister-e2e-client";
  const clientSecret = options.clientSecret ?? "e2e-super-secret-oidc-value";
  const kid = "e2e-rs256-kid-1";

  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const publicJwk = await exportJWK(publicKey);

  publicJwk.kid = kid;
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";

  let currentPersona: MockOidcPersona = initialPersona;
  let lastSid: string | null = null;
  const authCodes = new Map<string, IssuedAuthCode>();
  const accessTokens = new Map<string, IssuedAuthCode>();
  const logoutRequests: RecordedLogoutRequest[] = [];
  let issuer = "";

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", issuer || "http://127.0.0.1");

    if (
      req.method === "GET" &&
      url.pathname === "/.well-known/openid-configuration"
    ) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          userinfo_endpoint: `${issuer}/userinfo`,
          jwks_uri: `${issuer}/jwks`,
          end_session_endpoint: `${issuer}/logout`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          code_challenge_methods_supported: ["S256"],
        }),
      );

      return;
    }

    if (req.method === "GET" && url.pathname === "/jwks") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [publicJwk] }));

      return;
    }

    if (req.method === "GET" && url.pathname === "/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri");
      const reqClientId = url.searchParams.get("client_id");
      const state = url.searchParams.get("state");
      const nonce = url.searchParams.get("nonce");
      const codeChallenge = url.searchParams.get("code_challenge");
      const codeChallengeMethod = url.searchParams.get("code_challenge_method");

      if (
        !redirectUri ||
        reqClientId !== clientId ||
        !state ||
        !nonce ||
        !codeChallenge ||
        codeChallengeMethod !== "S256"
      ) {
        res.writeHead(400);
        res.end("missing or invalid required OIDC authorize parameters");

        return;
      }

      const code = `code-${randomUUID()}`;
      const sid = `sid-${randomUUID()}`;

      lastSid = sid;
      authCodes.set(code, {
        persona: currentPersona,
        nonce,
        redirectUri,
        sid,
        codeChallenge,
        codeChallengeMethod,
      });

      const target = new URL(redirectUri);

      target.searchParams.set("code", code);
      target.searchParams.set("state", state);

      res.writeHead(302, { location: target.toString() });
      res.end();

      return;
    }

    if (req.method === "POST" && url.pathname === "/token") {
      const body = await readBody(req);
      const params = new URLSearchParams(body);
      const code = params.get("code") ?? "";
      const tokenRedirectUri = params.get("redirect_uri") ?? "";
      const codeVerifier = params.get("code_verifier") ?? "";

      // Validate client credentials (HTTP Basic or form-post client_secret_post)
      let authedClientId = params.get("client_id");
      let authedClientSecret = params.get("client_secret");
      const authHeader = req.headers.authorization;

      if (authHeader?.startsWith("Basic ")) {
        const decoded = Buffer.from(
          authHeader.slice("Basic ".length),
          "base64",
        ).toString("utf8");
        const colon = decoded.indexOf(":");

        if (colon !== -1) {
          authedClientId = decodeURIComponent(decoded.slice(0, colon));
          authedClientSecret = decodeURIComponent(decoded.slice(colon + 1));
        }
      }

      if (authedClientId !== clientId || authedClientSecret !== clientSecret) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_client" }));

        return;
      }

      const issued = authCodes.get(code);

      if (!issued) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "invalid_grant",
            error_description: "unknown authorization code",
          }),
        );

        return;
      }

      if (tokenRedirectUri !== issued.redirectUri) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "invalid_grant",
            error_description: `redirect_uri mismatch: got=${tokenRedirectUri} expected=${issued.redirectUri}`,
          }),
        );

        return;
      }

      const computed = createHash("sha256")
        .update(codeVerifier)
        .digest("base64url");

      if (!codeVerifier || computed !== issued.codeChallenge) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "invalid_grant",
            error_description: `pkce code_verifier mismatch: hasVerifier=${Boolean(codeVerifier)}`,
          }),
        );

        return;
      }

      authCodes.delete(code);
      const accessToken = `at-${randomUUID()}`;

      accessTokens.set(accessToken, issued);

      const now = Math.floor(Date.now() / 1000);
      const idToken = await new SignJWT({
        sub: issued.persona.sub,
        email: issued.persona.email,
        email_verified: issued.persona.emailVerified ?? true,
        name: issued.persona.name,
        preferred_username:
          issued.persona.preferredUsername ??
          issued.persona.email.split("@")[0],
        sid: issued.sid,
        realm_access: { roles: issued.persona.roles },
        groups: issued.persona.groups ?? [],
        ...(issued.nonce ? { nonce: issued.nonce } : {}),
      })
        .setProtectedHeader({ alg: "RS256", kid, typ: "JWT" })
        .setIssuer(issuer)
        .setAudience(clientId)
        .setIssuedAt(now)
        .setExpirationTime(now + 3600)
        .sign(privateKey);

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: accessToken,
          id_token: idToken,
          token_type: "Bearer",
          expires_in: 3600,
        }),
      );

      return;
    }

    if (req.method === "GET" && url.pathname === "/userinfo") {
      const authHeader = req.headers.authorization ?? "";
      const token = authHeader.replace(/^Bearer\s+/i, "").trim();
      const issued = accessTokens.get(token);

      if (!issued) {
        res.writeHead(401);
        res.end();

        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          sub: issued.persona.sub,
          email: issued.persona.email,
          email_verified: issued.persona.emailVerified ?? true,
          name: issued.persona.name,
          preferred_username:
            issued.persona.preferredUsername ??
            issued.persona.email.split("@")[0],
          realm_access: { roles: issued.persona.roles },
          groups: issued.persona.groups ?? [],
        }),
      );

      return;
    }

    if (req.method === "GET" && url.pathname === "/logout") {
      const postLogoutRedirectUri = url.searchParams.get(
        "post_logout_redirect_uri",
      );

      logoutRequests.push({
        clientId: url.searchParams.get("client_id"),
        idTokenHint: url.searchParams.get("id_token_hint"),
        postLogoutRedirectUri,
      });

      if (postLogoutRedirectUri) {
        res.writeHead(302, { location: postLogoutRedirectUri });
        res.end();

        return;
      }

      res.writeHead(200, { "content-type": "text/plain" });
      res.end("logged out");

      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;

  issuer = `http://127.0.0.1:${addr.port}`;

  return {
    issuer,
    clientId,
    clientSecret,
    setPersona(persona: MockOidcPersona) {
      currentPersona = persona;
    },
    getLastSid() {
      return lastSid;
    },
    getLogoutRequests() {
      return [...logoutRequests];
    },
    clearLogoutRequests() {
      logoutRequests.length = 0;
    },
    async sendBackchannelLogout(endpointUrl, target) {
      const now = Math.floor(Date.now() / 1000);
      const logoutToken = await new SignJWT({
        jti: `bcl-${randomUUID()}`,
        events: { [BACKCHANNEL_LOGOUT_EVENT]: {} },
        ...(target.sub ? { sub: target.sub } : {}),
        ...(target.sid ? { sid: target.sid } : {}),
      })
        .setProtectedHeader({ alg: "RS256", kid, typ: "logout+jwt" })
        .setIssuer(issuer)
        .setAudience(clientId)
        .setIssuedAt(now)
        .setExpirationTime(now + 120)
        .sign(privateKey);

      const res = await fetch(endpointUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `logout_token=${encodeURIComponent(logoutToken)}`,
      });

      return {
        status: res.status,
        cacheControl: res.headers.get("cache-control"),
      };
    },
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
