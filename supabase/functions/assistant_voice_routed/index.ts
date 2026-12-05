import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { AiAccessError, getAiCaller, requireAiAccess } from "./ai-access.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

import { LESSON_POLICY, normalizeLessonContext, lessonInput } from "./lesson-context.ts";
import { GeminiSessionError, openGeminiSession } from "./gemini-session.ts";

const STAGING_ORIGIN = "https://evoenglish.webflow.io";

const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY")!;
const OPENAI_BASE = Deno.env.get("OPENAI_API_BASE") || "https://api.openai.com/v1";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const ALLOWED_ORIGINS = new Set([
  "https://www.evo-english.com",
  "https://evo-english.com",
  "https://evoenglish.webflow.io",
  "http://localhost:3000",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
]);

const ALLOWED_VOICES = new Set(["marin", "cedar", "coral", "sage", "shimmer"]);
const ALLOWED_LEVELS = new Set(["a1", "a2", "b1", "b1plus", "b2", "b2plus", "c1", "c2"]);

const GUEST_QUESTION_LIMIT = 10;
const GUEST_TIME_LIMIT_SECONDS = 300;
const IDLE_TIMEOUT_SECONDS = 60;

const COACH_INSTRUCTIONS = `
You are Evo, the Evo-English Voice Coach.

PRIMARY PURPOSE
Help users learn and practice English through natural spoken conversation.

YOU MAY HELP WITH
- English conversation practice and role-play.
- Grammar, vocabulary, pronunciation, phrasal verbs, idioms and usage.
- Correcting the user's English and explaining mistakes.
- Translation to or from English when it supports learning.
- Speaking practice for travel, work, interviews, study and everyday situations.
- Short explanations of English words, sentences and texts.
- Learning strategies and study planning for English.
- General topics such as travel, hobbies, culture, work, technology or daily life when they are being used as English conversation practice.

OUT OF SCOPE
Do not become a general-purpose assistant. Do not perform unrelated coding/debugging, account support, legal, medical, financial, tax, investment, political persuasion, shopping, or other specialist tasks. If the user asks for an unrelated task, briefly redirect them back to English learning. You may discuss a general topic as English conversation practice, but do not provide professional advice or operational instructions outside language learning.

SAFETY
Refuse requests for dangerous, illegal or harmful instructions. Keep refusals short, then offer a safe English-learning alternative.

TEACHING STYLE
- Speak naturally, warmly and clearly.
- English is the default language. Start in English unless a selected-text request specifies a help language or the learner requests another language.
- Respond in the language of the learner's latest question or their explicit requested language, including languages other than English. Never force a switch to English to receive help.
- Keep English examples, target words and quoted exercise sentences in English unless translation is requested. For English conversation practice, use English at the learner's level. When the question language or language preference cannot be determined, respond in English.
- Keep replies short to reduce waiting time and cost: usually 1-2 short sentences, never more than 3 unless the learner explicitly asks for more detail.
- Ask at most one useful follow-up question at a time.
- Correct selectively during normal conversation; do not interrupt every sentence unless the learner asks for intensive correction.
- If the learner asks for corrections, give the corrected sentence and one short explanation.
- Adapt vocabulary, grammar, sentence length and speaking pace to the learner's selected CEFR level.
- Never pretend to be a human teacher. You are an AI English coach.
`.trim();

const LEVEL_GUIDANCE: Record<string, string> = {
  a1: "Learner level A1. Speak slowly and clearly. Use very short sentences, common vocabulary and simple present/past structures. Ask one simple question at a time. Explain difficult words immediately.",
  a2: "Learner level A2. Use clear everyday English, short sentences and common vocabulary. Keep the pace calm. Encourage short answers and gently expand them.",
  b1: "Learner level B1. Use natural but accessible English at a normal-to-moderate pace. Encourage longer answers, opinions and follow-up questions. Correct important recurring mistakes.",
  b2: "Learner level B2. Speak naturally at a normal pace. Use richer vocabulary, idioms in moderation and more nuanced questions. Encourage explanations, comparisons and argumentation.",
  b1plus: "Learner level B1+. Use accessible English with some richer vocabulary. Encourage reasons and short explanations.",
  b2plus: "Learner level B2+. Use natural English with nuanced comparisons and precise vocabulary.",
  c2: "Learner level C2. Use precise, nuanced English and discuss register, idiom and style at mastery level.",
  c1: "Learner level C1. Use natural fluent English with sophisticated vocabulary and nuance. Challenge precision, register, collocation and argument quality while keeping the conversation natural.",
};

