import { randomBytes } from "node:crypto";

import { configuredOrigin } from "@/lib/execution-host/enrollment/instance";

const publicReference = /^[A-Za-z0-9_-]{43}$/u;

export function GET(request: Request): Response {
  const url = new URL(request.url);
  const launch = url.searchParams.get("launch");
  const scriptNonce = randomBytes(18).toString("base64url");
  const headers = {
    "Cache-Control": "private, no-store",
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${scriptNonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
    "Referrer-Policy": "origin",
    "X-Content-Type-Options": "nosniff",
  };

  if (
    !launch ||
    !publicReference.test(launch) ||
    url.search !== `?launch=${launch}`
  ) {
    return new Response(
      "<!doctype html><title>MAIster</title><a href='/connect-computer'>Connect computer</a>",
      { status: 400, headers },
    );
  }
  const origin = configuredOrigin();

  if (request.headers.get("sec-fetch-dest") !== "document")
    return new Response(null, { status: 403, headers });
  const script = `fetch("/api/host-authorization/candidate",{method:"POST",redirect:"error",
    headers:{"content-type":"application/json","x-maister-host-auth":"1"},
    body:JSON.stringify({publicLaunchRef:${JSON.stringify(launch)}})}).then(async (response)=>{
      if(!response.ok)return;
      const data=await response.json();
      if(Number.isInteger(data.loopbackPort)&&data.loopbackPort>=1024&&data.loopbackPort<=65535&&
        typeof data.publicChallenge==="string"&&/^[A-Za-z0-9_-]{43}$/.test(data.publicChallenge))
        location.replace("http://127.0.0.1:"+data.loopbackPort+"/return?candidate="+data.publicChallenge);
    }).catch(()=>{});`;

  return new Response(
    `<!doctype html><html lang="en"><title>MAIster</title><a href="${origin}/connect-computer">Connect computer / Подключить компьютер</a><script nonce="${scriptNonce}">${script}</script>`,
    { headers },
  );
}
