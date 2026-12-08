import { mileageAccess, mileageJson as json } from "../../../../lib/mileage-access.js";
import { clean, uuid, validateTrips } from "../../../../lib/mileage.mjs";
import { normalizeMileageSignature } from "../../../../lib/mileage-signature.mjs";
import { googleMileageAllowed } from "../../../../lib/google-mileage-lookup.mjs";
import { calendarDay, easternShiftDefaults } from "../../../../lib/shift-dates.mjs";
import { listPersonalMileageRoutes, listStandaloneMileageGoals, parsePersonalMileageRoute, workerMileageEnrollment, workerMileageToolsEnabled } from "../../../../lib/mileage-worker-tools.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const bad = (error, status = 400) => json({ error }, status);
const unavailable = () => bad("Mileage is temporarily unavailable.", 503);

async function authorizedTools(request, participantId) {
  if (!workerMileageToolsEnabled()) return { response: bad("Mileage tools are not available.", 404) };
  const ctx = await mileageAccess(request, participantId, "worker");
  if (ctx.response) return ctx;
  const enrollment = await workerMileageEnrollment(ctx);
  if (enrollment.error) return { response: unavailable() };
  if (!enrollment.ready) return { response: bad("Mileage tools are not available for this assignment.", 404) };
  return { ...ctx, home: enrollment.home };
}

export async function GET(request) {
  const query = new URL(request.url).searchParams;
  const ctx = await authorizedTools(request, query.get("participantId"));
  if (ctx.response) return ctx.response;
  if (query.has("status")) return json({ ready: true });
  const [routes, goals] = await Promise.all([listPersonalMileageRoutes(ctx), listStandaloneMileageGoals(ctx)]);
  if (routes.error || goals.error) return unavailable();
  return json({ ready: true, home: ctx.home, goals: goals.data || [], routes: routes.data || [],
    googleLookup: googleMileageAllowed("worker", ctx) });
}

export async function POST(request) {
  let body;
  try { body = await request.json(); } catch { return bad("Invalid mileage request."); }
  if (!body || typeof body !== "object") return bad("Invalid mileage request.");
  const ctx = await authorizedTools(request, body.participantId);
  if (ctx.response) return ctx.response;
  const { db, worker, participant } = ctx;
  const ownRoutes = () => db.from("mileage_worker_saved_routes");
  if (body.action === "save-route") {
    const { route, error } = parsePersonalMileageRoute(body);
    if (error) return bad(error);
    const result = body.routeId
      ? await ownRoutes().update(route).eq("participant_id", participant.id).eq("worker_id", worker.id).eq("id", body.routeId).select("id").maybeSingle()
      : await ownRoutes().insert({ ...route, participant_id: participant.id, worker_id: worker.id }).select("id").maybeSingle();
    if (result.error?.code === "23505") return bad("That direction is already in My saved routes. Edit the existing route.", 409);
    return result.error ? unavailable() : result.data ? json({ message: "Route saved." }) : bad("Your route no longer exists.", 404);
  }
  if (body.action === "remove-route") {
    if (!uuid(body.routeId)) return bad("Choose a saved route.");
    const result = await ownRoutes().delete().eq("participant_id", participant.id).eq("worker_id", worker.id).eq("id", body.routeId).select("id").maybeSingle();
    return result.error ? unavailable() : result.data ? json({ message: "Route removed." }) : bad("Your route no longer exists.", 404);
  }
  if (body.action !== "submit-log") return bad("Invalid mileage action.");
  return submitWorkerClaim(ctx, body);
}

async function submitWorkerClaim({ db, participant, worker, user }, body) {
  const date = clean(body.serviceDate);
  const now = new Date();
  if (!uuid(body.claimId) || calendarDay(date) === null || date > easternShiftDefaults(now).date) {
    return bad("Enter the date the transportation happened. It can’t be in the future.");
  }
  if (body.attested !== true || body.notAlreadyLogged !== true) {
    return bad("Certify the mileage and confirm these trips haven’t already been logged.");
  }
  const signature = normalizeMileageSignature(body.signature);
  if (!signature) return bad("Clear only the signature and draw it again before submitting.");
  const { data: goals, error: goalsError } = await listStandaloneMileageGoals({ db, participant });
  if (goalsError) return unavailable();
  const { trips, error } = validateTrips(body.trips, goals || [], true);
  if (error) return bad(error);
  const result = await db.rpc("dreamnote_create_worker_mileage_claim", {
    p_id: body.claimId, p_participant_id: participant.id, p_worker_id: worker.id, p_user_id: user.id,
    p_service_date: date, p_trips: trips, p_signature: signature, p_signed_at: now.toISOString(),
  });
  if (result.error || !result.data) {
    const prior = await db.from("mileage_worker_claims").select("service_date,trips,worker_signature")
      .eq("id", body.claimId).eq("participant_id", participant.id).eq("worker_id", worker.id).eq("worker_signed_by", user.id).maybeSingle();
    const sameTrips = prior.data?.trips?.length === trips.length && trips.every((trip, index) =>
      ["origin", "destination", "goalId", "purpose", "reportedDistance"].every(k => trip[k] === prior.data.trips[index][k]));
    if (!sameTrips || prior.data.service_date !== date || prior.data.worker_signature !== signature) {
      return bad("The log could not be confirmed. Retry this form or ask your CLE to check for it before starting another.", 409);
    }
  }
  return json({ message: "Mileage log submitted for CLE review. No service note was created and nothing was sent to PPL." });
}
