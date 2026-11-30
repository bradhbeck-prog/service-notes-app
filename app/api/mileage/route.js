import { mileageAccess, mileageAssigned, mileageJson as json } from "../../../lib/mileage-access.js";
import { clean, mileageAddressKey, normalizeDraftTrips, uuid, wholeMiles } from "../../../lib/mileage.mjs";
import { normalizeMileageSignature } from "../../../lib/mileage-signature.mjs";
import { mileagePdf } from "../../../lib/mileage-pdf.mjs";
import { deliverMileage, mileageFilename, mileagePplEmailEnabled } from "../../../lib/mileage-email.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const unavailable = () => json({ error: "Mileage is temporarily unavailable." }, 503);
const bad = (error, status = 400) => json({ error }, status);
const setupCols = "first_name,last_name,ppl_id,home_address,enabled";
const listCols = "note_id,service_date,worker_identity,worker_signed_at,trips,cle_signed_at,delivery_status";

async function cleSigningName(db, participantId, cleUserId) {
  if (!cleUserId) return { name: "", available: true };
  const { data, error } = await db.from("mileage_participants").select("cle_printed_name")
    .eq("participant_id", participantId).eq("cle_signer_user_id", cleUserId).maybeSingle();
  // Older preview databases can still approve with a manually entered name.
  return { name: clean(data?.cle_printed_name), available: !error };
}

async function draftExists(ctx, id) {
  if (!uuid(id)) return false;
  const { data } = await ctx.db.from("service_notes").select("id").eq("id", id)
    .eq("worker_id", ctx.worker.id).eq("participant_id", ctx.participant.id).eq("status", "draft").maybeSingle();
  return Boolean(data);
}

