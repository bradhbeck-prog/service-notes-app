import { mileageAccess, mileageAssigned, mileageJson as json } from "../../../lib/mileage-access.js";
import { clean, mileageAddressKey, normalizeDraftTrips, uuid, validateTrips, wholeMiles } from "../../../lib/mileage.mjs";
import { normalizeMileageSignature } from "../../../lib/mileage-signature.mjs";
import { MileageFormError } from "../../../lib/mileage-form-validation.mjs";
import { prepareCleMileagePdf, prepareWorkerMileagePdf, validMileageDeliveryEmail } from "../../../lib/mileage-delivery-proof.mjs";
import { deliverMileage, mileageDeliveryTables, mileageFilename, mileagePplEmailEnabled, normalizeMileageDeliveryRecord } from "../../../lib/mileage-email.js";
import { loadCleAccountName } from "../../../lib/cle-account-name.mjs";
import { calendarDay, easternShiftDefaults } from "../../../lib/shift-dates.mjs";
import { googleMileageAllowed, googleMileageThrottle, googlePublicQuery, searchGoogleMileage, viewGoogleMileageAddress } from "../../../lib/google-mileage-lookup.mjs";
import { listPersonalMileageRoutes, workerMileageToolsEnabled } from "../../../lib/mileage-worker-tools.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const unavailable = () => json({ error: "Mileage is temporarily unavailable." }, 503);
const bad = (error, status = 400) => json({ error }, status);
const invalidForm = error => json({
  error: (error instanceof MileageFormError ? error.message + " " : "The signed PDF could not be verified. ")
    + "Nothing was signed or sent. Correct the details or use the official blank form.",
  manualForm: true,
}, 422);
const setupCols = "first_name,last_name,ppl_id,home_address,enabled";
const listCols = "note_id,service_date,worker_identity,worker_signed_at,trips,cle_signed_at,delivery_status";
const historySize = 20;
const workerClaimSource = "worker-standalone";
const deliveryOn = setup => mileagePplEmailEnabled() && setup?.ppl_auto_send === true;

async function deliveryIntent({ db, participant, user }, body) {
  if (body.saveWithoutSending === true) {
    if (body.sendToPpl === true) return { response: bad("Choose either email to PPL or save without sending.") };
    return { send: false, email: null };
  }
  let send = false;
  if (mileagePplEmailEnabled()) {
    const { data, error } = await db.from("mileage_participants").select("ppl_auto_send").eq("participant_id", participant.id).maybeSingle();
    if (error) return { response: unavailable() };
    send = deliveryOn(data);
  }
  if (send !== (body.sendToPpl === true)) return { response: bad("Mileage delivery settings changed. Refresh, review the submit button and try again.", 409) };
  if (send && (!user.email_confirmed_at || !validMileageDeliveryEmail(user.email))) {
    return { response: bad("A verified CLE email is required before DreamNote can submit mileage to PPL.") };
  }
  return { send, email: send ? user.email : null };
}