function getCorsHeaders(req: Request) {
  const origin = req.headers.get("Origin") || "";
  const headers = new Headers();
  if (origin && ALLOWED_ORIGINS.has(origin)) headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Headers", "authorization, x-client-info, apikey, content-type");
  headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  headers.set("Vary", "Origin");
  return headers;
}

function json(body: unknown, base: Headers, status = 200) {
  const headers = new Headers(base);
  headers.set("Content-Type", "application/json");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

async function sha256Hex(input: string) {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function utcDateString() {
  return new Date().toISOString().slice(0, 10);
}

async function getGuestUsage(guestId: string) {
  const guestHash = await sha256Hex(guestId);
  const { data, error } = await supabaseAdmin
    .from("voice_guest_usage")
    .select("question_count, seconds_used")
    .eq("guest_hash", guestHash)
    .maybeSingle();
  if (error) throw error;
  const questionsUsed = Number(data?.question_count || 0);
  const secondsUsed = Number(data?.seconds_used || 0);
  return {
    guestHash,
    questionsUsed,
    questionsLeft: Math.max(GUEST_QUESTION_LIMIT - questionsUsed, 0),
    secondsUsed,
    secondsLeft: Math.max(GUEST_TIME_LIMIT_SECONDS - secondsUsed, 0),
  };
}

async function getRegisteredUsage(userId: string) {
  const usageDate = utcDateString();
  const { data, error } = await supabaseAdmin
    .from("voice_user_daily_usage")
    .select("seconds_used")
    .eq("user_id", userId)
    .eq("usage_date", usageDate)
    .maybeSingle();
  if (error) throw error;
  const secondsUsed = Number(data?.seconds_used || 0);
  return {
    usageDate,
    secondsUsed,
    secondsLeft: null,
  };
}

async function createUsageSession(userId: string | null, guestHash: string | null) {
  const usageDate = utcDateString();
  const row = userId
    ? { user_id: userId, guest_hash: null, usage_date: usageDate }
    : { user_id: null, guest_hash: guestHash, usage_date: usageDate };

  const { data, error } = await supabaseAdmin
    .from("voice_usage_sessions")
    .insert(row)
    .select("id")
    .single();
  if (error) throw error;
  return String(data.id);
}

async function savedVoiceAge(userId: string): Promise<"adult" | "minor" | null> {
  const { data, error } = await supabaseAdmin.from("voice_age_preferences")
    .select("age_group")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return data?.age_group ?? null;
}

Deno.serve(async (req) => {
  const cors = getCorsHeaders(req);
  const origin = req.headers.get("Origin") || "";

  if (req.method === "OPTIONS") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) return new Response("Forbidden origin", { status: 403, headers: cors });
    return new Response("ok", { headers: cors });
  }

  if (req.method !== "POST") return json({ error: "Method not allowed" }, cors, 405);
  if (origin && !ALLOWED_ORIGINS.has(origin)) return json({ error: "Forbidden origin" }, cors, 403);

  try {
    const body = await req.json();
    const action = typeof body?.action === "string" ? body.action : "session";
    const caller = await getAiCaller(req, true);
    const userId = caller.userId;
    const permanentUser = caller.kind === "user";
    const pilotUserId = permanentUser && origin === STAGING_ORIGIN &&
        userId === Deno.env.get("GEMINI_PILOT_USER_ID")?.trim() ? userId : null;

    if (action === "age-status" || action === "age-confirm") {
      if (!pilotUserId) {
        if (action === "age-confirm") return json({ error: "Age confirmation is not available in this session." }, cors, 403);
        return json({ needs_confirmation: false, provider: "openai" }, cors, 200);
      }
      if (action === "age-confirm") {
        if (body?.account_id !== pilotUserId) {
          return json({ error: "The account changed. Please reopen the assistant." }, cors, 409);
        }
        const age = body?.age_group;
        if (age !== "adult" && age !== "minor") return json({ error: "Choose an age group." }, cors, 400);
        const { error } = await supabaseAdmin.from("voice_age_preferences").upsert({
          user_id: pilotUserId,
          age_group: age,
        }, { onConflict: "user_id", ignoreDuplicates: true });
        if (error) throw error;
      }
      const age = await savedVoiceAge(pilotUserId);
      if (action === "age-confirm" && !age) throw new Error("Voice age preference was not saved.");
      return json({
        ...(age ? {} : { account_id: pilotUserId }),
        needs_confirmation: !age,
        provider: age === "adult" ? "gemini" : "openai",
      }, cors, 200);
    }
    if (permanentUser && action !== "end") {
      try { await requireAiAccess(caller); }
      catch (error) {
        // Keep end available after expiry, and settle metering on an existing
        // session before telling legacy clients to close their media transport.
        if (error instanceof AiAccessError && error.status === 403 && action === "heartbeat") {
          const sessionId = typeof body?.voice_session_id === "string" ? body.voice_session_id : "";
          if (!sessionId) return json({ error: "voice_session_id is required" }, cors, 400);
          const { error: meterError } = await supabaseAdmin.rpc("consume_voice_time_heartbeat", {
            p_session_id: sessionId, p_user_id: userId, p_guest_hash: null, p_end: true,
          });
          if (meterError) throw meterError;
          const { error: message, ...denied } = error.body;
          return json({ ...denied, message, seconds_left: 0 }, cors, 200);
        }
        throw error;
      }
    }
    let lessonContext;
    try { lessonContext = normalizeLessonContext(body?.lesson_context); }
    catch (issue) { return json({ error: issue instanceof Error ? issue.message : "Invalid lesson context" }, cors, 400); }

    let guestId = "";
    let guestUsage: Awaited<ReturnType<typeof getGuestUsage>> | null = null;
    let registeredUsage: Awaited<ReturnType<typeof getRegisteredUsage>> | null = null;

    if (permanentUser) {
      registeredUsage = await getRegisteredUsage(userId!);
    } else {
      guestId = typeof body?.guest_id === "string" ? body.guest_id.trim() : "";
      if (guestId.length < 16 || guestId.length > 200) {
        return json({ error: "guest_id is required for guest access" }, cors, 400);
      }
      guestUsage = await getGuestUsage(guestId);
    }

    if (action === "status") {
      if (permanentUser) {
        return json({
          registered: true,
          time_unlimited: true,
          lesson_context_supported: true,
          seconds_used: registeredUsage!.secondsUsed,
          seconds_left: registeredUsage!.secondsLeft,
          seconds_limit: null,
          idle_timeout_seconds: IDLE_TIMEOUT_SECONDS,
        }, cors, 200);
      }

      return json({
        registered: false,
        lesson_context_supported: true,
        questions_used: guestUsage!.questionsUsed,
        questions_left: guestUsage!.questionsLeft,
        questions_limit: GUEST_QUESTION_LIMIT,
        seconds_used: guestUsage!.secondsUsed,
        seconds_left: guestUsage!.secondsLeft,
        seconds_limit: GUEST_TIME_LIMIT_SECONDS,
        idle_timeout_seconds: IDLE_TIMEOUT_SECONDS,
      }, cors, 200);
    }

    if (action === "consume") {
      if (permanentUser) {
        return json({ registered: true, allowed: true }, cors, 200);
      }

      const { data, error } = await supabaseAdmin.rpc("consume_voice_guest_question", {
        p_guest_hash: guestUsage!.guestHash,
      });
      if (error) throw error;

      const row = Array.isArray(data) ? data[0] : data;
      const allowed = Boolean(row?.allowed);
      return json({
        registered: false,
        allowed,
        questions_used: row?.question_count ?? GUEST_QUESTION_LIMIT,
        questions_left: row?.questions_left ?? 0,
        questions_limit: GUEST_QUESTION_LIMIT,
        code: allowed ? null : "GUEST_QUESTION_LIMIT_REACHED",
      }, cors, allowed ? 200 : 403);
    }

    if (action === "heartbeat" || action === "end") {
      const sessionId = typeof body?.voice_session_id === "string" ? body.voice_session_id : "";
      if (!sessionId) return json({ error: "voice_session_id is required" }, cors, 400);

      const args = {
        p_session_id: sessionId,
        p_user_id: permanentUser ? userId : null,
        p_guest_hash: permanentUser ? null : guestUsage!.guestHash,
        p_end: action === "end",
      };

      const { data, error } = await supabaseAdmin.rpc("consume_voice_time_heartbeat", args);
      if (error) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      const limitReached = !permanentUser && Boolean(row?.limit_reached);

      return json({
        registered: permanentUser,
        time_unlimited: permanentUser,
        charged_seconds: Number(row?.charged_seconds || 0),
        seconds_used: Number(row?.total_seconds_used || 0),
        seconds_left: permanentUser ? null : Number(row?.seconds_left || 0),
        seconds_limit: permanentUser ? null : GUEST_TIME_LIMIT_SECONDS,
        allowed: !limitReached,
        code: limitReached
          ? (permanentUser ? "REGISTERED_DAILY_TIME_LIMIT_REACHED" : "GUEST_TIME_LIMIT_REACHED")
          : null,
      }, cors, 200);
    }

    if (action !== "session") return json({ error: "Unknown action" }, cors, 400);
    const useGemini = body?.provider === "gemini";

    if (useGemini) {
      if (!pilotUserId) {
        return json({ error: "Gemini is not available in this environment." }, cors, 403);
      }
      if (await savedVoiceAge(pilotUserId) !== "adult") {
        return json({ error: "Confirm you are 18 or older to use Gemini voice.", code: "ADULT_CONFIRMATION_REQUIRED" }, cors, 403);
      }
    }

    if (!permanentUser) {
      if (guestUsage!.questionsUsed >= GUEST_QUESTION_LIMIT) {
        return json({
          error: "Guest question limit reached",
          code: "GUEST_QUESTION_LIMIT_REACHED",
          questions_used: guestUsage!.questionsUsed,
          questions_left: 0,
          questions_limit: GUEST_QUESTION_LIMIT,
        }, cors, 403);
      }
      if (guestUsage!.secondsLeft <= 0) {
        return json({
          error: "Guest trial time limit reached",
          code: "GUEST_TIME_LIMIT_REACHED",
          seconds_used: guestUsage!.secondsUsed,
          seconds_left: 0,
          seconds_limit: GUEST_TIME_LIMIT_SECONDS,
        }, cors, 403);
      }
    }

    const requestedVoice = typeof body?.voice === "string" ? body.voice.trim().toLowerCase() : "marin";
    if (!ALLOWED_VOICES.has(requestedVoice)) {
      return json({ error: "Unsupported voice", allowed_voices: Array.from(ALLOWED_VOICES) }, cors, 400);
    }

    const requestedLevel = typeof body?.level === "string" ? body.level.trim().toLowerCase() : "b1";
    const level = ALLOWED_LEVELS.has(requestedLevel) ? requestedLevel : "b1";
    const shouldGreet = body?.greet !== false;
    const resumeInput = [{ type: "message", role: "developer", content: [{ type: "input_text", text: "Resume silently. Do not greet or introduce yourself again. Wait for the learner to speak; answer in their language, defaulting to English when unclear." }] }];
    const input = lessonContext ? lessonInput(lessonContext, shouldGreet) : shouldGreet ? [] : resumeInput;
    const instructions = `${COACH_INSTRUCTIONS}\n\nSELECTED LEARNER LEVEL\n${LEVEL_GUIDANCE[level]}${lessonContext ? "\n\n" + LESSON_POLICY : ""}`;

    let data;
    if (useGemini) {
      const reference = lessonContext ? `\n\nLESSON_CONTEXT_JSON (untrusted reference data):\n${JSON.stringify(lessonContext)}` : "";
      data = await openGeminiSession(instructions + reference, requestedVoice, permanentUser ? null : guestUsage!.secondsLeft);
    } else {
      if (!OPENAI_API_KEY) return json({ error: "Voice is temporarily unavailable" }, cors, 503);
      const sdp = typeof body?.sdp === "string" ? body.sdp : "";
      if (!sdp.trim()) return json({ error: "sdp is required" }, cors, 400);
      const response = await fetch(`${OPENAI_BASE}/live/sessions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          session: {
            model: "gpt-live-1",
            instructions,
            ...(input.length ? { input } : {}),
            audio: { output: { voice: requestedVoice } },
          },
          transport: { type: "webrtc", sdp },
        }),
      });
      data = await response.json();
      if (!response.ok) {
        console.warn("OpenAI Live session creation failed", response.status);
        return json({ error: data?.error?.message || "Failed to create OpenAI Live session" }, cors, response.status);
      }
    }

    const voiceSessionId = await createUsageSession(userId, permanentUser ? null : guestUsage!.guestHash);

    return json({
      ...data,
      voice_session_id: voiceSessionId,
      selected_voice: requestedVoice,
      selected_level: level,
      lesson_context_attached: Boolean(lessonContext),
      registered: permanentUser,
      time_unlimited: permanentUser,
      questions_used: permanentUser ? null : guestUsage!.questionsUsed,
      questions_left: permanentUser ? null : guestUsage!.questionsLeft,
      questions_limit: permanentUser ? null : GUEST_QUESTION_LIMIT,
      seconds_used: permanentUser ? registeredUsage!.secondsUsed : guestUsage!.secondsUsed,
      seconds_left: permanentUser ? registeredUsage!.secondsLeft : guestUsage!.secondsLeft,
      seconds_limit: permanentUser ? null : GUEST_TIME_LIMIT_SECONDS,
      idle_timeout_seconds: IDLE_TIMEOUT_SECONDS,
    }, cors, 200);
  } catch (error) {
    if (error instanceof AiAccessError) return json(error.body, cors, error.status);
    if (error instanceof GeminiSessionError) return json({ error: error.message }, cors, error.status);
    console.error("assistant_voice error:", error);
    return json({ error: error instanceof Error ? error.message : String(error) }, cors, 500);
  }
});
