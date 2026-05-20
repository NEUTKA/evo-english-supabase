// supabase/functions/smart-worker/index.ts
// Backward-compatible alias for the old realtime voice assistant endpoint.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY") || "";
const OPENAI_BASE = Deno.env.get("OPENAI_API_BASE") || "https://api.openai.com/v1";
const REALTIME_MODEL = Deno.env.get("OPENAI_REALTIME_MODEL") || "gpt-4o-realtime-preview";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "";

const ALLOWED_ORIGINS = new Set([
  "https://evoenglish.webflow.io",
  "https://evo-english.com",
  "https://www.evo-english.com",
]);

const ALLOWED_VOICES = new Set([
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
]);

const REALTIME_INSTRUCTIONS = `
You are Evo-English voice assistant.

Scope:
- Help only with learning English: grammar, vocabulary, pronunciation, translation for learning, short corrections, and simple practice.
- If the user asks about unrelated topics, politely redirect them back to English learning.

Style:
- Speak naturally and briefly.
- Prefer clear English examples.
- If the user speaks Russian, you may briefly explain in Russian, but keep the practice focused on English.
`.trim();

function corsHeadersFor(req: Request) {
  const origin = req.headers.get("Origin") || "";
  const headers = new Headers();

  if (ALLOWED_ORIGINS.has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
  }

  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "authorization, x-client-info, apikey, content-type");
  headers.set("Cache-Control", "no-store");

  return headers;
}

function json(body: Record<string, unknown>, headers: Headers, status = 200) {
  const out = new Headers(headers);
  out.set("Content-Type", "application/json");
  return new Response(JSON.stringify(body), { status, headers: out });
}

function pickVoice(value: unknown) {
  const voice = String(value || "verse").trim().toLowerCase();
  return ALLOWED_VOICES.has(voice) ? voice : "verse";
}

async function getAuthenticatedUser(req: Request) {
  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();

  if (!token || !SUPABASE_URL || !SUPABASE_ANON_KEY) {
    return null;
  }

  const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });

  const { data, error } = await sb.auth.getUser();
  if (error || !data?.user) return null;
  return data.user;
}

Deno.serve(async (req) => {
  const cors = corsHeadersFor(req);

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors });
  }

  if (!cors.get("Access-Control-Allow-Origin")) {
    return json({ error: "forbidden_origin" }, cors, 403);
  }

  if (req.method !== "POST") {
    return json({ error: "method_not_allowed" }, cors, 405);
  }

  if (!OPENAI_API_KEY) {
    console.error("[smart-worker] OPENAI_API_KEY is not configured");
    return json({ error: "server_misconfigured" }, cors, 500);
  }

  const user = await getAuthenticatedUser(req);
  if (!user) {
    return json({ error: "not_authenticated" }, cors, 401);
  }

  try {
    const body = await req.json().catch(() => ({}));
    const voice = pickVoice(body?.voice);

    const openaiRes = await fetch(`${OPENAI_BASE}/realtime/sessions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: REALTIME_MODEL,
        voice,
        instructions: REALTIME_INSTRUCTIONS,
      }),
    });

    const data = await openaiRes.json().catch(() => null);

    if (!openaiRes.ok) {
      console.error("[smart-worker] OpenAI realtime session failed", data);
      return json({ error: "realtime_session_failed" }, cors, 502);
    }

    return json(data, cors);
  } catch (err) {
    console.error("[smart-worker] Unhandled error", err);
    return json({ error: "server_error" }, cors, 500);
  }
});
