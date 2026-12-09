import { clean, mileageAddressKey, uuid, wholeMiles } from "./mileage.mjs";

export const workerMileageToolsEnabled = () => process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED === "true";
export const personalRouteFields = "id,label,origin,destination,distance";

export function listStandaloneMileageGoals({ db, participant }) {
  return db.from("participant_goals").select("id,goal_label").eq("participant_id", participant.id)
    .eq("active", true).eq("show_in_worker_mileage", true).order("goal_label");
}

export async function workerMileageEnrollment({ db, participant, worker }) {
  const [setup, profile] = await Promise.all([
    db.from("mileage_participants").select("enabled,home_address").eq("participant_id", participant.id).maybeSingle(),
    db.from("mileage_workers").select("worker_id").eq("workspace_id", participant.workspace_id).eq("worker_id", worker.id).maybeSingle(),
  ]);
  return { error: setup.error || profile.error, ready: setup.data?.enabled === true && Boolean(profile.data),
    home: setup.data?.home_address || "" };
}

export function listPersonalMileageRoutes({ db, participant, worker }) {
  return db.from("mileage_worker_saved_routes").select(personalRouteFields)
    .eq("participant_id", participant.id).eq("worker_id", worker.id).order("label").order("destination");
}

export function listOwnedSharedMileageRoutes({ db, participant, worker }) {
  return db.from("mileage_saved_routes").select(personalRouteFields)
    .eq("participant_id", participant.id).eq("created_by_worker_id", worker.id).order("label").order("destination");
}

export function parsePersonalMileageRoute(body) {
  const origin = clean(body?.origin), destination = clean(body?.destination);
  const label = clean(body?.label), distance = clean(body?.distance);
  const origin_key = mileageAddressKey(origin), destination_key = mileageAddressKey(destination);
  if (!origin || !destination || origin.length > 180 || destination.length > 180 || origin_key === destination_key
    || /[\x00-\x1f\x7f<>]/.test(origin + destination)) {
    return { error: "Enter two different street addresses (up to 180 characters each)." };
  }
  if (label.length > 80 || /[\x00-\x1f\x7f<>]/.test(label) || wholeMiles(distance) === null) {
    return { error: "Enter a positive distance and a route name of up to 80 characters." };
  }
  if (body.routeId && !uuid(body.routeId)) return { error: "Choose a valid route." };
  return { route: { origin, destination, origin_key, destination_key, label, distance } };
}
