import { createClient } from "@supabase/supabase-js";
import { shiftInterval, shiftsOverlap } from "../../../../lib/shift-dates.mjs";
import { noteMileageDates, validateTrips } from "../../../../lib/mileage.mjs";
import { mileagePilotAllows } from "../../../../lib/mileage-pilot.mjs";
import { normalizeMileageSignature } from "../../../../lib/mileage-signature.mjs";
import { mileageReviewWarning, notifyMileageReview } from "../../../../lib/mileage-email.js";
import { goalAppliesToServices, validateContinuousBlocks } from "../../../../lib/continuous-service-notes.mjs";

export const runtime = "nodejs";

const DEFAULT_PROMPT_LEVELS = [
  "Independent", "Verbal Prompt", "Gesture Prompt", "Modeling",
  "Partial Physical Prompt", "Hand Over Hand", "Full Physical Prompt",
];

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function text(value) {
  return String(value || "").trim();
}

function normalizeObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [String(key), text(item)]));
}

function easternDate(timestamp) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(timestamp);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function easternDateTime(timestamp) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(timestamp);
}

export async function POST(request) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) return json({ error: "Secure note submission is not configured." }, 500);

  const authorization = request.headers.get("authorization") || "";
  const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!accessToken) return json({ error: "Sign in again before submitting this note." }, 401);

  const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data: { user }, error: userError } = await admin.auth.getUser(accessToken);
  if (userError || !user) return json({ error: "Your login session is invalid or expired." }, 401);

  const { data: worker, error: workerError } = await admin.from("workers")
    .select("id, name, auth_user_id, active").eq("auth_user_id", user.id).eq("active", true).maybeSingle();
  if (workerError || !worker) return json({ error: "No active worker account is linked to this login." }, 403);

  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid service-note request." }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Invalid service-note request." }, 400);

  const participantId = text(body.participantId);
  const currentNoteId = text(body.currentNoteId);
  let shiftDate = text(body.shiftDate);
  let shiftEndDate = text(body.shiftEndDate ?? shiftDate);
  const lateReason = typeof body.lateSubmissionReason === "string" ? body.lateSubmissionReason.trim() : "";
  let timeIn = text(body.timeIn);
  let timeOut = text(body.timeOut);
  let service = text(body.service);
  let location = text(body.location);
  const hasBlocksField = Object.hasOwn(body, "serviceSegments");
  if (hasBlocksField && !Array.isArray(body.serviceSegments)) return json({ error: "Invalid service blocks." }, 400);
  const multipleBlocks = Boolean(body.serviceSegments?.length);
  const narrative = text(body.noteText);
  const selectedGoalIds = [...new Set((Array.isArray(body.selectedGoals) ? body.selectedGoals : []).map(String))];
  const goalDetails = normalizeObject(body.goalDetails);
  const promptLevels = normalizeObject(body.promptLevels);
  const signatureMode = body.signatureMode === "draw" ? "draw" : "typed";
  const typedSignature = text(body.typedSignature);
  let drawnSignature = text(body.drawnSignature);
  const signatureFont = text(body.signatureFont) || "Pacifico";

  if (!participantId) return json({ error: "Choose a participant." }, 400);
  if (!narrative) return json({ error: "Complete the service-note narrative." }, 400);
  if (!body.signatureAttested) return json({ error: "Certify the note before submitting it." }, 400);
  if (signatureMode === "typed" && !typedSignature) return json({ error: "Type your signature before submitting." }, 400);
  if (signatureMode === "draw" && !drawnSignature) return json({ error: "Draw your signature before submitting." }, 400);

  const { data: assignment } = await admin.from("worker_participants").select("participant_id")
    .eq("worker_id", worker.id).eq("participant_id", participantId).maybeSingle();
  if (!assignment) return json({ error: "You are not assigned to this participant." }, 403);

  const { data: participant } = await admin.from("participants").select("id, name, active, prompt_levels, workspace_id, continuous_notes_enabled")
    .eq("id", participantId).eq("active", true).maybeSingle();
  if (!participant) return json({ error: "This participant is not active." }, 404);

  let serviceSegments = null;
  let serviceIds;
  if (multipleBlocks) {
    if (participant.continuous_notes_enabled !== true) return json({ error: "Multiple service blocks are not enabled for this participant." }, 403);
    const { data, error } = await admin.from("participant_services").select("id, service_name, active")
      .eq("participant_id", participantId).eq("active", true);
    if (error) return json({ error: "The active services could not be checked." }, 503);
    const result = validateContinuousBlocks(body.serviceSegments, data);
    if (result.error) return json({ error: result.error }, 400);
    ({ segments: serviceSegments, serviceIds } = result);
    const first = serviceSegments[0], last = serviceSegments.at(-1);
    ({ startDate: shiftDate, startTime: timeIn, service, location } = first);
    ({ endDate: shiftEndDate, endTime: timeOut } = last);
  } else {
    const { data: participantService } = await admin.from("participant_services").select("id, service_name")
      .eq("participant_id", participantId).eq("service_name", service).eq("active", true).maybeSingle();
    if (!participantService) return json({ error: "Choose one of this participant's active services." }, 400);
    serviceIds = [participantService.id];
  }
  const interval = shiftInterval(shiftDate, timeIn, shiftEndDate, timeOut);
  if (!interval) return json({ error: "Enter valid dates and times. The shift must end after it starts." }, 400);
  const mileageAvailable = process.env.DREAMNOTE_MILEAGE_ENABLED === "true"
    && (currentNoteId || body.mileage != null) && await mileagePilotAllows(admin, participantId);

  if (currentNoteId) {
    const { data: draft } = await admin.from("service_notes").select("id,service_segments")
      .eq("id", currentNoteId).eq("worker_id", worker.id).eq("participant_id", participantId)
      .eq("status", "draft").maybeSingle();
    if (!draft) return json({ error: "Only your own saved draft can be submitted." }, 403);
    if (draft.service_segments?.length && !hasBlocksField) {
      return json({ error: "Reopen this draft before submitting so all saved service blocks are included." }, 409);
    }
    if (mileageAvailable && !Object.hasOwn(body, "mileage")) {
      const savedMileage = await admin.from("mileage_drafts").select("note_id").eq("note_id", currentNoteId).maybeSingle();
      if (savedMileage.error || savedMileage.data) {
        return json({ error: "Reopen this draft before submitting so the saved mileage can be checked." }, 409);
      }
    }
  }

  const { data: nearbyNotes, error: overlapError } = await admin.from("service_notes")
    .select("shift_date, shift_end_date, time_in, time_out").eq("worker_id", worker.id)
    .lte("shift_date", shiftEndDate).or(`shift_date.gte.${shiftDate},shift_end_date.gte.${shiftDate}`)
    .eq("status", "submitted");
  if (overlapError) return json({ error: "Existing notes could not be checked for overlapping time." }, 500);
  const overlap = (nearbyNotes || []).some((note) => shiftsOverlap(interval, shiftInterval(
    note.shift_date, note.time_in, note.shift_end_date || note.shift_date, note.time_out,
  )));
  if (overlap) return json({
    error: "This time overlaps one of your submitted notes. Check the start and end dates and times.",
  }, 409);

  let selectedGoals = [];
  if (selectedGoalIds.length) {
    const { data, error } = await admin.from("participant_goals")
      .select("id, goal_label, requires_detail, requires_prompt_level, participant_service_id, applicable_service_ids")
      .eq("participant_id", participantId).eq("active", true).in("id", selectedGoalIds);
    if (error) return json({ error: "The selected goals could not be verified." }, 500);
    selectedGoals = data || [];
    if (selectedGoals.length !== selectedGoalIds.length) return json({ error: "One or more selected goals are no longer available." }, 400);
  }

  for (const goal of selectedGoals) {
    if (!goalAppliesToServices(goal, serviceIds)) return json({ error: `“${goal.goal_label}” is not available for the selected service.` }, 400);
    if (goal.requires_detail && !goalDetails[String(goal.id)]) return json({ error: `Complete the required response for: ${goal.goal_label}` }, 400);
    if (goal.requires_prompt_level && !promptLevels[String(goal.id)]) return json({ error: `Choose the required prompt level for: ${goal.goal_label}` }, 400);
    const allowedPromptLevels = Array.isArray(participant.prompt_levels) && participant.prompt_levels.length
      ? participant.prompt_levels.map(String)
      : DEFAULT_PROMPT_LEVELS;
    if (goal.requires_prompt_level && !allowedPromptLevels.includes(promptLevels[String(goal.id)])) {
      return json({ error: `Choose one of the available prompt levels for: ${goal.goal_label}` }, 400);
    }
  }

  // Use one server timestamp for both the deadline check and the signed note.
  const submittedAt = new Date();
  const dateCompleted = easternDate(submittedAt);
  const isLate = dateCompleted > shiftEndDate;
  if (isLate && (!lateReason || lateReason.length > 500)) return json({
    code: "LATE_SUBMISSION_REASON_REQUIRED",
    error: "Enter a reason for submitting after the shift’s end date (up to 500 characters).",
  }, 422);

  let mileageTrips = null;
  if (body.mileage != null) {
    const serviceBlocks = serviceSegments || [
      { service, startDate: shiftDate, startTime: timeIn, endDate: shiftEndDate, endTime: timeOut },
    ];
    const tripDates = noteMileageDates(serviceBlocks);
    if (!mileageAvailable || !tripDates.length) {
      return json({ error: "Mileage is only available on eligible service dates for shifts of up to 24 hours." }, 400);
    }
    const mileage = validateTrips(body.mileage.trips, selectedGoals, false, tripDates);
    if (mileage.error) return json({ error: mileage.error }, 400);
    if (mileage.trips.some(trip => trip.serviceDate > dateCompleted)) {
      return json({ error: "Mileage can only be submitted after the trips have happened." }, 400);
    }
    if (body.mileage.attested !== true) return json({ error: "Check the mileage certification before submitting." }, 400);
    if (signatureMode !== "draw") return json({ error: "Draw your signature when submitting mileage." }, 400);
    const signatureImage = normalizeMileageSignature(drawnSignature);
    if (!signatureImage) return json({ error: "The drawn signature image could not be read. Clear only the signature, draw it again, and try submitting." }, 400);
    drawnSignature = signatureImage;
    const [participantSetup, workerSetup] = await Promise.all([
      admin.from("mileage_participants").select("enabled").eq("participant_id", participantId).maybeSingle(),
      admin.from("mileage_workers").select("worker_id").eq("worker_id", worker.id).eq("workspace_id", participant.workspace_id).maybeSingle(),
    ]);
    if (participantSetup.error || workerSetup.error) return json({ error: "Mileage setup could not be checked." }, 503);
    if (!participantSetup.data?.enabled || !workerSetup.data) return json({ error: "Mileage is not set up for this participant and worker." }, 403);
    // Keep the signed payload unchanged for ordinary same-day notes.
    mileageTrips = shiftDate === shiftEndDate
      ? mileage.trips.map(({ serviceDate, ...trip }) => trip)
      : mileage.trips;
  }

  const draftValues = {
    worker_id: worker.id, participant_id: participantId, shift_date: shiftDate, time_in: timeIn,
    shift_end_date: shiftEndDate,
    time_out: timeOut, service, location: location === "home" ? "home" : "community", service_segments: serviceSegments,
    narrative, goals: selectedGoalIds, goal_details: goalDetails, prompt_levels: promptLevels,
    status: "draft", worker_signature_mode: signatureMode,
    worker_typed_signature: signatureMode === "typed" ? typedSignature : null,
    worker_drawn_signature: signatureMode === "draw" ? drawnSignature : null,
    worker_signature_font: signatureFont, worker_signature_date: shiftDate, signature_attested: false,
  };

  const draftResult = currentNoteId
    ? await admin.from("service_notes").update(draftValues).eq("id", currentNoteId).eq("status", "draft").select("id").single()
    : await admin.from("service_notes").insert(draftValues).select("id").single();
  if (draftResult.error || !draftResult.data) return json({ error: draftResult.error?.message || "The note could not be prepared for submission." }, 400);
  const noteId = draftResult.data.id;

  const { error: deleteGoalError } = await admin.from("service_note_goals").delete().eq("service_note_id", noteId);
  if (deleteGoalError) return json({ error: "The note remains a draft because its goal responses could not be prepared." }, 500);
  if (selectedGoals.length) {
    const goalRows = selectedGoals.map((goal) => ({
      service_note_id: noteId, participant_goal_id: goal.id,
      prompt_level: promptLevels[String(goal.id)] || null,
    }));
    const { error } = await admin.from("service_note_goals").insert(goalRows);
    if (error) return json({ error: "The note remains a draft because its goal responses could not be saved." }, 500);
  }

  const signedAt = submittedAt.toISOString();
  const { data: submitted, error: submitError } = mileageTrips
    ? await admin.rpc("dreamnote_submit_note_with_mileage", {
      p_note_id: noteId, p_participant_id: participantId, p_worker_id: worker.id, p_user_id: user.id,
      p_completed: dateCompleted, p_signed_at: signedAt, p_late_reason: isLate ? lateReason : null,
      p_signature: drawnSignature, p_trips: mileageTrips,
    }).single()
    : await admin.from("service_notes")
    .update({ status: "submitted", date_completed: dateCompleted, signed_at: signedAt,
      signed_by_user_id: user.id, signature_attested: true, late_submission_reason: isLate ? lateReason : null })
    .eq("id", noteId).eq("status", "draft").select("id, date_completed, signed_at").single();
  if (submitError || !submitted) return json({ noteId, error: "The note remains a draft because final submission could not be completed." }, 500);

  const reviewEmailConfirmed = !mileageTrips || await notifyMileageReview(admin, participantId, noteId);
  if (!reviewEmailConfirmed) console.warn("Mileage review notification failed; the log is still in the CLE portal.");

  const submittedAtDisplay = easternDateTime(submittedAt);
  return json({ noteId: submitted.id, dateCompleted: submitted.date_completed,
    signedAt: submitted.signed_at, submittedAtDisplay,
    message: `Service note submitted on ${submittedAtDisplay}.${!reviewEmailConfirmed ? " " + mileageReviewWarning
      : mileageTrips ? " Mileage is awaiting CLE review." : ""}` }, 201);
}
