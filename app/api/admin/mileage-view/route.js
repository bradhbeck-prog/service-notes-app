import { mileageAccess, mileageAssigned, mileageJson as json } from "../../../../lib/mileage-access.js";
import { mileagePilotAllows } from "../../../../lib/mileage-pilot.mjs";
import { uuid } from "../../../../lib/mileage.mjs";
import { googleMileageAllowed } from "../../../../lib/google-mileage-lookup.mjs";
import { loadCleAccountName } from "../../../../lib/cle-account-name.mjs";
import { listStandaloneMileageGoals, workerMileageEnrollment, workerMileageToolsEnabled } from "../../../../lib/mileage-worker-tools.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const unavailable = () => json({ error: "The mileage view is temporarily unavailable." }, 503);

// Read-only: the administrator retains their own session. No preview request
// goes through a worker/CLE write endpoint and no impersonation token exists.
export async function GET(request) {
  const query = new URL(request.url).searchParams;
  const id = query.get("participantId"), workerId = query.get("workerId");
  const way = query.get("view");
  if (!["cle", "worker"].includes(way) || (way === "worker" && !uuid(workerId))) {
    return json({ error: "Choose a valid account view." }, 400);
  }
  const ctx = await mileageAccess(request, id, "admin");
  if (ctx.response) return ctx.response;
  const { db, participant } = ctx;
  if (!await mileagePilotAllows(db, id)) return json({ ready: false });
  if (way === "worker") {
    if (!await mileageAssigned(db, id, workerId)) return json({ error: "Choose an assigned worker." }, 403);
    const profile = await db.from("workers").select("id,name").eq("id", workerId).eq("active", true).maybeSingle();
    if (profile.error) return unavailable();
    if (!profile.data) return json({ error: "That worker is no longer active." }, 404);
    const enrollment = await workerMileageEnrollment({ db, participant, worker: profile.data });
    if (enrollment.error) return unavailable();
    if (!enrollment.ready) return json({ ready: false, workerName: profile.data.name });
    const [goals, routes] = await Promise.all([listStandaloneMileageGoals(ctx), sharedRoutes(db, id)]);
    if (goals.error || routes.error) return unavailable();
    return json({ ready: true, workerName: profile.data.name, settings: {
      ready: true, enabled: true, home: enrollment.home, goals: goals.data || [], routes: [],
      previewRoutes: routes.data || [], googleLookup: googleMileageAllowed("worker", { participant, worker: profile.data }),
    }, standalone: workerMileageToolsEnabled() });
  }

  const page = query.get("page") ?? "0";
  if (!/^\d{1,5}$/.test(page)) return json({ error: "Choose a valid history page." }, 400);
  const [configuration, signer, goals, routes] = await Promise.all([
    db.from("mileage_participants").select("enabled,home_address,ppl_auto_send").eq("participant_id", id).maybeSingle(),
    loadCleAccountName(db, participant, true), listStandaloneMileageGoals(ctx), sharedRoutes(db, id),
  ]);
  if (configuration.error || signer.error || goals.error || routes.error) return unavailable();
  const settings = configuration.data;
  if (!settings) return json({ ready: false });
  const hasCle = uuid(participant.cle_auth_user_id);
  const offset = Number(page) * 20;
  const sources = workerMileageToolsEnabled() ? "source.eq.worker,source.eq.worker-standalone" : "source.eq.worker";
  const sourceFilter = hasCle ? `${sources},and(source.eq.cle,cle_signed_by.eq.${participant.cle_auth_user_id})` : sources;
  const [pending, standalone, history] = await Promise.all([
    db.from("mileage_logs").select("note_id,service_date,trips,worker_identity").eq("participant_id", id)
      .is("cle_signed_at", null).order("service_date", { ascending: false }).limit(150),
    workerMileageToolsEnabled()
      ? db.from("mileage_worker_claims").select("id,service_date,trips,worker_identity").eq("participant_id", id)
        .is("cle_signed_at", null).order("service_date", { ascending: false }).limit(150) : { data: [] },
    db.from("mileage_signed_history").select("note_id,source,service_date,claimant_name,trips,cle_signed_at,delivery_status")
      .eq("participant_id", id).or(sourceFilter).order("cle_signed_at", { ascending: false }).order("note_id").order("source")
      .range(offset, offset + 20),
  ]);
  if (pending.error || standalone.error || history.error) return unavailable();
  const namedLog = ({ worker_identity, id: standaloneId, ...log }) => ({
    ...log, source: standaloneId ? "worker-standalone" : "worker", note_id: standaloneId || log.note_id,
    workerName: [worker_identity?.first_name, worker_identity?.last_name].filter(Boolean).join(" ") || "Worker",
  });
  return json({
    ready: true, enabled: settings.enabled === true, emailEnabled: process.env.DREAMNOTE_PPL_MILEAGE_EMAIL === "true" && settings.ppl_auto_send === true,
    logs: [...pending.data, ...standalone.data].map(namedLog).sort((a, b) => b.service_date.localeCompare(a.service_date)),
    history: history.data.slice(0, 20).map(({ claimant_name, ...log }) => ({ ...log, workerName: claimant_name })),
    more: history.data.length > 20, cleSigningName: signer.name, previewRoutes: routes.data || [],
    standalone: signer.pplId ? { home: settings.home_address, goals: goals.data || [], previewRoutes: routes.data || [],
      googleLookup: googleMileageAllowed("cle", { participant, user: { id: participant.cle_auth_user_id } }) } : null,
  });
}

function sharedRoutes(db, participantId) {
  return db.from("mileage_saved_routes").select("id,label,origin,destination,distance")
    .eq("participant_id", participantId).order("label").order("destination");
}
