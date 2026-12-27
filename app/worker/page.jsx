"use client";

import { useEffect, useRef, useState } from "react";
import { getParticipantInitials } from "../../lib/note-filenames.mjs";
import SignatureCanvas from "react-signature-canvas";
import { supabase } from "../../lib/supabase";
import { WorkerCorrections } from "../components/NoteCorrections";
import { WorkerRecentNotes } from "../components/RecentNotes";
import ShiftDates from "../components/ShiftDates";
import ServiceBlocks from "../components/ServiceBlocks";
import NoteActions from "../components/NoteActions";
import { LateSubmissionDialog, NoteHelp } from "../components/WorkerNoteDialogs";
import { easternShiftDefaults, shiftInterval, suggestedEndDate } from "../../lib/shift-dates.mjs";
import { noteGoalGroups } from "../../lib/goal-category-order.mjs";
import { MileageLookupPractice, MileageTrips, mileageRequest, mileageSignatureImage } from "../components/Mileage";
import { WorkerMileage, workerMileageRequest } from "../components/WorkerMileage";
import { noteMileageDates, noteMileageUnavailableReason, MILEAGE_ATTESTATION, validateTrips } from "../../lib/mileage.mjs";
import { activitiesSupportPrompt } from "../../lib/note-form-copy.mjs";
import { MAX_SERVICE_BLOCKS, eligibleContinuousServices, goalAppliesToServices, nextServiceBlock, serviceBlock, validateContinuousBlocks } from "../../lib/continuous-service-notes.mjs";

const DEFAULT_PROMPT_LEVELS = [
  "Independent",
  "Verbal Prompt",
  "Gesture Prompt",
  "Modeling",
  "Partial Physical Prompt",
  "Hand Over Hand",
  "Full Physical Prompt",
];

const PROMPT_LEVEL_ALIASES = {
  independent: "Independent",
  "verbal prompt": "Verbal Prompt",
  verbal: "Verbal Prompt",
  "gesture prompt": "Gesture Prompt",
  gestural: "Gesture Prompt",
  gesture: "Gesture Prompt",
  modeling: "Modeling",
  model: "Modeling",
  "partial physical prompt": "Partial Physical Prompt",
  "partial physical": "Partial Physical Prompt",
  pp: "Partial Physical Prompt",
  "hand over hand": "Hand Over Hand",
  "hand over hand prompt": "Hand Over Hand",
  "hand-over-hand": "Hand Over Hand",
  "hand-over-hand prompt": "Hand Over Hand",
  hoh: "Hand Over Hand",
  "full physical prompt": "Full Physical Prompt",
  "full physical": "Full Physical Prompt",
  fp: "Full Physical Prompt",
};

function normalizePromptLevel(level) {
  const cleaned = String(level || "")
    .trim()
    .replace(/[–—]/g, "-")
    .replace(/-/g, " ")
    .replace(/\s+/g, " ");

  return PROMPT_LEVEL_ALIASES[cleaned.toLowerCase()] || cleaned;
}

function getParticipantPromptLevels(participant) {
  const rawLevels = Array.isArray(participant?.prompt_levels) && participant.prompt_levels.length > 0
    ? participant.prompt_levels
    : DEFAULT_PROMPT_LEVELS;

  const normalized = rawLevels
    .map(normalizePromptLevel)
    .filter(Boolean)
    .filter((level, index, levels) => levels.indexOf(level) === index);

  const orderedKnownLevels = DEFAULT_PROMPT_LEVELS.filter((level) => normalized.includes(level));
  const customLevels = normalized.filter((level) => !DEFAULT_PROMPT_LEVELS.includes(level));

  return [...orderedKnownLevels, ...customLevels];
}


function getTodayDate() {
  return easternShiftDefaults().date;
}

function getCurrentTime() {
  return easternShiftDefaults().time;
}




function formatFileDate(dateStr) {
  if (!dateStr) return "unknown-date";
  const [year, month, day] = String(dateStr).split("-");
  if (!year || !month || !day) return String(dateStr);
  return `${Number(month)}-${Number(day)}-${String(year).slice(-2)}`;
}

function makeSafeFilePart(text, fallback = "Service") {
  return String(text || fallback)
    .trim()
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-+|-+$/g, "") || fallback;
}

function createServiceNoteFileName(participantName, shiftDate, service) {
  const initials = getParticipantInitials(participantName);
  const date = formatFileDate(shiftDate);
  const servicePart = makeSafeFilePart(service, "Service");
  return `${initials}-${date}-${servicePart}-Service-Note.pdf`;
}

function normalizeGoalDetails(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).map(([key, val]) => [String(key), typeof val === "string" ? val : String(val ?? "")])
  );
}

