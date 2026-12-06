import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { AiAccessError, getAiCaller } from "../_shared/ai-access.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

import { LESSON_POLICY, normalizeLessonContext, lessonInput } from "./lesson-context.ts";
import { endVoice, startVoice } from "./course-voice.ts";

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

const VOICE_PRODUCTS = new Set(["a1", "a2", "b1", "b1plus", "b2", "self-study"]);
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
interface CourseMeter {
  course_product: string | null;
  quota_kind: string;
  seconds_left: number;
  allowed: boolean;
}

async function courseRpc(name: string, args: Record<string, unknown>) {
  const { data, error } = await supabaseAdmin.rpc(name, args);
  if (error) throw new Error(error.message);
  return data;
}

async function courseMeter(user: string, product: string | null, session: string | null): Promise<CourseMeter | null> {
  return await courseRpc("evo_course_voice_panel_meter", {p_user:user,p_product:product,p_session:session});
}

const ALLOWED_VOICES = new Set(["marin", "cedar", "coral", "sage", "shimmer"]);
const ALLOWED_LEVELS = new Set(["a1", "a2", "b1", "b1plus", "b2", "b2plus", "c1", "c2"]);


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

Deno.serve(async (req) => {
  const cors = getCorsHeaders(req);
  const origin = req.headers.get("Origin") || "";

  if (origin && !ALLOWED_ORIGINS.has(origin)) return json({ error: "Forbidden origin" }, cors, 403);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, cors, 405);

  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "Invalid request" }, cors, 400);
    }
    const action = typeof body.action === "string" ? body.action : "session";
    if (!["status", "consume", "heartbeat", "end", "session"].includes(action)) {
      return json({ error: "Unknown action" }, cors, 400);
    }

    const { userId } = await getAiCaller(req, true);
    if (!userId) {
      const guest = {
        error: "Create an account or log in to use Talk to AI.",
        code: "REGISTRATION_REQUIRED", registered: false, allowed: false,
        lesson_context_supported: true, time_unlimited: false,
        questions_left: 0, questions_limit: 0, seconds_left: 0, seconds_limit: 0,
        signup_url: "/login?tab=signup", login_url: "/login",
      };
      if (action === "status") {
        const { error: message, ...status } = guest;
        return json({ ...status, message }, cors);
      }
      return json(guest, cors, 403);
    }

    const requestedProduct = typeof body.course_product === "string" ? body.course_product : null;
    if (requestedProduct !== null && !VOICE_PRODUCTS.has(requestedProduct)) {
      return json({ error: "Invalid course selection", code: "COURSE_ACCESS_REQUIRED" }, cors, 400);
    }

    if (action === "heartbeat" || action === "end") {
      const id = typeof body.voice_session_id === "string" ? body.voice_session_id : "";
      if (!UUID.test(id)) return json({ error: "voice_session_id is required" }, cors, 400);
      if (action === "end") await endVoice(courseRpc, userId, id);
      const renewed = action === "end" || await courseRpc(
        "evo_course_launch_voice_heartbeat", { p_user: userId, p_id: id }
      );
      const meter = await courseMeter(userId, null, id);
      return json({ registered: true, time_unlimited: false, seconds_left: 0,
        ...meter, allowed: Boolean(renewed && meter?.allowed) }, cors);
    }

    const meter = await courseMeter(userId, requestedProduct, null);
    if (!meter) {
      const unavailable = {
        error: "Finish setting up and confirming your account to use Talk to AI.",
        code: "ACCOUNT_ACCESS_REQUIRED", registered: true, allowed: false,
        lesson_context_supported: true, time_unlimited: false, seconds_left: 0, seconds_limit: 0,
      };
      if (action === "status") {
        const { error: message, ...status } = unavailable;
        return json({ ...status, message }, cors);
      }
      return json(unavailable, cors, 403);
    }

    const display = {
      ...meter,
      ...(meter.seconds_left === 0 ? { code: "COURSE_VOICE_LIMIT_REACHED", billing_url: "/pricing" } : {}),
    };
    if (action === "status" || action === "consume") return json(display, cors);
    if (!meter.allowed) {
      return json({ ...display, error: meter.seconds_left === 0
        ? "You have used all your Talk to AI minutes."
        : "Talk to AI is temporarily unavailable." }, cors, 403);
    }

    const sdp = typeof body.sdp === "string" ? body.sdp : "";
    if (!sdp.startsWith("v=0") || sdp.length > 28000) {
      return json({ error: "A valid SDP offer is required" }, cors, 400);
    }

    let lessonContext;
    try { lessonContext = normalizeLessonContext(body.lesson_context); }
    catch (issue) { return json({ error: issue instanceof Error ? issue.message : "Invalid lesson context" }, cors, 400); }

    const requestedVoice = typeof body.voice === "string" ? body.voice.trim().toLowerCase() : "marin";
    if (!ALLOWED_VOICES.has(requestedVoice)) {
      return json({ error: "Unsupported voice", allowed_voices: Array.from(ALLOWED_VOICES) }, cors, 400);
    }

    const requestedLevel = typeof body.level === "string" ? body.level.trim().toLowerCase() : "b1";
    const level = requestedProduct && ALLOWED_LEVELS.has(requestedProduct) ? requestedProduct
      : meter.course_product && ALLOWED_LEVELS.has(meter.course_product) ? meter.course_product
      : ALLOWED_LEVELS.has(requestedLevel) ? requestedLevel : "b1";
    const shouldGreet = body.greet !== false;
    const resumeInput = [{ type: "message", role: "developer", content: [{ type: "input_text", text: "Resume silently. Do not greet or introduce yourself again. Wait for the learner to speak; answer in their language, defaulting to English when unclear." }] }];
    const input = lessonContext ? lessonInput(lessonContext, shouldGreet) : shouldGreet ? [] : resumeInput;
    const instructions = `${COACH_INSTRUCTIONS}\n\nSELECTED LEARNER LEVEL\n${LEVEL_GUIDANCE[level]}${lessonContext ? "\n\n" + LESSON_POLICY : ""}`;
    const session = await startVoice(courseRpc, userId, requestedProduct, sdp, level, lessonContext?.language ?? "en", {
      instructions, input, voice: requestedVoice,
    });
    const balance = await courseMeter(userId, null, session.id).catch(() => null);
    return json({
      ...(balance ?? display), voice_session_id: session.id, transport: { type: "webrtc", sdp: session.sdp },
      selected_voice: requestedVoice, selected_level: level, lesson_context_attached: Boolean(lessonContext),
      deadline: session.deadline, server_now: session.server_now,
    }, cors);
  } catch (error) {
    if (error instanceof AiAccessError) return json(error.body, cors, error.status);
    if (error instanceof Error) {
      const messages: Record<string, [string, string, number]> = {
        voice_limit_reached: ["You have used all your Talk to AI minutes.", "COURSE_VOICE_LIMIT_REACHED", 403],
        account_not_ready: ["Finish setting up and confirming your account to use Talk to AI.", "ACCOUNT_ACCESS_REQUIRED", 403],
        voice_already_running: ["End the current conversation before starting another.", "VOICE_ALREADY_RUNNING", 409],
        voice_unavailable: ["Talk to AI is temporarily unavailable.", "VOICE_UNAVAILABLE", 503],
        voice_end_pending: ["The conversation is still closing. Try again in a moment.", "VOICE_END_PENDING", 409],
      };
      const detail = messages[error.message];
      if (detail) return json({ error: detail[0], code: detail[1], allowed: false }, cors, detail[2]);
    }
    console.error("assistant_voice error:", error);
    return json({ error: "Talk to AI is temporarily unavailable." }, cors, 500);
  }
});
