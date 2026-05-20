// supabase/functions/delete-teacher-account/index.ts
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

type SupabaseAdmin = ReturnType<typeof createClient>;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function getEmailDomain(email: string | null | undefined) {
  const normalized = String(email || "").trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  return at > -1 ? normalized.slice(at + 1) : null;
}

async function sha256Hex(value: string) {
  const input = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function countEq(
  admin: SupabaseAdmin,
  table: string,
  column: string,
  value: string,
) {
  const { count, error } = await admin
    .from(table)
    .select("id", { count: "exact", head: true })
    .eq(column, value);

  if (error) throw new Error(`Failed counting ${table}.${column}: ${error.message}`);
  return count ?? 0;
}

async function deleteEq(
  admin: SupabaseAdmin,
  table: string,
  column: string,
  value: string,
) {
  const { error } = await admin.from(table).delete().eq(column, value);
  if (error) throw new Error(`Failed deleting ${table}.${column}: ${error.message}`);
}

async function logDeletedTeacherAccount(
  admin: SupabaseAdmin,
  params: {
    userId: string;
    originalEmail: string | null | undefined;
    deletedEmail: string;
    detachedStudents: number;
    preserved: Record<string, number>;
    warnings: string[];
  },
) {
  const normalizedEmail = String(params.originalEmail || "").trim().toLowerCase();
  const emailHash = normalizedEmail ? await sha256Hex(normalizedEmail) : null;

  const { error } = await admin.from("deleted_accounts").insert({
    user_id: params.userId,
    original_role: "teacher",
    deleted_profile_email: params.deletedEmail,
    original_email_sha256: emailHash,
    original_email_domain: getEmailDomain(normalizedEmail),
    deletion_mode: "teacher_safe_delete",
    deleted_by: "self",
    detached_students: params.detachedStudents,
    preserved: params.preserved,
    warnings: params.warnings,
    metadata: {
      edge_function: "delete-teacher-account",
      profile_kept_for_history: true,
    },
  });

  if (error) {
    params.warnings.push(`Deleted accounts log warning: ${error.message}`);
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
    const ANON = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

    if (!SUPABASE_URL || !ANON || !SRK) {
      return jsonResponse({
        error: "Missing env vars",
        hasUrl: !!SUPABASE_URL,
        hasAnon: !!ANON,
        hasServiceRole: !!SRK,
      }, 500);
    }

    const authHeader = req.headers.get("Authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) {
      return jsonResponse({ error: "Missing bearer token" }, 401);
    }

    const userClient = createClient(SUPABASE_URL, ANON, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });

    const { data: u, error: uErr } = await userClient.auth.getUser();
    if (uErr || !u?.user) {
      return jsonResponse({ error: "Invalid session", details: uErr?.message }, 401);
    }

    const userId = u.user.id;

    const admin = createClient(SUPABASE_URL, SRK, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${SRK}` } },
    });

    const { data: profile, error: profileErr } = await admin
      .from("profiles")
      .select("id, role, email")
      .eq("id", userId)
      .maybeSingle();

    if (profileErr) {
      throw new Error(`Failed reading profile: ${profileErr.message}`);
    }

    if (profile?.role !== "teacher") {
      return jsonResponse({ error: "Only teacher accounts can use this function" }, 403);
    }

    const nowIso = new Date().toISOString();
    const deletedEmail = `deleted-teacher-${userId}@deleted.evo-english.local`;
    const warnings: string[] = [];

    const [
      linkedStudents,
      preservedAssignments,
      preservedAssignmentResources,
      preservedAssignmentTemplates,
      preservedClassroomModules,
      preservedClassroomAssignments,
    ] = await Promise.all([
      countEq(admin, "teacher_students", "teacher_id", userId),
      countEq(admin, "assignments", "teacher_id", userId),
      countEq(admin, "assignment_resources", "teacher_id", userId),
      countEq(admin, "assignment_templates", "teacher_id", userId),
      countEq(admin, "classroom_vocab_modules", "teacher_id", userId),
      countEq(admin, "classroom_vocab_assignments", "teacher_id", userId),
    ]);

    const preserved = {
      assignments: preservedAssignments,
      assignment_resources: preservedAssignmentResources,
      assignment_templates: preservedAssignmentTemplates,
      classroom_vocab_modules: preservedClassroomModules,
      classroom_vocab_assignments: preservedClassroomAssignments,
    };

    /*
      Safe teacher deletion:
      - detach active student links
      - end live sessions
      - delete billing/operational account rows
      - anonymize the teacher profile kept for historical foreign keys
      - soft-delete the auth user

      It intentionally keeps assignments, recipients, submissions, comments,
      resources/files, templates and vocabulary modules already sent to students.
    */
    await deleteEq(admin, "teacher_students", "teacher_id", userId);

    const { error: liveErr } = await admin
      .from("live_sessions")
      .update({
        status: "ended",
        ended_at: nowIso,
        updated_at: nowIso,
      })
      .eq("teacher_id", userId)
      .neq("status", "ended");

    if (liveErr) {
      warnings.push(`Live session cleanup warning: ${liveErr.message}`);
    }

    await deleteEq(admin, "teacher_payments", "teacher_id", userId);
    await deleteEq(admin, "teacher_subscriptions", "teacher_id", userId);
    await deleteEq(admin, "telemetry_events", "user_id", userId);
    await deleteEq(admin, "user_emails", "user_id", userId);
    await deleteEq(admin, "user_learning_events", "user_id", userId);
    await deleteEq(admin, "user_lesson_progress", "user_id", userId);
    await deleteEq(admin, "user_nudge_log", "user_id", userId);

    let profileUpdate = await admin
      .from("profiles")
      .update({
        email: deletedEmail,
        full_name: "Deleted teacher",
        role: "deleted_teacher",
        updated_at: nowIso,
      })
      .eq("id", userId);

    if (profileUpdate.error) {
      warnings.push(
        `Could not set deleted_teacher role, keeping teacher role: ${profileUpdate.error.message}`,
      );

      profileUpdate = await admin
        .from("profiles")
        .update({
          email: deletedEmail,
          full_name: "Deleted teacher",
          role: "teacher",
          updated_at: nowIso,
        })
        .eq("id", userId);

      if (profileUpdate.error) {
        throw new Error(`Failed anonymizing teacher profile: ${profileUpdate.error.message}`);
      }
    }

    const { error: delErr } = await admin.auth.admin.deleteUser(userId, true);
    if (delErr) {
      return jsonResponse({ error: "Delete failed", details: delErr.message }, 400);
    }

    await logDeletedTeacherAccount(admin, {
      userId,
      originalEmail: profile.email,
      deletedEmail,
      detachedStudents: linkedStudents,
      preserved,
      warnings,
    });

    return jsonResponse({
      ok: true,
      mode: "teacher_safe_delete",
      detached_students: linkedStudents,
      preserved,
      warnings,
    });
  } catch (err) {
    return jsonResponse({ error: "Unhandled error", details: String(err) }, 500);
  }
});
