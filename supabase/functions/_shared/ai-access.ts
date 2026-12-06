// Shared entitlement gate. Deploy these handlers with verify_jwt=true.
// The gateway verifies signatures; Auth verifies the current user; the existing
// access RPC decides trial, paid-period and teacher-linked eligibility.
const URL = Deno.env.get("SUPABASE_URL") || "";
const API_KEY = Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

export type AiCaller = { kind: "guest" | "user"; userId: string | null; authorization: string };

export class AiAccessError extends Error {
  constructor(public status: number, public body: Record<string, unknown>) {
    super(String(body.error));
  }
}

function unauthorized(): never {
  throw new AiAccessError(401, { error: "Please log in to use this AI feature.", code: "AUTH_REQUIRED", allowed: false });
}

function unavailable(): never {
  throw new AiAccessError(503, { error: "We could not verify your access. Please try again.", code: "ACCESS_CHECK_UNAVAILABLE", allowed: false });
}

async function request(path: string, authorization: string, method = "GET") {
  if (!URL || !API_KEY) unavailable();
  try {
    const response = await fetch(URL + path, {
      method,
      headers: { apikey: API_KEY, Authorization: authorization, "Content-Type": "application/json" },
      ...(method === "POST" ? { body: "{}" } : {}),
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 401) unauthorized();
    if (!response.ok) unavailable();
    return await response.json();
  } catch (error) {
    if (error instanceof AiAccessError) throw error;
    unavailable();
  }
}

export async function getAiCaller(req: Request, allowGuest: boolean): Promise<AiCaller> {
  const authorization = req.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(\S+)$/i);
  if (!match) unauthorized();
  let claims;
  try {
    const parts = match[1].split(".");
    if (parts.length !== 3) unauthorized();
    const encoded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    claims = JSON.parse(atob(encoded + "=".repeat((4 - encoded.length % 4) % 4)));
  } catch { unauthorized(); }
  if (claims?.role === "anon" && !claims.sub) {
    if (!allowGuest) unauthorized();
    return { kind: "guest", userId: null, authorization };
  }
  if (claims?.role !== "authenticated") unauthorized();
  const data = await request("/auth/v1/user", authorization);
  const user = data?.user || data;
  if (typeof user?.id !== "string" || !/^[0-9a-f-]{36}$/i.test(user.id)) unauthorized();
  if (user.is_anonymous === true) {
    if (!allowGuest) unauthorized();
    return { kind: "guest", userId: null, authorization };
  }
  return { kind: "user", userId: user.id, authorization };
}

export async function requireAiAccess(caller: AiCaller): Promise<void> {
  if (caller.kind === "guest") return;
  // Caller JWT is forwarded unchanged, so auth.uid() is the requesting user.
  // Never use the admin client's RPC or a user_id from the request body here.
  const access = await request("/rest/v1/rpc/evo_get_access_status", caller.authorization, "POST");
  if (!access || typeof access.has_access !== "boolean") unavailable();
  if (access.ok === true && access.has_access === true) return;
  const payment = access.payment_required === true;
  const reason = typeof access.reason === "string" ? access.reason : "access_unavailable";
  throw new AiAccessError(403, {
    error: payment ? "Your free or paid access period has ended. Choose a subscription to continue using AI." : "Your account does not currently have access to this AI feature.",
    code: payment ? "SUBSCRIPTION_REQUIRED" : "ACCOUNT_ACCESS_REQUIRED",
    registered: true, allowed: false, has_access: false, access_required: true,
    payment_required: payment, reason,
    ...(payment ? { billing_url: "/billing?reason=" + encodeURIComponent(reason) } : {}),
  });
}