async function signedHistory(db, participantId, userId, page) {
  if (!uuid(userId)) return null;
  const sources = workerMileageToolsEnabled() ? "source.eq.worker,source.eq.worker-standalone" : "source.eq.worker";
  const { data, error } = await db.from("mileage_signed_history")
    .select("note_id,source,service_date,claimant_name,trips,cle_signed_at,delivery_status").eq("participant_id", participantId)
    .or(`${sources},and(source.eq.cle,cle_signed_by.eq.${userId})`)
    .order("cle_signed_at", { ascending: false }).order("note_id").order("source")
    .range(page * historySize, (page + 1) * historySize);
  if (error) return null;
  return { history: data.slice(0, historySize).map(({ claimant_name, ...log }) => ({ ...log, workerName: claimant_name })),
    more: data.length > historySize };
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
  if (query.has("knownRoutes")) {
    if (role !== "worker" && role !== "cle") return bad("Invalid access.", 403);
    const ctx = await mileageAccess(request, id, role);
    if (ctx.response) return ctx.response;
    return listKnownMileageRoutes(ctx, role);
  }
  const ctx = await mileageAccess(request, id, role, { allowGooglePractice: true });
  if (ctx.response) return ctx.response;
  if (ctx.googlePracticeOnly) return json({ enabled: false, ready: false, home: "", trips: [], googleLookupPractice: true });
  const { db, worker } = ctx;
  if (role === "admin") {
    const workerId = query.get("workerId");
    if (workerId) {
      if (!await mileageAssigned(db, id, workerId)) return bad("Choose an assigned worker.", 403);
      const { data, error } = await db.from("mileage_workers").select("first_name,last_name,ppl_id")
        .eq("workspace_id", ctx.participant.workspace_id).eq("worker_id", workerId).maybeSingle();
      return error ? unavailable() : json({ worker: data });
    }
    const [configuration, savedRoutes, roster] = await Promise.all([
      db.from("mileage_participants").select(setupCols + ",ppl_auto_send").eq("participant_id", id).maybeSingle(),
      db.from("mileage_saved_routes").select("id,origin,destination,label,distance").eq("participant_id", id).order("label").order("destination"),
      db.from("mileage_pilot_participants").select("participant_id").eq("participant_id", id).maybeSingle(),
    ]);
    return configuration.error || savedRoutes.error || roster.error ? unavailable() : json({
      setup: configuration.data, savedRoutes: savedRoutes.data, enrolled: Boolean(roster.data), emailSystemEnabled: mileagePplEmailEnabled(),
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
      googleLookup: enabled && Boolean(enrollment.data) && googleMileageAllowed("worker", ctx),
      trips,
    });
  }
  if (role !== "cle") return bad("Invalid access.", 403);
  const noteId = query.get("pdf");
  if (noteId) {
    if (!uuid(noteId)) return bad("Invalid mileage log.");
    const solo = query.get("source") === "cle";
    const workerClaim = query.get("source") === workerClaimSource;
    if (workerClaim && !workerMileageToolsEnabled()) return bad("Mileage log not found.", 404);
    let lookup = db.from(solo ? "mileage_cle_logs" : workerClaim ? "mileage_worker_claims" : "mileage_logs")
      .select("service_date,participant_identity,signed_pdf")
      .eq("participant_id", id).eq(solo || workerClaim ? "id" : "note_id", noteId);
    if (solo) lookup = lookup.eq("cle_signed_by", ctx.user.id);
    const { data, error } = await lookup.maybeSingle();
    if (error) return unavailable();
    if (!data?.signed_pdf) return bad("No approved mileage PDF is available.", 404);
    return new Response(Buffer.from(data.signed_pdf, "base64"), { headers: {
      "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${mileageFilename(data)}"`,
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    } });
  }
  if (query.has("historyPage")) {
    const value = query.get("historyPage");
    if (!/^\d{1,5}$/.test(value)) return bad("Invalid history page.");
    const data = await signedHistory(db, id, ctx.user.id, Number(value));
    return data ? json(data) : unavailable();
  }
  const [config, pending, history, signer, pendingClaims] = await Promise.all([
    db.from("mileage_participants").select("enabled,home_address,ppl_auto_send").eq("participant_id", id).maybeSingle(),
    db.from("mileage_logs").select(listCols).eq("participant_id", id).is("cle_signed_at", null).order("service_date", { ascending: false }).limit(150),
    signedHistory(db, id, ctx.user.id, 0),
    loadCleAccountName(db, ctx.participant, true),
    workerMileageToolsEnabled()
      ? db.from("mileage_worker_claims").select("id,service_date,worker_identity,worker_signed_at,trips")
        .eq("participant_id", id).is("cle_signed_at", null).order("service_date", { ascending: false }).limit(150)
      : { data: [] },
  ]);
  if (config.error || pending.error || !history || signer.error || pendingClaims.error) return unavailable();
  const logs = pending.data.map(({ worker_identity, ...log }) => ({
    ...log, source: "worker", workerName: `${worker_identity.first_name} ${worker_identity.last_name}`,
  }));
  logs.push(...(pendingClaims.data || []).map(({ id, worker_identity, ...log }) => ({
    ...log, note_id: id, source: workerClaimSource, workerName: `${worker_identity.first_name} ${worker_identity.last_name}`,
  })));
  logs.sort((a, b) => b.service_date.localeCompare(a.service_date));
  let standalone = null;
  if (config.data && signer.pplId) {
    const goals = await db.from("participant_goals").select("id,goal_label").eq("participant_id", id)
      .eq("active", true).order("goal_label");
    if (goals.error) return unavailable();
    standalone = { home: config.data.home_address, goals: goals.data || [], googleLookup: googleMileageAllowed("cle", ctx) };
  }
  return json({
    ready: Boolean(config.data), enabled: config.data?.enabled === true, logs, ...history, standalone,
    cleSigningName: signer.name, emailEnabled: deliveryOn(config.data),
  });
}

async function listKnownMileageRoutes(ctx, role) {
  const { db, participant, worker } = ctx;
  const id = participant.id;
  const [configuration, profile] = await Promise.all([
    db.from("mileage_participants").select("enabled").eq("participant_id", id).maybeSingle(),
    role === "worker" ? db.from("mileage_workers").select("worker_id")
      .eq("workspace_id", participant.workspace_id).eq("worker_id", worker.id).maybeSingle()
      : loadCleAccountName(db, participant, true),
  ]);
  if (configuration.error || profile.error) return unavailable();
  if (!configuration.data || (role === "worker" ? !configuration.data.enabled || !profile.data : !profile.pplId)) {
    return bad("Finish mileage setup before using known routes.", 403);
  }
  const [shared, own] = await Promise.all([
    db.from("mileage_saved_routes").select("id,label,origin,destination,distance")
      .eq("participant_id", id).order("label").order("destination"),
    role === "worker" && workerMileageToolsEnabled() ? listPersonalMileageRoutes(ctx) : { data: [] },
  ]);
  return shared.error || own.error ? unavailable() : json({
    routes: [...(own.data || []).map(route => ({ ...route, personal: true })), ...(shared.data || [])],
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
  if (action === "google-search" || action === "google-address") return googleLookup(request, id, body);
  const role = ["participant-setup", "worker-setup", "save-route", "remove-route", "admin-toggle", "admin-enroll", "admin-auto-delivery"].includes(action) ? "admin"
    : ["draft", "suggestions"].includes(action) ? "worker" : "cle";
  const ctx = await mileageAccess(request, id, role);
  if (ctx.response) return ctx.response;
  const { db, user } = ctx;
  if (role === "admin") {
    if (action === "admin-auto-delivery") {
      if (typeof body.enabled !== "boolean") return bad("Choose whether PPL email should be automatic.");
      const roster = await db.from("mileage_pilot_participants").select("participant_id").eq("participant_id", id).maybeSingle();
      if (roster.error) return unavailable();
      if (!roster.data) return bad("Enroll this participant for mileage first.", 409);
      const { data, error } = await db.from("mileage_participants").update({ ppl_auto_send: body.enabled })
        .eq("participant_id", id).select("ppl_auto_send").maybeSingle();
      if (error) return unavailable();
      return data ? json({ enabled: data.ppl_auto_send, message: body.enabled ? "Newly signed mileage logs can be emailed to PPL when automatic email is enabled." : "Automatic mileage email is off for this participant." })
        : bad("Finish the participant’s mileage setup first.", 409);
    }
    if (action === "admin-toggle" || action === "admin-enroll") {
      const enrollOnly = action === "admin-enroll";
      if (!enrollOnly && typeof body.enabled !== "boolean") return bad("Choose whether to allow worker mileage.");
      const { data, error } = await db.rpc("dreamnote_admin_set_mileage", {
        p_participant_id: id, p_admin_id: user.id, p_enabled: enrollOnly ? null : body.enabled,
      });
      if (error) return unavailable();
      return data ? json(enrollOnly ? { enrolled: true, message: "Added to the mileage pilot. Worker access is unchanged." } :
        { enabled: body.enabled, message: body.enabled ? "Worker mileage is on for this participant." : "Worker mileage is off. Saved logs are still available." })
        : bad("Save participant mileage setup first, or refresh to check your access.", 409);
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
    return mileageRouteSuggestions(lookUpRoutes, origin, destination);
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
  if (action === "cle-submit") return submitCleLog(ctx, body);
  if (action === "cle-suggestions") return cleRouteSuggestions(ctx, body);
  if (action === "approve-standalone") return approveWorkerClaim(ctx, body);
  if (action === "retry") return retryMileage(ctx, body);
  if (action !== "approve" || !uuid(body.noteId)) return bad("Invalid mileage action.");
  const { data: log, error } = await db.from("mileage_logs").select("*").eq("participant_id", id).eq("note_id", body.noteId).maybeSingle();
  if (error) return unavailable();
  if (!log) return bad("Mileage log not found.", 404);
  if (log.cle_signed_at) return bad("This log is already signed. Refresh to see its status.", 409);
  const name = clean(body.name);
  if (name.length < 2 || name.length > 130 || /[\r\n]/.test(name) || body.attested !== true) {
    return bad("Enter your name and check the mileage certification.");
  }
  const signatureImage = normalizeMileageSignature(body.signature);
  if (!signatureImage) return bad("The drawn signature image could not be read. Clear only the signature and draw it again.");
  const intent = await deliveryIntent(ctx, body);
  if (intent.response) return intent.response;
  const signed = { cle_name: name, cle_signature: signatureImage, cle_signed_by: user.id,
    cle_signed_at: new Date().toISOString(), cle_delivery_email: intent.email };
  let document;
  try { document = await prepareWorkerMileagePdf({ ...log, ...signed }); }
  catch (error) { return invalidForm(error); }
  const saved = await db.from("mileage_logs").update({ ...signed, ...document })
    .eq("participant_id", id).eq("note_id", body.noteId).is("cle_signed_at", null).select("*").maybeSingle();
  if (saved.error || !saved.data) return bad("The approval could not be saved. Refresh before trying again.", 409);
  const delivery = intent.send ? await deliverMileage(db, normalizeMileageDeliveryRecord(saved.data, "worker"))
    : { message: "Mileage log signed and saved. It has not been emailed to PPL." };
  return json({ ...delivery, ...(delivery.manualForm ? {} : { download: { id: body.noteId, source: "worker" } }) });
}

async function retryMileage(ctx, body) {
  const source = body.source || "worker";
  if (!["worker", workerClaimSource, "cle"].includes(source) || !uuid(body.noteId)) return bad("Invalid mileage log.");
  if (source === workerClaimSource && !workerMileageToolsEnabled()) return bad("Mileage log not found.", 404);
  const intent = await deliveryIntent(ctx, { sendToPpl: true });
  if (intent.response) return intent.response;
  const { table, idColumn } = mileageDeliveryTables[source];
  const { data, error } = await ctx.db.from(table).select("*").eq("participant_id", ctx.participant.id)
    .eq(idColumn, body.noteId).eq("cle_signed_by", ctx.user.id).eq("delivery_status", "sending").maybeSingle();
  if (error) return unavailable();
  if (!data || data.cle_delivery_email !== intent.email) return bad("This log is not awaiting email confirmation for your account. Contact your administrator before submitting separately.", 409);
  return json(await deliverMileage(ctx.db, normalizeMileageDeliveryRecord(data, source)));
}

async function approveWorkerClaim(ctx, body) {
  const { db, participant, user } = ctx;
  if (!workerMileageToolsEnabled() || !uuid(body.noteId)) return bad("Mileage log not found.", 404);
  const { data: log, error } = await db.from("mileage_worker_claims").select("*")
    .eq("participant_id", participant.id).eq("id", body.noteId).maybeSingle();
  if (error) return unavailable();
  if (!log) return bad("Mileage log not found.", 404);
  if (log.cle_signed_at) return bad("This log is already signed. Refresh to see its status.", 409);
  const name = clean(body.name), signature = normalizeMileageSignature(body.signature);
  if (name.length < 2 || name.length > 130 || /[\r\n]/.test(name) || body.attested !== true) {
    return bad("Enter your name and check the mileage certification.");
  }
  if (!signature) return bad("The drawn signature could not be read. Clear it and draw it again.");
  const intent = await deliveryIntent(ctx, body);
  if (intent.response) return intent.response;
  const signedAt = new Date().toISOString();
  const complete = normalizeMileageDeliveryRecord({ ...log, cle_name: name, cle_signature: signature,
    cle_signed_at: signedAt, cle_signed_by: user.id, cle_delivery_email: intent.email }, workerClaimSource);
  let document;
  try {
    // The seal's legacy note_id slot holds the independent claim ID here.
    document = await prepareWorkerMileagePdf(complete);
  } catch (error) { return invalidForm(error); }
  const saved = await db.rpc("dreamnote_approve_worker_mileage_for_delivery", {
    p_id: log.id, p_participant_id: participant.id, p_user_id: user.id, p_name: name, p_signature: signature,
    p_signed_at: signedAt, p_pdf: document.signed_pdf, p_seal: document.signed_pdf_seal, p_email: intent.email,
  });
  if (saved.error || !saved.data) return bad("The approval could not be saved. Refresh before trying again.", 409);
  const delivery = intent.send ? await deliverMileage(db, { ...complete, ...document, delivery_status: "not_sent" })
    : { message: "Mileage log signed and saved. It has not been emailed to PPL." };
  return json({ ...delivery, ...(delivery.manualForm ? {} : { download: { id: log.id, source: workerClaimSource } }) });
}

async function googleLookup(request, id, body) {
  const role = new URL(request.url).searchParams.get("role");
  if (role !== "worker" && role !== "cle") return bad("Invalid access.", 403);
  const ctx = await mileageAccess(request, id, role, { allowGooglePractice: true });
  if (ctx.response) return ctx.response;
  if (!ctx.googlePracticeOnly && !googleMileageAllowed(role, ctx)) return bad("Google lookup isn’t enabled for this account.", 403);
  const { db, participant, worker } = ctx;
  const [configuration, signer] = await Promise.all([
    db.from("mileage_participants").select("enabled,home_address").eq("participant_id", id).maybeSingle(),
    ctx.googlePracticeOnly ? {} : role === "cle" ? loadCleAccountName(db, participant, true) : db.from("mileage_workers").select("worker_id")
      .eq("workspace_id", participant.workspace_id).eq("worker_id", worker.id).maybeSingle(),
  ]);
  if (configuration.error || signer.error) return unavailable();
  if (!ctx.googlePracticeOnly && (!configuration.data || (role === "worker" ? !configuration.data.enabled || !signer.data : !signer.pplId))) {
    return bad("Complete mileage setup before using Google lookup.", 403);
  }
  if (!googleMileageThrottle(ctx.user.id)) return bad("Too many lookups. Wait a minute or continue with manual entry.", 429);
  try {
    if (body.action === "google-search") {
      const query = googlePublicQuery(body.text, configuration.data?.home_address, participant.name);
      if (!query) return bad("Enter a public destination. Enter private addresses directly on the mileage form.");
      return json({ suggestions: await searchGoogleMileage(query, ctx) });
    }
    const address = await viewGoogleMileageAddress(body.token, ctx);
    if (address === null) return bad("This result expired. Please search again.");
    return json({ address: googlePublicQuery(address, configuration.data?.home_address, participant.name) ? address : "" });
  } catch {
    return bad("Google lookup is temporarily unavailable. You can still enter the address manually.", 503);
  }
}

async function submitCleLog(ctx, body) {
  const { db, participant, user } = ctx;
  const id = participant.id;
  const date = clean(body.serviceDate);
  const now = new Date();
  if (!uuid(body.claimId) || calendarDay(date) === null || date > easternShiftDefaults(now).date) {
    return bad("Enter a valid trip date that is not in the future.");
  }
  if (body.attested !== true) return bad("Check the mileage certification before signing.");
  const signature = normalizeMileageSignature(body.signature);
  if (!signature) return bad("Clear only the signature and draw it again before saving.");
  const [setup, signer, goals] = await Promise.all([
    db.from("mileage_participants").select("first_name,last_name,ppl_id").eq("participant_id", id).maybeSingle(),
    loadCleAccountName(db, participant, true),
    db.from("participant_goals").select("id,goal_label").eq("participant_id", id).eq("active", true),
  ]);
  if (setup.error || signer.error || goals.error) return unavailable();
  if (!setup.data || !signer.pplId) return bad("Ask your administrator to save the participant’s mileage details and your CLE name and PPL ID.", 409);
  const { first_name, last_name, ppl_id } = setup.data;
  const identity = { first_name, last_name, ppl_id };
  const { trips, error } = validateTrips(body.trips, goals.data || [], true);
  if (error) return bad(error);
  const intent = await deliveryIntent(ctx, body);
  if (intent.response) return intent.response;
  const signedAt = now.toISOString();
  const complete = { source: "cle", note_id: body.claimId, participant_id: id,
    cle_name: signer.name, claimant_ppl_id: signer.pplId, participant_identity: identity, trips, service_date: date,
    cle_signature: signature, cle_signed_at: signedAt, cle_signed_by: user.id, cle_delivery_email: intent.email };
  let document;
  try {
    document = await prepareCleMileagePdf(complete);
  } catch (error) {
    return invalidForm(error);
  }
  const saved = await db.rpc("dreamnote_create_cle_mileage_for_delivery", {
    p_id: body.claimId, p_participant_id: id, p_user_id: user.id, p_service_date: date, p_name: signer.name, p_ppl_id: signer.pplId,
    p_participant_identity: identity, p_trips: trips, p_signature: signature, p_signed_at: signedAt,
    p_pdf: document.signed_pdf, p_seal: document.signed_pdf_seal, p_email: intent.email,
  });
  if (saved.error || !saved.data) {
    // A retry of the same signed claim is safe even if the first response was lost.
    const existing = await db.from("mileage_cle_logs").select("service_date,trips,cle_signature,delivery_status")
      .eq("participant_id", id).eq("id", body.claimId).eq("cle_signed_by", user.id).maybeSingle();
    const prior = existing.data;
    const sameTrips = prior?.trips?.length === trips.length && trips.every((trip, index) =>
      ["origin", "destination", "goalId", "reportedDistance"].every(key => trip[key] === prior.trips[index][key]));
    if (!sameTrips || prior.service_date !== date || prior.cle_signature !== signature) {
      return bad("The log could not be saved. Check Saved mileage logs before trying again.", 409);
    }
    return json({ message: prior.delivery_status === "sent" ? "This log has already been emailed to PPL."
      : "This log was already signed. Check Saved mileage logs for its delivery status before trying again.",
    download: { id: body.claimId, source: "cle" } });
  }
  const delivery = intent.send ? await deliverMileage(db, { ...complete, ...document, delivery_status: "not_sent" })
    : { message: "Your signed mileage log was saved. It has not been sent to PPL." };
  return json({ ...delivery, ...(delivery.manualForm ? {} : { download: { id: body.claimId, source: "cle" } }) });
}

async function cleRouteSuggestions({ db, participant, user }, body) {
  const origin = clean(body.origin), destination = clean(body.destination);
  if (!origin || origin.length > 180 || destination.length > 180) return bad("Enter a pickup address.");
  const lookUpRoutes = (pickup, dropOff) => db.rpc("dreamnote_cle_mileage_route_suggestions", {
    p_participant_id: participant.id, p_user_id: user.id, p_origin: pickup, p_destination: dropOff,
  });
  return mileageRouteSuggestions(lookUpRoutes, origin, destination);
}

async function mileageRouteSuggestions(lookUpRoutes, origin, destination) {
  const result = await lookUpRoutes(origin, destination);
  if (result.error) return unavailable();
  const rows = result.data || [];
  const route = row => ({ address: row.destination, distance: wholeMiles(row.distance) === null ? null : row.distance,
    label: row.label, source: (row.from_approved_log ?? row.from_history) ? "approved" : "admin" });
  const exact = (options) => options?.find(row => row.matches_destination && wholeMiles(row.distance) !== null);
  const match = exact(rows);
  let returnDistance = null;
  if (!match && destination && mileageAddressKey(origin) !== mileageAddressKey(destination)) {
    // The same participant/user-scoped lookup still controls which distances
    // can be read. Return only the exact match, not the reverse route’s list.
    const reverse = await lookUpRoutes(destination, origin);
    if (!reverse.error) returnDistance = exact(reverse.data)?.distance ?? null;
  }
  return json({ recent: rows.filter(row => !row.saved).slice(0, 10).map(route), saved: rows.filter(row => row.saved).map(route),
    match: match ? route(match) : null, returnDistance });
}
