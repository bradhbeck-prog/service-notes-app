import { createClient } from "@supabase/supabase-js";
import { uuid } from "./mileage.mjs";
import { mileagePilotAllows } from "./mileage-pilot.mjs";
import { googleMileagePracticeWorker } from "./google-mileage-lookup.mjs";

export function mileageJson(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function mileageAccess(request, participantId, role, { allowGooglePractice = false } = {}) {
  const fail = (error, status) => ({ response: mileageJson({ error }, status) });
  if (process.env.DREAMNOTE_MILEAGE_ENABLED !== "true") return fail("Mileage is not available.", 404);
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1];
  if (!token) return fail("Sign in again to use mileage.", 401);
  if (!uuid(participantId)) return fail("Choose a participant.", 400);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return fail("Mileage is not configured.", 503);
  const db = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data: { user }, error } = await db.auth.getUser(token);
  if (error || !user) return fail("Sign in again to use mileage.", 401);
  // Admins need to see setup before they can opt a participant into the pilot.
  // Workers and CLEs still have the roster gate, in addition to their role checks.
  const practiceWorker = role === "worker" && allowGooglePractice ? googleMileagePracticeWorker(participantId) : null;
  const inPilot = role === "admin" || await mileagePilotAllows(db, participantId);
  const missing = () => fail("Mileage is not available.", 404);
  if (!inPilot && !practiceWorker) return missing();
  const { data: participant } = await db.from("participants").select("id, name, cle_auth_user_id, cle_email, workspace_id").eq("id", participantId).eq("active", true).maybeSingle();
  const denied = () => fail("You do not have access to this participant’s mileage.", 403);
  if (!participant) return inPilot ? denied() : missing();
  if (role === "cle") return participant.cle_auth_user_id === user.id ? { db, user, participant } : denied();
  if (role === "admin") {
    const { data } = await db.from("workspace_memberships").select("role").eq("workspace_id", participant.workspace_id)
      .eq("user_id", user.id).eq("active", true).in("role", ["owner", "admin"]).limit(1).maybeSingle();
    return data ? { db, user, participant } : denied();
  }
  if (role === "worker") {
    const { data: worker } = await db.from("workers").select("id").eq("auth_user_id", user.id).eq("active", true).maybeSingle();
    if (!worker || !await mileageAssigned(db, participantId, worker.id)) return inPilot ? denied() : missing();
    if (worker.id === practiceWorker) return { db, user, participant, worker, googlePracticeOnly: true };
    return inPilot ? { db, user, participant, worker } : missing();
  }
  return denied();
}
export async function mileageAssigned(db, participantId, workerId) {
  if (!uuid(workerId)) return false;
  const { data } = await db.from("worker_participants").select("worker_id")
    .eq("participant_id", participantId).eq("worker_id", workerId).maybeSingle();
  return Boolean(data);
}
