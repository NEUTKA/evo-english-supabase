// supabase/functions/delete-account/index.ts
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

type SupabaseAdmin = ReturnType<typeof createClient>;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function uniq(values: Array<string | null | undefined>) {
  return [...new Set(values.filter((value): value is string => !!value))];
}

function chunk<T>(items: T[], size = 100) {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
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

async function selectIds(
  admin: SupabaseAdmin,
  table: string,
  column: string,
  value: string,
) {
  const { data, error } = await admin.from(table).select("id").eq(column, value);
  if (error) throw new Error(`Failed selecting ${table}.${column}: ${error.message}`);
  return uniq((data || []).map((row: { id?: string | null }) => row.id));
}

async function selectRows<T>(
  query: PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  label: string,
) {
  const { data, error } = await query;
  if (error) throw new Error(`Failed selecting ${label}: ${error.message}`);
  return data || [];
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

async function deleteIn(
  admin: SupabaseAdmin,
  table: string,
  column: string,
  values: string[],
) {
  const ids = uniq(values);
  for (const part of chunk(ids)) {
    if (!part.length) continue;
    const { error } = await admin.from(table).delete().in(column, part);
    if (error) throw new Error(`Failed deleting ${table}.${column}: ${error.message}`);
  }
}

async function updateIn(
  admin: SupabaseAdmin,
  table: string,
  column: string,
  values: string[],
  patch: Record<string, unknown>,
) {
  const ids = uniq(values);
  for (const part of chunk(ids)) {
    if (!part.length) continue;
    const { error } = await admin.from(table).update(patch).in(column, part);
    if (error) throw new Error(`Failed updating ${table}.${column}: ${error.message}`);
  }
}

async function removeStorageFiles(
  admin: SupabaseAdmin,
  bucket: string,
  paths: string[],
  warnings: string[],
) {
  const cleanPaths = uniq(paths.map((path) => String(path || "").trim()));
  for (const part of chunk(cleanPaths)) {
    if (!part.length) continue;
    const { error } = await admin.storage.from(bucket).remove(part);
    if (error) {
      warnings.push(`Storage cleanup warning for ${bucket}: ${error.message}`);
    }
  }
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
      edge_function: "delete-account",
      profile_kept_for_history: true,
    },
  });

  if (error) {
    params.warnings.push(`Deleted accounts log warning: ${error.message}`);
  }
}

