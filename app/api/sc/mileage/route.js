import { createClient } from "@supabase/supabase-js";
import { uuid } from "../../../../lib/mileage.mjs";
import { getParticipantInitials } from "../../../../lib/note-filenames.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (data, status = 200) => Response.json(data, { status, headers });
const unavailable = () => json({ error: "Signed mileage is temporarily unavailable." }, 503);
const sources = new Map([
  ["worker", ["mileage_logs", "note_id"]],
  ["worker-standalone", ["mileage_worker_claims", "id"]],
  ["cle", ["mileage_cle_logs", "id"]],
]);
const pageSize = 25;

export async function GET(request) {
  const query = new URL(request.url).searchParams;
  const participantId = query.get("participantId"), pdf = query.get("pdf");
  const source = query.get("source"), page = query.get("page") ?? "0";
  if (!uuid(participantId) || !/^\d{1,4}$/.test(page) || (pdf !== null && (!uuid(pdf) || !sources.has(source)))) {
    return json({ error: "Choose a valid participant or mileage log." }, 400);
  }
  const token = request.headers.get("authorization")?.match(/^Bearer ([^\s]+)$/)?.[1];
  if (!token) return json({ error: "Sign in again before opening mileage." }, 401);
  const { NEXT_PUBLIC_SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;
  if (!url || !key) return unavailable();
  const db = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data: { user }, error: authError } = await db.auth.getUser(token);
  if (authError || !user) return json({ error: "Your login has expired. Sign in again." }, 401);
  const { data: profile, error: profileError } = await db.from("support_coordinators")
    .select("id,workspace_id").eq("auth_user_id", user.id).eq("active", true).maybeSingle();
  if (profileError) return unavailable();
  const denied = () => json({ error: "This account does not have mileage access for this participant." }, 403);
  if (!profile) return denied();
  const [assignment, participant] = await Promise.all([
    db.from("support_coordinator_participants").select("can_view_mileage").eq("support_coordinator_id", profile.id)
      .eq("participant_id", participantId).maybeSingle(),
    db.from("participants").select("id,name").eq("id", participantId).eq("workspace_id", profile.workspace_id).eq("active", true).maybeSingle(),
  ]);
  if (assignment.error || participant.error) return unavailable();
  if (assignment.data?.can_view_mileage !== true || !participant.data) return denied();

  if (pdf !== null) {
    const [table, idColumn] = sources.get(source);
    const { data: log, error } = await db.from(table).select("service_date,signed_pdf")
      .eq("participant_id", participantId).eq(idColumn, pdf).not("cle_signed_at", "is", null).maybeSingle();
    if (error) return unavailable();
    if (!log?.signed_pdf) return json({ error: "No signed mileage PDF is available for this log." }, 404);
    const initials = getParticipantInitials(participant.data.name) || "Participant";
    return new Response(Buffer.from(log.signed_pdf, "base64"), { headers: {
      ...headers, "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${initials}-${log.service_date}-Mileage-Log.pdf"`,
    } });
  }
  const offset = Number(page) * pageSize;
  const { data: logs, error } = await db.from("mileage_signed_history").select("note_id,source,service_date,claimant_name,cle_signed_at,delivery_status")
    .eq("participant_id", participantId).in("source", [...sources.keys()]).not("cle_signed_at", "is", null)
    .order("cle_signed_at", { ascending: false }).order("note_id").order("source").range(offset, offset + pageSize);
  if (error) return unavailable();
  return json({ logs: logs.slice(0, pageSize), more: logs.length > pageSize });
}
