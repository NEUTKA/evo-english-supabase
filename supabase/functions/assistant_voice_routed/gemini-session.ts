const MODEL = "models/gemini-4-live";
const MAX_SESSION_SECONDS = 9 * 60;

const voices: Record<string, string> = {
  marin: "Kore",
  coral: "Aoede",
  cedar: "Charon",
  sage: "Puck",
  shimmer: "Leda",
};

export class GeminiSessionError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export async function openGeminiSession(instructions: string, voice: string, secondsLeft: number | null) {
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) throw new GeminiSessionError(503, "Gemini voice is temporarily unavailable.");

  const now = Date.now();
  const remaining = Math.min(secondsLeft ?? MAX_SESSION_SECONDS, MAX_SESSION_SECONDS);
  const expiresAt = now + remaining * 1000;
  const response = await fetch("https://generativelanguage.googleapis.com/v1beta/auth_tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      uses: 1,
      expireTime: new Date(expiresAt).toISOString(),
      newSessionExpireTime: new Date(Math.min(now + 45000, expiresAt)).toISOString(),
      bidiGenerateContentSetup: {
        model: MODEL,
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voices[voice] } } },
        },
        contextWindowCompression: { triggerTokens: "12000", slidingWindow: { targetTokens: "6000" } },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction: { parts: [{ text: instructions }] },
      },
    }),
  });
  if (!response.ok) {
    console.warn("Gemini voice token issuance failed", response.status);
    if (response.status === 429) throw new GeminiSessionError(429, "Gemini voice is busy. Please try again shortly.");
    throw new GeminiSessionError(502, "Gemini voice could not connect. Please try again.");
  }
  const token = (await response.json()).name;
  if (typeof token !== "string" || !token) {
    throw new GeminiSessionError(502, "Gemini voice could not start. Please try again.");
  }
  return { transport: { type: "gemini_websocket", model: MODEL, token, expires_at: expiresAt } };
}
