import { randomBytes } from "node:crypto";

import { configuredOrigin } from "@/lib/execution-host/enrollment/instance";
import { isMaisterError } from "@/lib/errors";

const publicReference = /^[A-Za-z0-9_-]{43}$/u;

function renderFallback(nonce: string, script = ""): string {
  return `<!doctype html><html lang="en"><title>MAIster</title>
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <style nonce="${nonce}">body{font:1rem system-ui;margin:3rem auto;padding:0 1rem;max-width:36rem;line-height:1.5;color-scheme:light dark}</style>
    <main><h1>Connect computer</h1>
    <p>If your browser does not continue automatically, enter the code shown in your terminal.</p>
    <p lang="ru">Если браузер не продолжил подключение автоматически, введите код из терминала.</p>
    <a href="/connect-computer">Enter code / Ввести код</a></main>
    ${script ? `<script nonce="${nonce}">${script}</script>` : ""}</html>`;
}

export function GET(request: Request): Response {
  const url = new URL(request.url);
  const launch = url.searchParams.get("launch");
  const scriptNonce = randomBytes(18).toString("base64url");
  const headers = {
    "Cache-Control": "private, no-store",
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${scriptNonce}'; style-src 'nonce-${scriptNonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
    "Referrer-Policy": "origin",
    "X-Content-Type-Options": "nosniff",
  };

  if (
    !launch ||
    !publicReference.test(launch) ||
    url.search !== `?launch=${launch}`
  ) {
    return new Response(renderFallback(scriptNonce), { status: 400, headers });
  }
  let origin: string;
  try {
    origin = configuredOrigin();
  } catch (error) {
    if (
      !isMaisterError(error) ||
      error.details?.reason !== "instance_origin_invalid"
    )
      throw error;
    return new Response(renderFallback(scriptNonce), { status: 503, headers });
  }

  if (
    (request.headers.get("host") ?? url.host) !== new URL(origin).host ||
    request.headers.get("sec-fetch-dest") !== "document" ||
    request.headers.has("sec-purpose") ||
    request.headers.has("purpose")
  )
    return new Response(renderFallback(scriptNonce), { status: 403, headers });
  const script = `fetch("/api/host-authorization/candidate",{method:"POST",redirect:"error",
    headers:{"content-type":"application/json","x-maister-host-auth":"1"},
    body:JSON.stringify({publicLaunchRef:${JSON.stringify(launch)}})}).then(async (response)=>{
      if(!response.ok)return;
      const data=await response.json();
      if(Number.isInteger(data.loopbackPort)&&data.loopbackPort>=1024&&data.loopbackPort<=65535&&
        typeof data.publicChallenge==="string"&&/^[A-Za-z0-9_-]{43}$/.test(data.publicChallenge))
        location.replace("http://127.0.0.1:"+data.loopbackPort+"/return?candidate="+data.publicChallenge);
    }).catch(()=>{});`;

  return new Response(renderFallback(scriptNonce, script), { headers });
}