export async function GET(request) {
  const query = new URL(request.url).searchParams;
  const role = query.get("role"), id = query.get("participantId");
  const ctx = await mileageAccess(request, id, role);
  if (ctx.response) return ctx.response;
  const { db, worker } = ctx;
  if (role === "admin") {
    const workerId = query.get("workerId");
    if (workerId) {
      if (!await mileageAssigned(db, id, workerId)) return bad("Choose an assigned worker.", 403);
      const { data, error } = await db.from("mileage_workers").select("first_name,last_name,ppl_id")
        .eq("workspace_id", ctx.participant.workspace_id).eq("worker_id", workerId).maybeSingle();
      return error ? unavailable() : json({ worker: data });
    }
    const [configuration, savedRoutes, signer] = await Promise.all([
      db.from("mileage_participants").select(setupCols).eq("participant_id", id).maybeSingle(),
      db.from("mileage_saved_routes").select("id,origin,destination,label,distance").eq("participant_id", id).order("label").order("destination"),
      cleSigningName(db, id, ctx.participant.cle_auth_user_id),
    ]);
    return configuration.error || savedRoutes.error ? unavailable() : json({
      setup: configuration.data, savedRoutes: savedRoutes.data,
      cleSigningName: signer.name, cleNameSetupAvailable: signer.available, cleAccountId: ctx.participant.cle_auth_user_id,
    });
  }
  if (role === "worker") {
    const noteId = query.get("noteId");
    const [configuration, enrollment] = await Promise.all([
      db.from("mileage_participants").select("enabled,home_address").eq("participant_id", id).maybeSingle(),
      db.from("mileage_workers").select("worker_id").eq("workspace_id", ctx.participant.workspace_id).eq("worker_id", worker.id).maybeSingle(),
    ]);
    if (configuration.error || enrollment.error) return unavailable();
    let trips = [];
    if (noteId && await draftExists(ctx, noteId)) {
      const { data, error } = await db.from("mileage_drafts").select("trips").eq("note_id", noteId).maybeSingle();
      if (error) return unavailable();
      trips = data?.trips || [];
    }
    const enabled = configuration.data?.enabled === true;
    return json({
      enabled, ready: enabled && Boolean(enrollment.data),
      home: enabled && enrollment.data ? configuration.data.home_address : "",
      trips,
    });
  }
  if (role !== "cle") return bad("Invalid access.", 403);
  const noteId = query.get("pdf");
  if (noteId) {
    if (!uuid(noteId)) return bad("Invalid mileage log.");
    const { data, error } = await db.from("mileage_logs").select("service_date,participant_identity,signed_pdf")
      .eq("participant_id", id).eq("note_id", noteId).maybeSingle();
    if (error) return unavailable();
    if (!data?.signed_pdf) return bad("No approved mileage PDF is available.", 404);
    return new Response(Buffer.from(data.signed_pdf, "base64"), { headers: {
      "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${mileageFilename(data)}"`,
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    } });
  }
  const [config, pending, signed, signer] = await Promise.all([
    db.from("mileage_participants").select("enabled").eq("participant_id", id).maybeSingle(),
    db.from("mileage_logs").select(listCols).eq("participant_id", id).is("cle_signed_at", null).order("service_date", { ascending: false }).limit(150),
    db.from("mileage_logs").select(listCols).eq("participant_id", id).not("cle_signed_at", "is", null).order("cle_signed_at", { ascending: false }).limit(30),
    cleSigningName(db, id, ctx.user.id),
  ]);
  if (config.error || pending.error || signed.error) return unavailable();
  const logs = [...pending.data, ...signed.data].map(({ worker_identity, ...log }) => ({
    ...log, workerName: `${worker_identity.first_name} ${worker_identity.last_name}`,
  }));
  return json({
    ready: Boolean(config.data), enabled: config.data?.enabled === true, logs,
    cleSigningName: signer.name, emailEnabled: mileagePplEmailEnabled(),
  });
}

function validIdentity(body) {
  const first_name = clean(body.firstName), last_name = clean(body.lastName), ppl_id = clean(body.pplId);
  if (!first_name || first_name.length > 65 || !last_name || last_name.length > 65 || !/^[a-z0-9-]{1,30}$/i.test(ppl_id)) return null;
  if (/[\r\n<>]/.test(first_name + last_name)) return null;
  return { first_name, last_name, ppl_id };
}

export async function POST(request) {
  let body;
  try { body = await request.json(); } catch { return bad("Invalid mileage request."); }
  if (!body || typeof body !== "object") return bad("Invalid mileage request.");
  const { participantId: id, action } = body;
  const role = ["participant-setup", "worker-setup", "save-route", "remove-route", "cle-signing-name"].includes(action) ? "admin"
    : ["draft", "suggestions"].includes(action) ? "worker" : "cle";
  const ctx = await mileageAccess(request, id, role);
  if (ctx.response) return ctx.response;
  const { db, user } = ctx;
  if (role === "admin") {
    if (action === "cle-signing-name") {
      const linkedCle = ctx.participant.cle_auth_user_id;
      if (!linkedCle) return bad("Link a CLE account before saving a signing name.");
      if (body.cleAccountId !== linkedCle) return bad("The linked CLE changed. Reload before saving the signing name.", 409);
      const name = clean(body.name);
      if (typeof body.name !== "string" || (name && (name.length < 2 || name.length > 130 || /[\r\n<>]/.test(name)))) {
        return bad("Enter the CLE’s full name as it appears with PPL, or leave it blank to clear it.");
      }
      const { data, error } = await db.from("mileage_participants").update({
        cle_printed_name: name || null, cle_signer_user_id: name ? linkedCle : null,
      }).eq("participant_id", id).select("participant_id").maybeSingle();
      if (error?.code === "PGRST204" || error?.code === "42703") return bad("Install the mileage signing-name database update first.", 503);
      if (error) return unavailable();
      if (!data) return bad("Save the participant’s mileage setup first.");
      return json({ message: name ? "CLE signing name saved." : "CLE signing name cleared." });
    }
    if (action === "remove-route") {
      if (!uuid(body.routeId)) return bad("Choose a saved route.");
      const { error } = await db.from("mileage_saved_routes").delete().eq("participant_id", id).eq("id", body.routeId);
      return error ? unavailable() : json({ message: "Common route removed." });
    }
    if (action === "save-route") {
      const origin = clean(body.origin), destination = clean(body.destination);
      const origin_key = mileageAddressKey(origin), destination_key = mileageAddressKey(destination);
      const label = clean(body.label), distance = clean(body.distance);
      if (!origin_key || !destination_key || origin_key === destination_key || origin.length > 180 || destination.length > 180) {
        return bad("Enter different pickup and destination addresses (up to 180 characters each).");
      }
      if (label.length > 80 || wholeMiles(distance) === null) return bad("Enter a positive distance in miles and a name of up to 80 characters.");
      const route = { participant_id: id, origin, destination, origin_key, destination_key, label, distance };
      const result = body.routeId
        ? uuid(body.routeId)
          ? await db.from("mileage_saved_routes").update(route).eq("participant_id", id).eq("id", body.routeId).select("id").maybeSingle()
          : null
        : await db.from("mileage_saved_routes").upsert(route, { onConflict: "participant_id,origin_key,destination_key" }).select("id").maybeSingle();
      if (!result) return bad("Choose a valid route.");
      if (result.error?.code === "23505") return bad("That pickup and destination are already saved as another common route.", 409);
      return result.error ? unavailable() : result.data ? json({ message: "Common route saved." }) : bad("This common route no longer exists.", 404);
    }
    const identity = validIdentity(body);
    if (!identity) return bad("Enter first name, last name and a valid PPL ID.");
    if (action === "participant-setup") {
      const home_address = clean(body.homeAddress);
      if (!home_address || home_address.length > 180) return bad("Enter the participant’s full home address (up to 180 characters).");
      const { error } = await db.from("mileage_participants").upsert(
        { participant_id: id, ...identity, home_address }, { defaultToNull: false });
      return error ? unavailable() : json({ message: "Participant mileage setup saved." });
    }
    if (!await mileageAssigned(db, id, body.workerId)) return bad("Choose an assigned worker.", 403);
    const { error } = await db.from("mileage_workers").upsert({
      workspace_id: ctx.participant.workspace_id, worker_id: body.workerId, ...identity,
    });
    return error ? unavailable() : json({ message: "Worker mileage setup saved." });
  }
  if (action === "suggestions") {
    const origin = clean(body.origin), destination = clean(body.destination);
    if (!origin || origin.length > 180 || destination.length > 180) return bad("Enter a pickup address.");
    const lookUpRoutes = (pickup, dropOff) => db.rpc("dreamnote_mileage_route_suggestions", {
      p_participant_id: id, p_worker_id: ctx.worker.id, p_user_id: user.id,
      p_origin: pickup, p_destination: dropOff,
    });
    const { data, error } = await lookUpRoutes(origin, destination);
    if (error) return unavailable();
    const rows = data || [];
    const route = row => ({
      address: row.destination, distance: wholeMiles(row.distance) === null ? null : row.distance,
      label: row.label, source: row.from_approved_log ? "approved" : "admin",
    });
    const approved = rows.filter(row => !row.saved).slice(0, 10);
    const saved = rows.filter(row => row.saved);
    const match = rows.find(row => row.matches_destination && wholeMiles(row.distance) !== null);
    let returnDistance = null;
    if (!match && destination && mileageAddressKey(origin) !== mileageAddressKey(destination)) {
      const { data: setup } = await db.from("mileage_participants").select("home_address")
        .eq("participant_id", id).eq("enabled", true).maybeSingle();
      if (mileageAddressKey(setup?.home_address) === mileageAddressKey(destination)) {
        const { data: outbound } = await lookUpRoutes(destination, origin);
        returnDistance = outbound?.find(row => row.matches_destination && wholeMiles(row.distance) !== null)?.distance ?? null;
      }
    }
    return json({ recent: approved.map(route), saved: saved.map(route), match: match ? route(match) : null, returnDistance });
  }
  if (action === "draft") {
    const trips = normalizeDraftTrips(body.trips);
    if (!trips || !uuid(body.noteId)) return bad("No matching draft to save mileage to.");
    const { data, error } = await db.rpc("dreamnote_save_mileage_draft", {
      p_note_id: body.noteId, p_participant_id: id, p_worker_id: ctx.worker.id, p_trips: trips,
    });
    return error ? unavailable() : data ? json({ saved: true }) : bad("This draft is no longer editable.", 409);
  }
  if (action === "toggle") {
    if (typeof body.enabled !== "boolean") return bad("Choose whether to allow mileage.");
    const { data, error } = await db.from("mileage_participants").update({ enabled: body.enabled }).eq("participant_id", id).select("enabled").maybeSingle();
    return error ? unavailable() : !data ? bad("Ask your administrator to finish mileage setup first.") : json({ enabled: data.enabled });
  }
  if (!["approve", "retry"].includes(action) || !uuid(body.noteId)) return bad("Invalid mileage action.");
  const { data: log, error } = await db.from("mileage_logs").select("*").eq("participant_id", id).eq("note_id", body.noteId).maybeSingle();
  if (error) return unavailable();
  if (!log) return bad("Mileage log not found.", 404);
  if (action === "retry") {
    if (log.delivery_status !== "sending" || log.cle_signed_by !== user.id) return bad("This log is not awaiting email confirmation.", 409);
    return json({ message: await deliverMileage(db, log) });
  }
  if (log.cle_signed_at) return bad("This log is already signed. Refresh to see its status.", 409);
  const name = clean(body.name);
  if (name.length < 2 || name.length > 130 || /[\r\n]/.test(name) || body.attested !== true) {
    return bad("Enter your name and check the mileage certification.");
  }
  const signatureImage = normalizeMileageSignature(body.signature);
  if (!signatureImage) return bad("The drawn signature image could not be read. Clear only the signature and draw it again.");
  if (mileagePplEmailEnabled() && (!user.email || !user.email_confirmed_at)) return bad("A verified email is needed to copy you on the PPL email.");
  const signed = { cle_name: name, cle_signature: signatureImage, cle_signed_by: user.id,
    cle_signed_at: new Date().toISOString(), cle_delivery_email: user.email_confirmed_at ? user.email : null };
  let pdf;
  try { pdf = await mileagePdf({ ...log, ...signed }); }
  catch { return bad("The mileage PDF could not be prepared. No approval or email was recorded. Contact your administrator.", 422); }
  const saved = await db.from("mileage_logs").update({ ...signed, signed_pdf: pdf.toString("base64") })
    .eq("participant_id", id).eq("note_id", body.noteId).is("cle_signed_at", null).select("*").maybeSingle();
  if (saved.error || !saved.data) return bad("The approval could not be saved. Refresh before trying again.", 409);
  return json({ message: await deliverMileage(db, saved.data) });
}