export default function Page() {
  const [pin, setPin] = useState("");
  const [message, setMessage] = useState("");
  const [lateSubmissionOpen, setLateSubmissionOpen] = useState(false);
  const [worker, setWorker] = useState(null);
  const [participants, setParticipants] = useState([]);
  const [selectedParticipant, setSelectedParticipant] = useState(null);
  const [mileageParticipant, setMileageParticipant] = useState(null);
  const [mileageReadyIds, setMileageReadyIds] = useState([]);
  const [noteText, setNoteText] = useState("");
  const [shiftDate, setShiftDate] = useState(getTodayDate());
  const [endDateOverride, setEndDateOverride] = useState(null);
  const [timeIn, setTimeIn] = useState(getCurrentTime());
  const [timeOut, setTimeOut] = useState(getCurrentTime());
  const [location, setLocation] = useState("community");
  const [service, setService] = useState("");
  const [additionalBlocks, setAdditionalBlocks] = useState([]);
  const [selectedGoals, setSelectedGoals] = useState([]);
const [goalDetails, setGoalDetails] = useState({});
const [promptLevels, setPromptLevels] = useState({});
  const [signatureMode, setSignatureMode] = useState("typed");
  const [typedSignature, setTypedSignature] = useState("");
  const [signatureFont, setSignatureFont] = useState("Pacifico");
  const sigCanvasRef = useRef(null);
  const [drawnSignature, setDrawnSignature] = useState("");
  const [signatureAttested, setSignatureAttested] = useState(false);
  const [mileageSettings, setMileageSettings] = useState(null);
  const [mileageTrips, setMileageTrips] = useState([]);
  const [mileageAttested, setMileageAttested] = useState(false);
const [saving, setSaving] = useState(false);
const [currentNoteId, setCurrentNoteId] = useState(null);
const [hasDraft, setHasDraft] = useState(false);
const [loadingDraft, setLoadingDraft] = useState(true);
const [draftParticipantIds, setDraftParticipantIds] = useState([]);
const [dirty, setDirty] = useState(false);
const shiftEndDate = endDateOverride ?? suggestedEndDate(shiftDate, timeIn, timeOut);
const firstBlock = { service, location, startDate: shiftDate, endDate: shiftEndDate, startTime: timeIn, endTime: timeOut };
const multipleBlocks = additionalBlocks.length > 0;
const serviceSegments = multipleBlocks ? [firstBlock, ...additionalBlocks.map(serviceBlock)] : [];
const hasMileage = mileageTrips.length > 0;
const mileageBlocks = multipleBlocks ? serviceSegments : [firstBlock];
const mileageDates = noteMileageDates(mileageBlocks);
const hasMileageSetup = mileageSettings?.enabled && mileageSettings.ready;
const canAddMileage = hasMileageSetup && mileageDates.length > 0;
const mileageSignatureKey = hasMileage ? JSON.stringify(multipleBlocks ? serviceSegments : [firstBlock]) : "";

useEffect(() => {
  if (!mileageSignatureKey) return;
  setMileageAttested(false);
  setDrawnSignature("");
  sigCanvasRef.current?.clear();
}, [mileageSignatureKey]);

function changeMileage(trips) {
  setMileageTrips(trips);
  setMileageAttested(false);
  setDirty(true);
  setDrawnSignature("");
  sigCanvasRef.current?.clear();
  if (typeof trips === "function" || trips.length) setSignatureMode("draw");
}

useEffect(() => {
  if (!dirty) return;
  function warn(event) {
    event.preventDefault();
    event.returnValue = "";
  }
  window.addEventListener("beforeunload", warn);
  return () => window.removeEventListener("beforeunload", warn);
}, [dirty]);

useEffect(() => {
  if (!worker || selectedParticipant || mileageParticipant || !participants.length) return;
  const controller = new AbortController();
  setMileageReadyIds([]);
  Promise.all(participants.map(async participant => {
    try {
      const settings = await workerMileageRequest(participant.id, { signal: controller.signal, statusOnly: true });
      return settings.ready ? participant.id : null;
    } catch { return null; }
  })).then(ids => { if (!controller.signal.aborted) setMileageReadyIds(ids.filter(Boolean)); });
  return () => controller.abort();
}, [worker, selectedParticipant, mileageParticipant, participants]);

function returnToParticipants() {
  if (dirty && !window.confirm("Leave this note? Changes since your last save will be lost.")) return;
  setDirty(false);
  setSelectedParticipant(null);
  setMessage("");
}

function resetEditorForParticipant(participant) {
  const firstService = participant?.participant_services?.find((item) => item.active);
  setCurrentNoteId(null);
  setHasDraft(false);
  setSelectedParticipant(participant);
  setService(firstService?.service_name || "");
  setAdditionalBlocks([]);
  setShiftDate(getTodayDate());
  setEndDateOverride(null);
  setTimeIn(getCurrentTime());
  setTimeOut(getCurrentTime());
  setLocation("community");
  setNoteText("");
  setSelectedGoals([]);
  setGoalDetails({});
  setPromptLevels({});
  setTypedSignature("");
  setDrawnSignature("");
  setSignatureMode("typed");
  setSignatureFont("Pacifico");
  setSignatureAttested(false);
  setMileageTrips([]);
  setMileageAttested(false);
  setDirty(false);
  sigCanvasRef.current?.clear?.();
}

function applyDraftToEditor(draft, participant) {
  const firstService = participant?.participant_services?.find((item) => item.active);
  setCurrentNoteId(draft.id);
  setHasDraft(true);
  setSelectedParticipant(participant);
  const blocks = Array.isArray(draft.service_segments) ? draft.service_segments : [];
  const primary = blocks[0];
  setAdditionalBlocks(blocks.slice(1).map(block => ({ ...block, key: crypto.randomUUID() })));
  setService(primary?.service ?? (draft.service || firstService?.service_name || ""));
  const startDate = primary?.startDate ?? (draft.shift_date || getTodayDate());
  const startTime = primary?.startTime ?? (draft.time_in?.slice(0, 5) || getCurrentTime());
  const endTime = primary?.endTime ?? (draft.time_out?.slice(0, 5) || getCurrentTime());
  const endDate = primary?.endDate ?? draft.shift_end_date;
  setShiftDate(startDate);
  const inferred = suggestedEndDate(startDate, startTime, endTime);
  setEndDateOverride(endDate && endDate !== inferred ? endDate : null);
  setTimeIn(startTime);
  setTimeOut(endTime);
  setLocation(primary?.location ?? (draft.location || "community"));
  setNoteText(draft.narrative || "");
  setSelectedGoals(Array.isArray(draft.goals) ? draft.goals.map(String) : []);
  setGoalDetails(normalizeGoalDetails(draft.goal_details));
  setPromptLevels(normalizeGoalDetails(draft.prompt_levels));
  setTypedSignature(draft.worker_typed_signature || "");
  setDrawnSignature(draft.worker_drawn_signature || "");
  setSignatureMode(draft.worker_signature_mode === "draw" ? "draw" : "typed");
  setSignatureFont(draft.worker_signature_font || "Pacifico");
  setSignatureAttested(false);
  setDirty(false);
}

async function openParticipant(participant, workerOverride = worker) {
  if (!participant || !workerOverride?.id) return;
  setLoadingDraft(true);
  setMessage("");
  setMileageSettings(null);

  const { data: draft, error } = await supabase
    .from("service_notes")
    .select("*")
    .eq("worker_id", workerOverride.id)
    .eq("participant_id", participant.id)
    .eq("status", "draft")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    console.error("Load participant draft error:", error);
    resetEditorForParticipant(participant);
    setMessage("The saved draft could not be loaded. You can still start a new note.");
  } else if (draft) {
    applyDraftToEditor(draft, participant);
  } else {
    resetEditorForParticipant(participant);
  }

  try {
    const settings = await mileageRequest("worker", participant.id, { query: draft ? { noteId: draft.id } : undefined });
    setMileageSettings(settings);
    setMileageTrips(settings.trips.map(trip => ({ ...trip, key: crypto.randomUUID() })));
    setMileageAttested(false);
    if (settings.trips.length) setSignatureMode("draw");
  } catch (mileageError) {
    setMileageTrips([]);
    if (mileageError.status !== 404) {
      setMileageSettings({ failed: true });
      setMessage("Mileage could not be loaded. Reopen the note before submitting a saved draft.");
    }
  }
  setLoadingDraft(false);
}


