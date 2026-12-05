import { footer } from "./footer.ts";
import { coach } from "./coach.ts";

const allowed = new Set(["https://evoenglish.webflow.io"]);

Deno.serve((req) => {
  const origin = req.headers.get("Origin") || "";
  if (!allowed.has(origin)) return new Response(null, { status: 403 });
  const headers = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "authorization, apikey",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Vary": "Origin",
  };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "GET") return new Response(null, { status: 405, headers });
  const params = new URL(req.url).searchParams;
  const asset = params.get("asset");
  if (asset !== "footer" && asset !== "coach") return new Response(null, { status: 404, headers });
  return new Response(asset === "footer" ? footer : coach, { headers: {
    ...headers,
    "Content-Type": "application/javascript; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  }});
});
