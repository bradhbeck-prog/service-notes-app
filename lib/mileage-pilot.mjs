// Production is restricted to the server-managed pilot roster. A local
// practice database may omit that roster; it is never a production override.
export async function mileagePilotAllows(db, participantId, env = process.env) {
  if (env.VERCEL_ENV !== "production" && env.DREAMNOTE_MILEAGE_PILOT_ONLY !== "true") return true;
  const { data, error } = await db.from("mileage_pilot_participants").select("participant_id")
    .eq("participant_id", participantId).maybeSingle();
  return !error && Boolean(data);
}