async function loadParticipantsForWorker(workerData) {
  setMessage("");
  const { data: assignmentRows, error: assignmentError } = await supabase
    .from("worker_participants")
    .select("participant_id")
    .eq("worker_id", workerData.id);

  if (assignmentError) {
    setParticipants([]);
    setMessage(`Assigned participants could not be loaded: ${assignmentError.message}`);
    setLoadingDraft(false);
    return;
  }

  const participantIds = (assignmentRows || []).map((row) => row.participant_id);

  if (participantIds.length === 0) {
    setParticipants([]);
    setMessage("No participants assigned");
    setLoadingDraft(false);
    return;
  }

  const { data: participantRows, error: participantError } = await supabase
    .from("participants")
    .select(`
      *,
      participant_outcomes (
        id,
        outcome_phrase,
        outcome_statement,
        outcome_action_plan
      ),
      participant_goals (
        id,
        goal_label,
        sort_order,
        active,
        category_name,
        participant_service_id,
        applicable_service_ids,
        detail_prompt,
        requires_detail,
        requires_prompt_level
      ),
      participant_services (
        id,
        service_name,
        active
      )
    `)
    .in("id", participantIds)
    .eq("active", true);

  if (participantError) {
    setParticipants([]);
    setMessage(`Participant information could not be loaded: ${participantError.message}`);
    setLoadingDraft(false);
    return;
  }

  setParticipants(participantRows || []);

  const { data: draftRows, error: draftError } = await supabase
    .from("service_notes")
    .select("participant_id")
    .eq("worker_id", workerData.id)
    .eq("status", "draft")
    .in("participant_id", participantIds);

  if (!draftError) {
    setDraftParticipantIds([...new Set((draftRows || []).map((row) => row.participant_id))]);
  }

  if (participantRows?.length === 1) {
    await openParticipant(participantRows[0], workerData);
  } else {
    setSelectedParticipant(null);
    setCurrentNoteId(null);
    setHasDraft(false);
    setLoadingDraft(false);
  }

}



useEffect(() => {
  async function loadLoggedInWorker() {
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      window.location.href = "/login";
      return;
    }

    const { data: workerData, error } = await supabase
      .from("workers")
      .select("*")
      .eq("auth_user_id", user.id)
      .eq("active", true)
      .single();

    if (error || !workerData) {
      setMessage("No active worker profile found for this login.");
      setLoadingDraft(false);
      return;
    }

    setWorker(workerData);
    await loadParticipantsForWorker(workerData);
  }

  loadLoggedInWorker();
}, []);


  async function handleLogin() {
    setMessage("");

    const { data: workerData } = await supabase
      .from("workers")
      .select("*")
      .eq("pin", pin)
      .eq("active", true)
      .single();

    if (!workerData) {
      setMessage("Invalid PIN");
      return;
    }

    setWorker(workerData);

    const { data: assignmentRows } = await supabase
      .from("worker_participants")
      .select("participant_id")
      .eq("worker_id", workerData.id);

    const participantIds = (assignmentRows || []).map((row) => row.participant_id);

    if (participantIds.length === 0) {
      setParticipants([]);
      setMessage("No participants assigned");
      return;
    }

    const { data: participantRows } = await supabase
      .from("participants")
      .select(`
        *,
        participant_outcomes (
          id,
          outcome_phrase,
          outcome_statement,
          outcome_action_plan
        ),
participant_goals (
  id,
  goal_label,
  sort_order,
  active,
  category_name,
  participant_service_id,
  applicable_service_ids,
  detail_prompt,
  requires_detail,
        requires_prompt_level
),
        participant_services (
          id,
          service_name,
          active
        )
      `)
.in("id", participantIds)
.eq("active", true);

setParticipants(participantRows || []);

if (participantRows?.length === 1) {
  const participant = participantRows[0];
  setSelectedParticipant(participant);

  const firstService = participant.participant_services?.find((s) => s.active);
  setService(firstService?.service_name || "");
}

setMessage("");
}


function getMissingGoalDetailLabels() {
  return visibleGoals
    .filter(
      (goal) =>
        selectedGoals.includes(String(goal.id)) &&
        goal.requires_detail &&
        !String(goalDetails[String(goal.id)] || "").trim()
    )
    .map((goal) => goal.goal_label);
}

function getMissingPromptLevelLabels() {
  return visibleGoals
    .filter(
      (goal) =>
        selectedGoals.includes(String(goal.id)) &&
        goal.requires_prompt_level &&
        !String(promptLevels[String(goal.id)] || "").trim()
    )
    .map((goal) => goal.goal_label);
}