async function softDeleteTeacherAccount(
  admin: SupabaseAdmin,
  userId: string,
  originalEmail: string | null | undefined,
  warnings: string[],
) {
  const nowIso = new Date().toISOString();
  const deletedEmail = `deleted-teacher-${userId}@deleted.evo-english.local`;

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
    Teacher deletion is intentionally conservative.
    Students keep assignment history, files, comments, templates and vocabulary
    modules that were already sent to them. We only detach the teacher account
    from active students and remove account/billing/private operational data.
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
    return new Response(JSON.stringify({ error: "Delete failed", details: delErr.message }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  await logDeletedTeacherAccount(admin, {
    userId,
    originalEmail,
    deletedEmail,
    detachedStudents: linkedStudents,
    preserved,
    warnings,
  });

  return new Response(
    JSON.stringify({
      ok: true,
      mode: "teacher_safe_delete",
      detached_students: linkedStudents,
      preserved,
      warnings,
    }),
    {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    },
  );
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
    const ANON = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

    if (!SUPABASE_URL || !ANON || !SRK) {
      return new Response(
        JSON.stringify({
          error: "Missing env vars",
          hasUrl: !!SUPABASE_URL,
          hasAnon: !!ANON,
          hasServiceRole: !!SRK,
        }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    const authHeader = req.headers.get("Authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) {
      return new Response(JSON.stringify({ error: "Missing bearer token" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // 1) User client: validate token + get user id
    const userClient = createClient(SUPABASE_URL, ANON, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });

    const { data: u, error: uErr } = await userClient.auth.getUser();
    if (uErr || !u?.user) {
      return new Response(JSON.stringify({ error: "Invalid session", details: uErr?.message }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const userId = u.user.id;

    // 2) Admin client: privileged deletes + delete user
    const admin = createClient(SUPABASE_URL, SRK, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${SRK}` } },
    });

    const warnings: string[] = [];

    const { data: profile, error: profileErr } = await admin
      .from("profiles")
      .select("id, role, email")
      .eq("id", userId)
      .maybeSingle();

    if (profileErr) {
      throw new Error(`Failed reading profile: ${profileErr.message}`);
    }

    if (profile?.role === "teacher") {
      return await softDeleteTeacherAccount(admin, userId, profile.email, warnings);
    }

    // ===== Collect user-owned / user-linked records before deleting children =====
    const [
      personalModuleIds,
      teacherAssignmentIds,
      teacherTemplateIds,
      classroomModuleIds,
      teacherLiveSessionIds,
      studentLiveSessionIds,
      participantRows,
      teacherAssignmentResourceRows,
      studentSubmissionRows,
      liveMessageRowsBySender,
    ] = await Promise.all([
      selectIds(admin, "modules", "user_id", userId),
      selectIds(admin, "assignments", "teacher_id", userId),
      selectIds(admin, "assignment_templates", "teacher_id", userId),
      selectIds(admin, "classroom_vocab_modules", "teacher_id", userId),
      selectIds(admin, "live_sessions", "teacher_id", userId),
      selectIds(admin, "live_sessions", "student_id", userId),
      selectRows<{ session_id: string }>(
        admin.from("live_session_participants").select("session_id").eq("user_id", userId),
        "live_session_participants",
      ),
      selectRows<{ file_path: string | null }>(
        admin.from("assignment_resources").select("file_path").eq("teacher_id", userId),
        "assignment_resources",
      ),
      selectRows<{ file_path: string | null }>(
        admin.from("assignment_submissions").select("file_path").eq("student_id", userId),
        "assignment_submissions",
      ),
      selectRows<{ file_path: string | null }>(
        admin.from("live_session_messages").select("file_path").eq("sender_user_id", userId),
        "live_session_messages",
      ),
    ]);

    const liveSessionIds = uniq([
      ...teacherLiveSessionIds,
      ...studentLiveSessionIds,
      ...participantRows.map((row) => row.session_id),
    ]);

    const [
      assignmentResourceRows,
      assignmentSubmissionRows,
      liveMessageRowsBySession,
      classroomAssignmentsAsTeacher,
      classroomAssignmentsAsStudent,
      classroomAssignmentRows,
      classroomCardRows,
    ] = await Promise.all([
      teacherAssignmentIds.length
        ? selectRows<{ file_path: string | null }>(
          admin.from("assignment_resources").select("file_path").in("assignment_id", teacherAssignmentIds),
          "assignment_resources by assignment",
        )
        : Promise.resolve([]),
      teacherAssignmentIds.length
        ? selectRows<{ file_path: string | null }>(
          admin.from("assignment_submissions").select("file_path").in("assignment_id", teacherAssignmentIds),
          "assignment_submissions by assignment",
        )
        : Promise.resolve([]),
      liveSessionIds.length
        ? selectRows<{ file_path: string | null }>(
          admin.from("live_session_messages").select("file_path").in("session_id", liveSessionIds),
          "live_session_messages by session",
        )
        : Promise.resolve([]),
      selectRows<{ id: string }>(
        admin.from("classroom_vocab_assignments").select("id").eq("teacher_id", userId),
        "classroom_vocab_assignments as teacher",
      ),
      selectRows<{ id: string }>(
        admin.from("classroom_vocab_assignments").select("id").eq("student_id", userId),
        "classroom_vocab_assignments as student",
      ),
      classroomModuleIds.length
        ? selectRows<{ id: string }>(
          admin.from("classroom_vocab_assignments").select("id").in("module_id", classroomModuleIds),
          "classroom_vocab_assignments by module",
        )
        : Promise.resolve([]),
      classroomModuleIds.length
        ? selectRows<{ id: string }>(
          admin.from("classroom_vocab_cards").select("id").in("module_id", classroomModuleIds),
          "classroom_vocab_cards by module",
        )
        : Promise.resolve([]),
    ]);

    const classroomAssignmentIds = uniq([
      ...classroomAssignmentsAsTeacher.map((row) => row.id),
      ...classroomAssignmentsAsStudent.map((row) => row.id),
      ...classroomAssignmentRows.map((row) => row.id),
    ]);
    const classroomCardIds = uniq(classroomCardRows.map((row) => row.id));

    await Promise.all([
      removeStorageFiles(
        admin,
        "assignment-resources",
        [
          ...teacherAssignmentResourceRows.map((row) => row.file_path || ""),
          ...assignmentResourceRows.map((row) => row.file_path || ""),
        ],
        warnings,
      ),
      removeStorageFiles(
        admin,
        "assignment-submissions",
        [
          ...studentSubmissionRows.map((row) => row.file_path || ""),
          ...assignmentSubmissionRows.map((row) => row.file_path || ""),
        ],
        warnings,
      ),
      removeStorageFiles(
        admin,
        "live-chat-files",
        [
          ...liveMessageRowsBySender.map((row) => row.file_path || ""),
          ...liveMessageRowsBySession.map((row) => row.file_path || ""),
        ],
        warnings,
      ),
    ]);

    // ===== Delete student/teacher dashboard children first =====
    await deleteEq(admin, "assignment_comments", "author_id", userId);
    await deleteEq(admin, "assignment_comments", "student_id", userId);
    await deleteIn(admin, "assignment_comments", "assignment_id", teacherAssignmentIds);

    await deleteEq(admin, "assignment_submissions", "student_id", userId);
    await deleteIn(admin, "assignment_submissions", "assignment_id", teacherAssignmentIds);

    await deleteEq(admin, "assignment_recipients", "student_id", userId);
    await updateIn(admin, "assignment_recipients", "reviewed_by", [userId], { reviewed_by: null });
    await deleteIn(admin, "assignment_recipients", "assignment_id", teacherAssignmentIds);

    await deleteEq(admin, "assignment_resources", "teacher_id", userId);
    await deleteIn(admin, "assignment_resources", "assignment_id", teacherAssignmentIds);

    await deleteIn(admin, "assignments", "id", teacherAssignmentIds);
    await updateIn(admin, "assignments", "cards_module_id", personalModuleIds, { cards_module_id: null });
    await updateIn(admin, "assignments", "template_id", teacherTemplateIds, { template_id: null });
    await deleteIn(admin, "assignment_templates", "id", teacherTemplateIds);

    // ===== Delete classroom vocabulary teacher/student data =====
    await deleteEq(admin, "classroom_vocab_card_progress", "student_id", userId);
    await deleteIn(admin, "classroom_vocab_card_progress", "assignment_id", classroomAssignmentIds);
    await deleteIn(admin, "classroom_vocab_card_progress", "card_id", classroomCardIds);

    await deleteEq(admin, "classroom_vocab_assignments", "student_id", userId);
    await deleteEq(admin, "classroom_vocab_assignments", "teacher_id", userId);
    await deleteIn(admin, "classroom_vocab_assignments", "module_id", classroomModuleIds);

    await deleteIn(admin, "classroom_vocab_cards", "module_id", classroomModuleIds);
    await deleteIn(admin, "classroom_vocab_modules", "id", classroomModuleIds);

    // ===== Delete live lesson data =====
    await deleteEq(admin, "live_session_messages", "sender_user_id", userId);
    await deleteIn(admin, "live_session_messages", "session_id", liveSessionIds);

    await deleteEq(admin, "live_session_participants", "user_id", userId);
    await deleteIn(admin, "live_session_participants", "session_id", liveSessionIds);

    await deleteEq(admin, "live_sessions", "teacher_id", userId);
    await deleteEq(admin, "live_sessions", "student_id", userId);

    // ===== Delete account, billing and self-study data =====
    await deleteEq(admin, "teacher_students", "student_id", userId);
    await deleteEq(admin, "teacher_students", "teacher_id", userId);

    await deleteEq(admin, "teacher_payments", "teacher_id", userId);
    await deleteEq(admin, "teacher_subscriptions", "teacher_id", userId);

    await deleteEq(admin, "cards", "user_id", userId);
    await deleteEq(admin, "modules", "user_id", userId);
    await deleteEq(admin, "telemetry_events", "user_id", userId);
    await deleteEq(admin, "user_emails", "user_id", userId);
    await deleteEq(admin, "user_learning_events", "user_id", userId);
    await deleteEq(admin, "user_lesson_progress", "user_id", userId);
    await deleteEq(admin, "user_nudge_log", "user_id", userId);

    await deleteEq(admin, "profiles", "id", userId);

    // ===== Finally delete auth user =====
    const { error: delErr } = await admin.auth.admin.deleteUser(userId);
    if (delErr) {
      return new Response(JSON.stringify({ error: "Delete failed", details: delErr.message }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ ok: true, warnings }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: "Unhandled error", details: String(err) }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
