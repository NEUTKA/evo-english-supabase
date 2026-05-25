import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

const ALLOWED_ORIGINS = new Set([
  "https://www.evo-english.com",
  "https://evo-english.com",
  "https://evoenglish.webflow.io",
]);

function corsHeaders(req: Request) {
  const origin = req.headers.get("Origin") || "";
  const allowOrigin = ALLOWED_ORIGINS.has(origin) ? origin : "https://www.evo-english.com";

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function json(req: Request, data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(req),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function cleanText(value: unknown, maxLength = 500) {
  return String(value || "").trim().slice(0, maxLength);
}

async function supabaseRest(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers || {});
  headers.set("apikey", SUPABASE_SERVICE_ROLE_KEY);
  headers.set("Authorization", `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`);

  if (!headers.has("Content-Type") && init.method && init.method !== "GET") {
    headers.set("Content-Type", "application/json");
  }

  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers,
  });
}

async function getUserFromAuthHeader(req: Request) {
  const auth = req.headers.get("Authorization") || "";
  if (!auth.toLowerCase().startsWith("bearer ")) return null;

  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: auth,
    },
  });

  if (!res.ok) return null;
  return (await res.json().catch(() => null)) as { id?: string; email?: string } | null;
}

async function readProfile(userId: string) {
  const res = await supabaseRest(
    `profiles?select=id,role,email&id=eq.${encodeURIComponent(userId)}&limit=1`
  );

  if (!res.ok) return null;
  const rows = (await res.json().catch(() => [])) as Array<{
    id: string;
    role: string | null;
    email: string | null;
  }>;

  return rows.length ? rows[0] : null;
}

async function readSubscription(kind: "teacher" | "learner", userId: string) {
  const table = kind === "teacher" ? "teacher_subscriptions" : "learner_subscriptions";
  const userColumn = kind === "teacher" ? "teacher_id" : "user_id";
  const select =
    "id,status,current_period_end,trial_ends_at,auto_renews,cancel_at_period_end";

  const res = await supabaseRest(
    `${table}?select=${select}&${userColumn}=eq.${encodeURIComponent(userId)}&limit=1`
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`subscription_read_failed: ${text}`);
  }

  const rows = (await res.json().catch(() => [])) as Array<{
    id: string;
    status: string;
    current_period_end: string | null;
    trial_ends_at: string | null;
    auto_renews?: boolean | null;
    cancel_at_period_end?: boolean | null;
  }>;

  return rows.length ? rows[0] : null;
}

async function updateSubscriptionCancel(params: {
  kind: "teacher" | "learner";
  userId: string;
  subscriptionId: string;
  reason: string;
}) {
  const table = params.kind === "teacher" ? "teacher_subscriptions" : "learner_subscriptions";
  const body = {
    auto_renews: false,
    cancel_at_period_end: true,
    canceled_at: new Date().toISOString(),
    cancel_reason: params.reason || null,
    updated_at: new Date().toISOString(),
  };

  const res = await supabaseRest(
    `${table}?id=eq.${encodeURIComponent(params.subscriptionId)}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(body),
    }
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`subscription_update_failed: ${text}`);
  }

  const rows = (await res.json().catch(() => [])) as unknown[];
  return rows[0] || null;
}

async function insertEvent(params: {
  userId: string;
  kind: "teacher" | "learner";
  subscriptionId: string;
  previousStatus: string;
  nextStatus: string;
  reason: string;
}) {
  const res = await supabaseRest("evo_subscription_events", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      user_id: params.userId,
      subscription_kind: params.kind,
      subscription_id: params.subscriptionId,
      event_type: "cancel_at_period_end",
      previous_status: params.previousStatus,
      next_status: params.nextStatus,
      metadata: {
        reason: params.reason || null,
        note: "Recurring payment cancellation must also be sent to Acba when Acba recurring API is connected.",
      },
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`event_insert_failed: ${text}`);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders(req) });
  }

  if (req.method !== "POST") {
    return json(req, { ok: false, error: "method_not_allowed" }, 405);
  }

  try {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return json(req, { ok: false, error: "server_misconfigured" }, 500);
    }

    const user = await getUserFromAuthHeader(req);
    if (!user?.id) return json(req, { ok: false, error: "unauthorized" }, 401);

    const body = (await req.json().catch(() => ({}))) as {
      subscription_kind?: string;
      reason?: string;
    };

    const profile = await readProfile(user.id);
    if (!profile) return json(req, { ok: false, error: "profile_not_found" }, 404);

    let kind = cleanText(body.subscription_kind, 20) as "teacher" | "learner";
    if (kind !== "teacher" && kind !== "learner") {
      kind = profile.role === "teacher" ? "teacher" : "learner";
    }

    if (kind === "teacher" && profile.role !== "teacher") {
      return json(req, { ok: false, error: "teacher_subscription_required" }, 403);
    }

    const subscription = await readSubscription(kind, user.id);
    if (!subscription) {
      return json(req, { ok: false, error: "subscription_not_found" }, 404);
    }

    if (subscription.cancel_at_period_end === true || subscription.status === "canceled") {
      return json(req, {
        ok: true,
        already_canceled: true,
        subscription_kind: kind,
        status: subscription.status,
        access_until: subscription.current_period_end || subscription.trial_ends_at,
      });
    }

    const reason = cleanText(body.reason, 500);
    const updated = await updateSubscriptionCancel({
      kind,
      userId: user.id,
      subscriptionId: subscription.id,
      reason,
    });

    await insertEvent({
      userId: user.id,
      kind,
      subscriptionId: subscription.id,
      previousStatus: subscription.status,
      nextStatus: subscription.status,
      reason,
    });

    return json(req, {
      ok: true,
      subscription_kind: kind,
      status: subscription.status,
      cancel_at_period_end: true,
      auto_renews: false,
      access_until: subscription.current_period_end || subscription.trial_ends_at,
      subscription: updated,
    });
  } catch (err) {
    console.error("[cancel-subscription]", err);
    return json(req, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }, 500);
  }
});