async function handleSubmitNote(lateSubmissionReason = "") {
    if (saving || loadingDraft) return;
    if (!worker || !selectedParticipant) {
      setMessage("Missing worker or participant");
      return;
    }

    if (!noteText.trim()) {
      setMessage("Please complete the service-note narrative.");
      return;
    }

    if (!shiftInterval(shiftDate, timeIn, shiftEndDate, timeOut)) {
      setMessage("Enter valid dates and times. The shift must end after it starts.");
      return;
    }
    if (multipleBlocks) {
      if (!selectedParticipant.continuous_notes_enabled) {
        setMessage("Additional service blocks aren’t currently enabled for this participant.");
        return;
      }
      const result = validateContinuousBlocks(serviceSegments, activeServices);
      if (result.error) { setMessage(result.error); return; }
    }

    const missingGoalDetails = getMissingGoalDetailLabels();
    if (missingGoalDetails.length > 0) {
      setMessage(`Please complete the detail field for: ${missingGoalDetails.join(", ")}`);
      return;
    }

    const missingPromptLevels = getMissingPromptLevelLabels();
    if (missingPromptLevels.length > 0) {
      setMessage(`Please select a prompt level for: ${missingPromptLevels.join(", ")}`);
      return;
    }

    setMessage("");

    if (signatureMode === "typed" && !typedSignature.trim()) {
      setMessage("Please type your signature before submitting.");
      return;
    }

    if (signatureMode === "draw" && !drawnSignature) {
      setMessage("Please draw your signature before submitting.");
      return;
    }

    if (!signatureAttested) {
      setMessage("Please certify that this service note accurately reflects the services you provided.");
      return;
    }

    if (currentNoteId && mileageSettings?.failed) {
      setMessage("Reopen the note before submitting so any saved mileage can be loaded.");
      return;
    }
    if (hasMileage) {
      const validation = validateTrips(mileageTrips, visibleGoals.filter(goal => selectedGoals.includes(String(goal.id))), false, mileageDates);
      if (!canAddMileage || validation.error || !mileageAttested || signatureMode !== "draw") {
        setMessage(!canAddMileage ? "Check the shift details or remove the attached mileage before submitting."
          : validation.error || "Certify the mileage and draw your signature.");
        return;
      }
    }

    setSaving(true);
    setMessage("");

    let session, submission;
    try {
      ({ data: { session } } = await supabase.auth.getSession());
      if (!session?.access_token) {
        setSaving(false);
        setMessage("Your login session expired. Sign in again before submitting this note.");
        return;
      }
      const submitResponse = await fetch("/api/worker/submit-note", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          participantId: selectedParticipant.id,
          currentNoteId,
          shiftDate,
          shiftEndDate,
          lateSubmissionReason,
          timeIn,
          timeOut,
          service,
          location,
          serviceSegments,
          noteText: noteText.trim(),
          selectedGoals: selectedGoals.map(String),
          goalDetails: normalizeGoalDetails(goalDetails),
          promptLevels: normalizeGoalDetails(promptLevels),
          signatureMode,
          typedSignature,
          drawnSignature,
          signatureFont,
          signatureAttested,
          ...(mileageSettings && !mileageSettings.failed ? {
            mileage: hasMileage ? { trips: mileageTrips, attested: mileageAttested } : null,
          } : {}),
        }),
      });
      submission = await submitResponse.json();
      if (!submitResponse.ok) {
        setSaving(false);
        if (submission.noteId) setCurrentNoteId(submission.noteId);
        if (submission.code === "LATE_SUBMISSION_REASON_REQUIRED") {
          setLateSubmissionOpen(true);
          if (lateSubmissionReason) setMessage(submission.error);
          return;
        }
        setMessage(submission.error || "The service note could not be submitted.");
        return;
      }
    } catch (error) {
      console.error("SUBMISSION ERROR:", error);
      setSaving(false);
      setMessage("The service note could not be submitted. Please try again.");
      return;
    }

    setLateSubmissionOpen(false);
    resetEditorForParticipant(selectedParticipant);
    setDraftParticipantIds((current) => current.filter((id) => id !== selectedParticipant.id));

    try {
      const res = await fetch("/api/generate-pdf", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          noteId: submission.noteId,
          sendEmail: true,
        }),
      });

      if (res.ok) {
        const blob = await res.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = createServiceNoteFileName(selectedParticipant.name, shiftDate, service);
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.URL.revokeObjectURL(url);

        setMessage(`${submission.message} PDF downloaded.`);
        setTypedSignature("");
        setDrawnSignature("");

        if (sigCanvasRef.current) {
          sigCanvasRef.current.clear();
        }

        setSignatureMode("typed");
        setSignatureAttested(false);
      } else {
        setMessage(`${submission.message} The PDF download failed.`);
      }
    } catch (err) {
      console.error("PDF ERROR:", err);
      setMessage(`${submission.message} The PDF download failed.`);
    }

    setSaving(false);
  }


const activeServices =
  selectedParticipant?.participant_services?.filter((s) => s.active) || [];

const continuousServices = eligibleContinuousServices(activeServices);
const showBlockControls = selectedParticipant?.continuous_notes_enabled === true || multipleBlocks;
const canAddServiceBlock = selectedParticipant?.continuous_notes_enabled === true
  && continuousServices.some(row => row.service_name === service) && additionalBlocks.length < MAX_SERVICE_BLOCKS - 1;
const activeServiceIds = (primary, extras) => activeServices.filter(row => row.service_name === primary
  || extras.some(block => block.service === row.service_name)).map(row => row.id);
const visibleServiceIds = activeServiceIds(service, additionalBlocks);

const visibleGoals = (selectedParticipant?.participant_goals || [])
  .filter((goal) => goal.active)
  .filter(goal => goalAppliesToServices(goal, visibleServiceIds) || (!multipleBlocks && selectedGoals.includes(String(goal.id))))
  .sort((a, b) => a.sort_order - b.sort_order);

const groupedVisibleGoals = noteGoalGroups(visibleGoals, selectedParticipant?.goal_category_order);

function keepApplicableGoals(primary, extras) {
  const ids = activeServiceIds(primary, extras);
  const available = new Set((selectedParticipant?.participant_goals || []).filter(goal => goal.active && goalAppliesToServices(goal, ids))
    .map(goal => String(goal.id)));
  setSelectedGoals(current => current.filter(id => available.has(String(id))));
}

function changePrimaryService(next) {
  setService(next);
  if (multipleBlocks) {
    keepApplicableGoals(next, additionalBlocks);
    resetBlockCertification();
  }
  else { setSelectedGoals([]); setGoalDetails({}); }
}

function resetBlockCertification() {
  setSignatureAttested(false);
  if (signatureMode === "draw") { setDrawnSignature(""); sigCanvasRef.current?.clear(); }
}

function changeFirstBlockField(setField, value) {
  setField(value);
  if (multipleBlocks) resetBlockCertification();
}

function changeBlocks(next) {
  setAdditionalBlocks(next);
  setDirty(true);
  resetBlockCertification();
  keepApplicableGoals(service, next);
}

function addBlock() {
  if (!canAddServiceBlock) return;
  changeBlocks([...additionalBlocks, nextServiceBlock(additionalBlocks.at(-1) || firstBlock)]);
}

if (mileageParticipant) {
  return <WorkerMileage key={mileageParticipant.id} participant={mileageParticipant}
    onBack={() => setMileageParticipant(null)} />;
}

if (selectedParticipant) {
  return (
    <main
      className="dn-note-page"
      onChangeCapture={(event) => {
        if (event.target.closest("[data-note-editor]")) setDirty(true);
      }}
      style={{
        minHeight: "100vh",
        background: "var(--dn-bg)",
        padding: 30,
        fontFamily: "Arial",
        maxWidth: 700,
        margin: "0 auto",
      }}
    >
      <button type="button" disabled={saving || loadingDraft} onClick={returnToParticipants} style={{ marginBottom: 12 }}>
        ← Back to participants
      </button>
      <div
        className="dn-worker-heading dn-worker-note-header"
        style={{
          marginBottom: 20,
          padding: "18px 20px",
          background: "linear-gradient(135deg, var(--dn-blue-pale) 0%, #ffffff 58%, var(--dn-pink-pale) 100%)",
          border: "1px solid var(--dn-border)",
          borderRadius: 16,
        }}
      >
        <h1 style={{ margin: 0 }}>Service Note</h1>
        <NoteHelp />
      </div>

      <p>Support Service Professional: {worker.name}</p>
      <p>Person Receiving Services: {selectedParticipant.name}</p>
      <WorkerCorrections participantId={selectedParticipant.id} />
      <WorkerRecentNotes key={selectedParticipant.id} participantId={selectedParticipant.id} />
      <fieldset className="dn-note-editor" data-note-editor disabled={saving || loadingDraft}>

      <div
        className="dn-note-fields"
        style={{
          display: "grid",
          gap: 16,
          marginTop: 20,
          maxWidth: 420,
          background: "var(--dn-legacy-panel, #ffffff)",
          padding: 20,
          borderRadius: 16,
          border: "1px solid var(--dn-border)",
        }}
      >
        <h2 className="dn-note-section-title"><span className="dn-step dn-step-blue" aria-hidden="true">01</span>Shift details</h2>
        <ShiftDates startDate={shiftDate} endDate={endDateOverride} startTime={timeIn} endTime={timeOut}
          setStartDate={v => changeFirstBlockField(setShiftDate, v)} setEndDate={v => changeFirstBlockField(setEndDateOverride, v)}
          setStartTime={v => changeFirstBlockField(setTimeIn, v)} setEndTime={v => changeFirstBlockField(setTimeOut, v)}
          showEndDateHint={!multipleBlocks} />

        <div>
          <label
            style={{
              display: "block",
              marginBottom: 6,
              fontWeight: 600,
              color: "var(--dn-text)",
            }}
          >
            Service
          </label>

          <select
            value={service}
            onChange={e => changePrimaryService(e.target.value)}
            style={{
              width: "100%",
              padding: 10,
              fontSize: 16,
              boxSizing: "border-box",
              borderRadius: 10,
              border: "1px solid var(--dn-border)",
              background: "var(--dn-blue-pale)",
            }}
          >
            {multipleBlocks && !continuousServices.some(row => row.service_name === service) && <option value={service}>{service} (unavailable)</option>}
            {(multipleBlocks ? continuousServices : activeServices).map((s) => (
                <option key={s.id} value={s.service_name}>
                  {s.service_name}
                </option>
              ))}
          </select>
        </div>

        <div style={{ marginTop: 15 }}>
          <label
            style={{
              display: "block",
              marginBottom: 6,
              fontWeight: 600,
              color: "var(--dn-text)",
            }}
          >
            Location of Services Provided
          </label>

          <label
            style={{
              display: "block",
              marginBottom: 6,
              fontWeight: 600,
              color: "var(--dn-text)",
            }}
          >
            <input
              type="radio"
              name="location"
              value="home"
              checked={location === "home"}
              onChange={e => changeFirstBlockField(setLocation, e.target.value)}
              style={{ marginRight: 8 }}
            />
            Home
          </label>

          <label style={{ display: "block" }}>
            <input
              type="radio"
              name="location"
              value="community"
              checked={location === "community"}
              onChange={e => changeFirstBlockField(setLocation, e.target.value)}
              style={{ marginRight: 8 }}
            />
            Community
          </label>
        </div>

        {showBlockControls && <>
          <ServiceBlocks blocks={additionalBlocks} services={continuousServices}
            onChange={(key, values) => changeBlocks(additionalBlocks.map(block => block.key === key ? { ...block, ...values } : block))}
            onRemove={key => changeBlocks(additionalBlocks.filter(block => block.key !== key))} />
          {canAddServiceBlock && <div><button type="button" onClick={addBlock}>Add another service block</button></div>}
        </>}

        <div
          className="dn-note-goals"
          style={{
            marginTop: 20,
            padding: 16,
            border: "1px solid var(--dn-border)",
            borderRadius: 12,
            background: "var(--dn-legacy-panel, #fff)",
          }}
        >
          <h2 className="dn-note-section-title"><span className="dn-step dn-step-pink" aria-hidden="true">02</span>Goals worked on</h2>

          {visibleGoals.length > 0 ? (
            <div style={{ display: "grid", gap: 16 }}>
              {groupedVisibleGoals.map(({ category, goals }) => (
                <div key={category}>
                  <div
                    className="dn-note-category"
                    style={{
                      fontWeight: 700,
                      fontSize: 14,
                      marginBottom: 8,
                      color: "var(--dn-blue)",
                      background: "var(--dn-yellow-pale)",
                      borderLeft: "5px solid var(--dn-pink)",
                      borderRadius: 7,
                      padding: "7px 9px",
                    }}
                  >
                    {category}
                  </div>

                  <div style={{ display: "grid", gap: 10 }}>
                    {goals.map((goal) => {
                      const goalId = String(goal.id);
                      const isChecked = selectedGoals.includes(goalId);

                      return (
                        <div
                          key={goal.id}
                          className="dn-note-goal"
                          style={{
                            padding: 10,
                            border: isChecked ? "2px solid var(--dn-pink)" : "1px solid var(--dn-border)",
                            borderRadius: 10,
                            background: isChecked ? "var(--dn-yellow-pale)" : "var(--dn-legacy-panel, #ffffff)",
                          }}
                        >
                          <label
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 10,
                              cursor: "pointer",
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={(e) => {
                                const checked = e.target.checked;

                                setSelectedGoals((prev) =>
                                  checked
                                    ? [...prev, goalId]
                                    : prev.filter((id) => id !== goalId)
                                );

                                if (!checked) {
                                  setGoalDetails((prev) => {
                                    const next = { ...prev };
                                    delete next[goalId];
                                    return next;
                                  });

                                  setPromptLevels((prev) => {
                                    const next = { ...prev };
                                    delete next[goalId];
                                    return next;
                                  });
                                }
                              }}
                            />
                            <span>{goal.goal_label}</span>
                          </label>

                          {isChecked && goal.requires_prompt_level && (
                            <div className="dn-note-response" style={{ marginTop: 10 }}>
                              <label htmlFor={`prompt-${goalId}`} style={{ fontSize: 13, fontWeight: 700 }}>
                                Prompt level <small>Required</small>
                              </label>
                              <select
                                id={`prompt-${goalId}`}
                                required
                                aria-required="true"
                                value={promptLevels[goalId] || ""}
                                onChange={(e) =>
                                  setPromptLevels((prev) => ({
                                    ...prev,
                                    [goalId]: e.target.value,
                                  }))
                                }
                                style={{
                                  width: "100%",
                                  padding: "10px 12px",
                                  borderRadius: 8,
                                  border: "1px solid var(--dn-border)",
                                  fontSize: 14,
                                  boxSizing: "border-box",
                                  marginTop: 6,
                                }}
                              >
                                <option value="">Select prompt level</option>
                                {getParticipantPromptLevels(selectedParticipant).map((level) => (
                                  <option key={level} value={level}>
                                    {level}
                                  </option>
                                ))}
                              </select>
                            </div>
                          )}

                          {isChecked && goal.requires_detail && (
                            <div className="dn-note-response" style={{ marginTop: 10 }}>
                              <label htmlFor={`detail-${goalId}`}>{goal.detail_prompt || "Add details"}<small>Required</small></label>
                              <input
                                id={`detail-${goalId}`}
                                type="text"
                                required
                                aria-required="true"
                                placeholder={goal.detail_prompt || "Add details"}
                                value={goalDetails[goalId] || ""}
                                onChange={(e) =>
                                  setGoalDetails((prev) => ({
                                    ...prev,
                                    [goalId]: e.target.value,
                                  }))
                                }
                                style={{
                                  width: "100%",
                                  padding: "10px 12px",
                                  borderRadius: 8,
                                  border: "1px solid var(--dn-border)",
                                  fontSize: 14,
                                  boxSizing: "border-box",
                                }}
                              />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p style={{ margin: 0 }}>No goals set for this service.</p>
          )}
        </div>

        <div style={{ marginTop: 20 }}>
          <h2 className="dn-note-section-title"><span className="dn-step dn-step-yellow" aria-hidden="true">03</span>Activities &amp; support</h2>
          <label
            htmlFor="noteText"
            style={{
              display: "block",
              fontWeight: 700,
              marginBottom: 8,
            }}
          >
            {activitiesSupportPrompt}
          </label>

          <textarea
            id="noteText"
            placeholder="Write service note..."
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
            style={{
              width: "100%",
              minHeight: 180,
              padding: 12,
              borderRadius: 12,
              border: "1px solid var(--dn-border)",
              fontSize: 16,
              resize: "vertical",
              background: "var(--dn-legacy-panel, #fff)",
              boxSizing: "border-box",
            }}
          />
        </div>

        {mileageSettings?.googleLookupPractice && <MileageLookupPractice key={selectedParticipant.id} participantId={selectedParticipant.id} />}
        <MileageTrips participantId={selectedParticipant.id} shiftDate={shiftDate}
          settings={mileageSettings} eligible={canAddMileage} trips={mileageTrips} tripDates={mileageDates}
          unavailableReason={hasMileageSetup && !canAddMileage ? noteMileageUnavailableReason(mileageBlocks) : undefined}
          goals={visibleGoals.filter(goal => selectedGoals.includes(String(goal.id)))} onChange={changeMileage} />
        <div style={{ marginTop: 20 }}>
          <label
            style={{
              display: "block",
              marginBottom: 6,
              fontWeight: 600,
              color: "var(--dn-text)",
            }}
          >
            <span className="dn-note-section-title"><span className="dn-step dn-step-teal" aria-hidden="true">04</span>Signature</span>
            {hasMileage ? "A drawn signature is required when you include mileage." : "Signature Type"}
          </label>

          {!hasMileage && <label
            style={{
              display: "block",
              marginBottom: 6,
              fontWeight: 600,
              color: "var(--dn-text)",
            }}
          >
            <input
              type="radio"
              name="signatureMode"
              value="typed"
              checked={signatureMode === "typed"}
              onChange={(e) => setSignatureMode(e.target.value)}
              style={{ marginRight: 8 }}
            />
            Type Signature
          </label>}

          <label style={{ display: "block" }}>
            <input
              type="radio"
              name="signatureMode"
              value="draw"
              checked={signatureMode === "draw"}
              onChange={(e) => setSignatureMode(e.target.value)}
              style={{ marginRight: 8 }}
            />
            Draw Signature
          </label>
        </div>

        {signatureMode === "typed" && (
          <div style={{ marginTop: "1rem", marginBottom: "1rem" }}>
            <label
              htmlFor="typedSignature"
              style={{
                display: "block",
                fontWeight: "600",
                marginBottom: "0.4rem",
              }}
            >
              SSP Signature
            </label>
            <input
              id="typedSignature"
              type="text"
              value={typedSignature}
              onChange={(e) => setTypedSignature(e.target.value)}
              placeholder="Enter your full name"
              style={{
                width: "100%",
                padding: "0.65rem",
                fontSize: "1rem",
                border: "1px solid #ccc",
                borderRadius: "6px",
              }}
            />
          </div>
        )}

        {signatureMode === "typed" && (
          <div style={{ marginBottom: "1rem" }}>
            <label
              htmlFor="signatureFont"
              style={{
                display: "block",
                fontWeight: "600",
                marginBottom: "0.4rem",
              }}
            >
              Signature Font
            </label>
            <select
              id="signatureFont"
              value={signatureFont}
              onChange={(e) => setSignatureFont(e.target.value)}
              style={{
                width: "100%",
                padding: "0.65rem",
                fontSize: "1rem",
                border: "1px solid #ccc",
                borderRadius: "6px",
              }}
            >
              <option value="Pacifico">Pacifico</option>
              <option value="GreatVibes">Great Vibes</option>
              <option value="Allura">Allura</option>
              <option value="AlexBrush">Alex Brush</option>
            </select>
          </div>
        )}

        {signatureMode === "draw" && (
          <div style={{ marginTop: "1rem", marginBottom: "1rem" }}>
            <label
              style={{
                display: "block",
                fontWeight: "600",
                marginBottom: "0.4rem",
              }}
            >
              SSP Signature
            </label>

            <div
              style={{
                border: "1px solid #ccc",
                borderRadius: "6px",
                width: "100%",
                height: 150,
                background: "white",
              }}
            >
              <SignatureCanvas
                key={hasMileage ? "mileage-signature" : "service-note-signature"}
                ref={sigCanvasRef}
                penColor="black"
                clearOnResize={!hasMileage}
                minWidth={1.5}
                maxWidth={3}
                canvasProps={{
                  ...(!hasMileage ? { width: 500, height: 150 } : { "aria-label": "Draw your signature" }),
                  style: { display: "block", width: "100%", height: "150px", touchAction: "none" },
                }}
                onEnd={() => {
                  setDirty(true);
                  if (sigCanvasRef.current.isEmpty()) return;
                  const dataURL = hasMileage ? mileageSignatureImage(sigCanvasRef.current) : sigCanvasRef.current.toDataURL();
                  setDrawnSignature(dataURL);
                }}
              />
            </div>
            {drawnSignature && <p className="dn-draft-hint">A drawn signature is attached. Draw again to replace it.</p>}
            {hasMileage && <button type="button" onClick={() => {
              sigCanvasRef.current?.clear(); setDrawnSignature(""); setDirty(true);
            }}>Clear signature</button>}
          </div>
        )}
        {hasMileage && <label style={{ display: "block", marginTop: 14 }}>
          <input type="checkbox" checked={mileageAttested} onChange={e => setMileageAttested(e.target.checked)} />{" "}
          {MILEAGE_ATTESTATION} My drawn signature also signs the mileage log.
        </label>}
        <label
          style={{
            display: "flex",
            gap: 10,
            alignItems: "flex-start",
            marginTop: 18,
            padding: 12,
            border: "1px solid var(--dn-border)",
            borderRadius: 10,
            background: "var(--dn-legacy-panel, #fff)",
            lineHeight: 1.4,
          }}
        >
          <input
            type="checkbox"
            checked={signatureAttested}
            onChange={(e) => setSignatureAttested(e.target.checked)}
            style={{ marginTop: 3 }}
          />
          <span>
            I certify that this service note accurately reflects the services I provided.
          </span>
        </label>
      </div>

      </fieldset>
      <NoteActions busy={saving || loadingDraft} canClear={Boolean(dirty || currentNoteId)}
        onSubmit={() => handleSubmitNote()} onSave={handleSaveDraft} onClear={handleDeleteDraft}
        onBack={returnToParticipants} />
      <LateSubmissionDialog open={lateSubmissionOpen} busy={saving}
        message={lateSubmissionOpen ? message : ""} onSubmit={handleSubmitNote}
        onClose={() => { setLateSubmissionOpen(false); setMessage(""); }} />

      <p className="dn-draft-hint">Save Note keeps an unfinished draft. Changes aren’t saved automatically.</p>
      <p role="status" style={{ marginTop: 10 }}>{!lateSubmissionOpen && message}</p>

      <details style={{ marginTop: 20, padding: 12, border: "1px solid #ccc", borderRadius: 6 }}>
        <summary style={{ cursor: "pointer", fontWeight: 800 }}>Outcome Information</summary>
        {(selectedParticipant.participant_outcomes || []).length ? selectedParticipant.participant_outcomes.map((outcome, index) => (
          <div key={outcome.id || index} style={{ marginTop: 12, padding: 12, borderRadius: 8, background: "var(--dn-blue-pale)" }}>
            <p><strong>Outcome Phrase:</strong> {outcome.outcome_phrase || "Not set"}</p>
            <p><strong>Outcome Statement:</strong> {outcome.outcome_statement || "Not set"}</p>
            <p><strong>Outcome Action Plan:</strong> {outcome.outcome_action_plan || "Not set"}</p>
          </div>
        )) : <p>No outcomes are set.</p>}
      </details>

      <div
        style={{
          width: "100%",
          maxWidth: 500,
          fontSize: 12,
          color: "var(--dn-muted, #666)",
          marginTop: 40,
          paddingTop: 20,
          borderTop: "1px solid #e5e5e5",
          textAlign: "center",
        }}
      >
        DreamNote Beta by Brad Beck. Please send feedback to{" "}
        <a href="mailto:bradley@supportsbroker.com">bradley@supportsbroker.com</a>
      </div>
    </main>
  );
}

async function handleSaveDraft() {
  if (saving || loadingDraft) return;
  setSaving(true);
  setMessage("");

  const participantObject =
    typeof selectedParticipant === "object"
      ? selectedParticipant
      : participants.find((p) => p.id === selectedParticipant);

  const participantId = participantObject?.id || selectedParticipant;

  if (!participantId) {
    setSaving(false);
    setMessage("No participant selected.");
    return;
  }

  if (!worker?.id) {
    setSaving(false);
    setMessage("Worker not found.");
    return;
  }

  let noteId = currentNoteId;
  const lastBlock = serviceSegments.at(-1);

  const payload = {
    worker_id: worker.id,
    participant_id: participantId,
    shift_date: shiftDate,
    shift_end_date: lastBlock?.endDate || shiftEndDate,
    time_in: timeIn,
    time_out: lastBlock?.endTime || timeOut,
    location,
    service,
    service_segments: multipleBlocks ? serviceSegments : null,
    narrative: noteText.trim(),
    goals: selectedGoals.map(String),
    goal_details: normalizeGoalDetails(goalDetails),
    prompt_levels: normalizeGoalDetails(promptLevels),
    worker_signature_mode: signatureMode,
    worker_typed_signature: signatureMode === "typed" ? typedSignature : null,
    worker_drawn_signature: signatureMode === "draw" ? drawnSignature : null,
    worker_signature_font: signatureFont,
    worker_signature_date: shiftDate,
    status: "draft",
  };

  if (!noteId) {
    const { data, error } = await supabase
      .from("service_notes")
      .insert([payload])
      .select()
      .maybeSingle();

    if (error || !data) {
      console.error("Create draft error:", error);
      setSaving(false);
      setMessage("Could not save the draft. Your changes are still here.");
      return;
    }

    noteId = data.id;
    setCurrentNoteId(data.id);
    setHasDraft(true);
    setDraftParticipantIds((current) => [...new Set([...current, participantId])]);
  } else {
    const { data, error } = await supabase
      .from("service_notes")
      .update(payload)
      .eq("id", noteId)
      .eq("worker_id", worker.id)
      .eq("participant_id", participantId)
      .eq("status", "draft")
      .select("id").maybeSingle();

    if (error || !data) {
      console.error("Update draft error:", error);
      setSaving(false);
      setMessage("Could not update the draft. Your changes are still here.");
      return;
    }
    setDraftParticipantIds((current) => [...new Set([...current, participantId])]);
  }

  if (mileageSettings && !mileageSettings.failed) {
    try {
      await mileageRequest("worker", participantId, {
        body: { action: "draft", noteId, trips: mileageTrips },
      });
    } catch (error) {
      setSaving(false);
      setMessage(`The note was saved, but mileage was not. ${error.message}`);
      return;
    }
  }
  setSaving(false);
  setDirty(false);
  setMessage("Draft saved.");
}

  async function handleDeleteDraft() {
    if (!dirty && !currentNoteId) return;
    if (!window.confirm("Clear this note? This removes any saved draft for this note and can’t be undone.")) return;
    if (!currentNoteId) {
      resetEditorForParticipant(selectedParticipant);
      setMessage("Note cleared.");
      return;
    }

    setSaving(true);
    setMessage("");

    const { data, error } = await supabase
      .from("service_notes")
      .delete()
      .eq("id", currentNoteId)
      .eq("worker_id", worker.id)
      .eq("participant_id", selectedParticipant?.id)
      .eq("status", "draft")
      .select("id").maybeSingle();

    setSaving(false);

    if (error || !data) {
      setMessage("Could not delete draft.");
      return;
    }

    setDraftParticipantIds((current) => current.filter((id) => id !== selectedParticipant?.id));
    resetEditorForParticipant(selectedParticipant);
    setMessage("Note cleared.");
  }

  if (worker && loadingDraft) {
    return (
      <main style={{ padding: 30, fontFamily: "Arial", maxWidth: 700, margin: "0 auto" }}>
        <h1>DreamNote</h1>
        <p>Loading saved note...</p>
      </main>
    );
  }

  if (worker) {
    return (
      <main style={{ padding: 30, fontFamily: "Arial", maxWidth: 700, margin: "0 auto" }}>
        <h1>DreamNote</h1>
        <p>Welcome, {worker.name}</p>
        <WorkerCorrections />
        <h2>Assigned Persons Receiving Services</h2>

        {participants.length === 0 ? (
          <p>No persons receiving services assigned.</p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {participants.map((participant) => (
              <div key={participant.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "stretch", gap: 8 }}>
              <button type="button"
                onClick={() => openParticipant(participant)}
                style={{
                  flex: "1 1 210px",
                  padding: 12,
                  fontSize: 16,
                  textAlign: "left",
                  cursor: "pointer",
                  borderRadius: 10,
                  border: "1px solid var(--dn-border)",
                  background: draftParticipantIds.includes(participant.id) ? "var(--dn-yellow-pale)" : "var(--dn-legacy-panel, #ffffff)",
                }}
              >
                <strong>{participant.name}</strong>
                {draftParticipantIds.includes(participant.id) && (
                  <span style={{ display: "block", marginTop: 4, color: "var(--dn-alert, #92400e)", fontSize: 14 }}>
                    Saved draft — tap to resume
                  </span>
                )}
              </button>
              {mileageReadyIds.includes(participant.id) && <button type="button"
                aria-label={`Mileage for ${participant.name}`} onClick={() => setMileageParticipant(participant)}>Mileage</button>}
              </div>
            ))}
          </div>
        )}
      </main>
    );
  }

  return (
    <main
      style={{
        padding: 30,
        fontFamily: "Arial",
        maxWidth: 500,
        margin: "0 auto",
        minHeight: "100vh",
        display: "flex",
        flexDirection: "column",
      }}
    >
      <div style={{ flex: 1 }}>
        <h1>DreamNote</h1>

        <input
          type="password"
          placeholder="Enter support service professional PIN"
          value={pin}
          onChange={(e) => setPin(e.target.value)}
          style={{
            width: "100%",
            padding: 12,
            fontSize: 16,
            marginTop: 10,
            marginBottom: 12,
            boxSizing: "border-box",
          }}
        />

        <button
          onClick={handleLogin}
          style={{
            padding: "10px 18px",
            fontSize: 16,
            cursor: "pointer",
          }}
        >
          Sign in
        </button>

        <p>{message}</p>
      </div>
    </main>
  );
}
