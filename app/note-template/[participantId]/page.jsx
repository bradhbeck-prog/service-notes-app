"use client";

import { useEffect, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { supabase } from "../../../lib/supabase";
import ShiftDates from "../../components/ShiftDates";
import ServiceBlocks from "../../components/ServiceBlocks";
import NoteActions from "../../components/NoteActions";
import { easternShiftDefaults, suggestedEndDate } from "../../../lib/shift-dates.mjs";
import { noteGoalGroups } from "../../../lib/goal-category-order.mjs";
import { MileageTrips, readAdminMileageView } from "../../components/Mileage";
import { WorkerMileage } from "../../components/WorkerMileage";
import { noteMileageDates, noteMileageUnavailableReason, MILEAGE_ATTESTATION } from "../../../lib/mileage.mjs";
import { activitiesSupportPrompt } from "../../../lib/note-form-copy.mjs";
import { MAX_SERVICE_BLOCKS, eligibleContinuousServices, goalAppliesToServices, nextServiceBlock, serviceBlock } from "../../../lib/continuous-service-notes.mjs";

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
  const rawLevels =
    Array.isArray(participant?.prompt_levels) && participant.prompt_levels.length > 0
      ? participant.prompt_levels
      : DEFAULT_PROMPT_LEVELS;

  const normalized = rawLevels
    .map(normalizePromptLevel)
    .filter(Boolean)
    .filter((level, index, levels) => levels.indexOf(level) === index);

  const orderedKnownLevels = DEFAULT_PROMPT_LEVELS.filter((level) =>
    normalized.includes(level)
  );
  const customLevels = normalized.filter((level) => !DEFAULT_PROMPT_LEVELS.includes(level));

  return [...orderedKnownLevels, ...customLevels];
}

function getTodayDate() {
  return easternShiftDefaults().date;
}

function getCurrentTime() {
  return easternShiftDefaults().time;
}

export default function NoteTemplatePreviewPage() {
  const params = useParams();
  const searchParams = useSearchParams();
  const participantId = params?.participantId;
  const workerId = searchParams.get("workerId");
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [participant, setParticipant] = useState(null);
  const [viewerRole, setViewerRole] = useState("");
  const [shiftDate, setShiftDate] = useState(getTodayDate());
  const [endDateOverride, setEndDateOverride] = useState(null);
  const [timeIn, setTimeIn] = useState(getCurrentTime());
  const [timeOut, setTimeOut] = useState(getCurrentTime());
  const [location, setLocation] = useState("community");
  const [service, setService] = useState("");
  const [additionalBlocks, setAdditionalBlocks] = useState([]);
  const [selectedGoals, setSelectedGoals] = useState([]);
  const [promptLevels, setPromptLevels] = useState({});
  const [signatureMode, setSignatureMode] = useState("typed");
  const [signatureFont, setSignatureFont] = useState("Pacifico");
  const [signatureAttested, setSignatureAttested] = useState(false);
  const [mileageView, setMileageView] = useState(null);
  const [mileageTrips, setMileageTrips] = useState([]);
  const [showWorkerMileage, setShowWorkerMileage] = useState(false);

  useEffect(() => {
    async function loadTemplate() {
      setLoading(true);
      setMessage("");

      const {
        data: { session },
      } = await supabase.auth.getSession();

      if (!session?.access_token) {
        window.location.href = "/login";
        return;
      }

      const response = await fetch(`/api/note-template/${participantId}`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });

      const result = await response.json();

      if (!response.ok) {
        setMessage(result.error || "The note template could not be loaded.");
        setLoading(false);
        return;
      }

      const loadedParticipant = result.participant;
      setParticipant(loadedParticipant);
      setAdditionalBlocks([]);
      setViewerRole(result.viewerRole || "");

      const firstService = loadedParticipant.participant_services?.find((s) => s.active);
      setService(firstService?.service_name || "");
      setLoading(false);
    }

    if (participantId) loadTemplate();
  }, [participantId]);

  useEffect(() => {
    setMileageView(null); setMileageTrips([]); setShowWorkerMileage(false);
    if (viewerRole !== "admin" || !workerId || !participantId) return;
    const controller = new AbortController();
    readAdminMileageView(participantId, { view: "worker", workerId, signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setMileageView(result); })
      .catch(error => { if (!controller.signal.aborted) setMileageView({ error: error.message }); });
    return () => controller.abort();
  }, [viewerRole, participantId, workerId]);
  const mileageReady = viewerRole === "admin" && Boolean(workerId) && mileageView?.ready === true;
  const hasMileage = mileageReady && mileageTrips.length > 0;
  const multipleBlocks = additionalBlocks.length > 0;
  const mileageBlocks = [
    serviceBlock({ service, startDate: shiftDate, startTime: timeIn, endDate: endDateOverride, endTime: timeOut, location }),
    ...additionalBlocks.map(serviceBlock),
  ];
  const mileageDates = noteMileageDates(mileageBlocks);
  const canAddMileage = mileageReady && mileageDates.length > 0;

  const activeServices = participant?.participant_services?.filter((s) => s.active) || [];
  const continuousServices = eligibleContinuousServices(activeServices);
  const canAddBlock = participant?.continuous_notes_enabled === true
    && continuousServices.some(row => row.service_name === service) && additionalBlocks.length < MAX_SERVICE_BLOCKS - 1;
  const serviceIds = (primary, blocks) => activeServices.filter(row => row.service_name === primary
    || blocks.some(block => block.service === row.service_name)).map(row => row.id);
  const visibleServiceIds = serviceIds(service, additionalBlocks);

  function updateBlocks(next, primary = service) {
    setAdditionalBlocks(next);
    const allowed = new Set((participant?.participant_goals || [])
      .filter(goal => goal.active && goalAppliesToServices(goal, serviceIds(primary, next))).map(goal => String(goal.id)));
    setSelectedGoals(current => current.filter(id => allowed.has(id)));
  }

  const visibleGoals = (participant?.participant_goals || [])
    .filter((goal) => goal.active)
    .filter(goal => goalAppliesToServices(goal, visibleServiceIds) || (!multipleBlocks && selectedGoals.includes(String(goal.id))))
    .sort((a, b) => a.sort_order - b.sort_order);

  const groupedVisibleGoals = noteGoalGroups(visibleGoals, participant?.goal_category_order);

  const cardStyle = {
    marginTop: 18,
    padding: 18,
    border: "1px solid var(--dn-border)",
    borderRadius: 16,
    background: "var(--dn-legacy-panel, #ffffff)",
  };

  const inputStyle = {
    width: "100%",
    padding: 10,
    fontSize: 16,
    boxSizing: "border-box",
    borderRadius: 10,
    border: "1px solid var(--dn-border)",
    background: "var(--dn-blue-pale)",
  };

  const disabledInputStyle = {
    ...inputStyle,
    color: "var(--dn-muted, #64748b)",
    background: "var(--dn-legacy-panel, #f8fafc)",
  };

  const requestedReturnPath = searchParams.get("returnTo") || "";
  const returnPath =
    requestedReturnPath === "/admin" ||
    requestedReturnPath === "/cle" ||
    requestedReturnPath === `/admin/cle-preview/${participantId}`
      ? requestedReturnPath
      : viewerRole === "admin"
        ? "/admin"
        : "/cle";
  const returnLabel = returnPath === "/cle" ? "Back to CLE Portal" : returnPath === "/admin" ? "Back to Admin" : "Back to CLE Preview";

  if (loading) {
    return (
      <main style={{ padding: 30, fontFamily: "Arial", maxWidth: 760, margin: "0 auto" }}>
        <h1>DreamNote Template Preview</h1>
        <p>Loading...</p>
      </main>
    );
  }
  if (participant && mileageReady && mileageView.standalone && showWorkerMileage) {
    return <WorkerMileage key={workerId} participant={participant} previewSettings={mileageView.settings}
      onBack={() => setShowWorkerMileage(false)} />;
  }

  return (
    <main
      className="dn-note-page"
      style={{
        minHeight: "100vh",
        background: "var(--dn-bg)",
        padding: 30,
        fontFamily: "Arial",
        maxWidth: 760,
        margin: "0 auto",
      }}
    >
      <button
        type="button"
        onClick={() => { window.location.href = returnPath; }}
        style={{ position: "sticky", top: 10, zIndex: 20, padding: "10px 14px", marginBottom: 14, borderRadius: 10, border: "1px solid var(--dn-border)", background: "var(--dn-legacy-panel, #ffffff)", color: "#1f2937", fontWeight: 700, boxShadow: "0 4px 14px rgba(31,41,55,.14)" }}
      >
        ← {returnLabel}
      </button>
      <div
        style={{
          marginBottom: 16,
          padding: 14,
          borderRadius: 14,
          background: "var(--dn-warm-panel, #fffbeb)",
          border: "1px solid #f59e0b",
          color: "var(--dn-alert, #92400e)",
          fontWeight: 700,
        }}
      >
        {viewerRole === "admin" && workerId ? "Read-only worker view. Try the note and mileage controls. Nothing can be signed, saved to an account, or sent from here."
          : "Read-only worker note template preview. You can view goal prompts and required fields, but nothing can be submitted here."}
      </div>

      <div
        className="dn-worker-heading"
        style={{
          marginBottom: 20,
          padding: "18px 20px",
          background: "linear-gradient(135deg, var(--dn-blue-pale) 0%, #ffffff 58%, var(--dn-pink-pale) 100%)",
          border: "1px solid var(--dn-border)",
          borderRadius: 16,
        }}
      >
        <h1 style={{ margin: 0 }}>Service Note</h1>
        <p style={{ marginBottom: 0, color: "var(--dn-muted, #4b5563)" }}>
          {mileageView?.workerName ? `Viewing as ${mileageView.workerName}` : viewerRole === "admin" ? "Admin preview" : "CLE preview"}
        </p>
      </div>
      {viewerRole === "admin" && workerId && <div style={{ marginBottom: 14 }}>
        {mileageReady && mileageView.standalone ? <button type="button" onClick={() => setShowWorkerMileage(true)}>Mileage · past shifts and saved routes</button>
          : <p role="status">{mileageView?.error || (mileageView ? "Standalone mileage isn’t available for this assignment." : "Checking worker mileage access…")}</p>}
      </div>}

      {message ? (
        <section style={cardStyle}>
          <p style={{ color: "var(--dn-alert, #b45309)" }}>{message}</p>
        </section>
      ) : null}

      {participant ? (
        <>
          <p>Support Service Professional: {mileageView?.workerName || "Worker Name"}</p>
          <p>Person Receiving Services: {participant.name}</p>

          <div className="dn-note-fields" style={{ display: "grid", gap: 16, marginTop: 20, ...cardStyle }}>
            <h2 className="dn-note-section-title"><span className="dn-step dn-step-blue" aria-hidden="true">01</span>Shift details</h2>
            <ShiftDates startDate={shiftDate} endDate={endDateOverride} startTime={timeIn} endTime={timeOut}
              setStartDate={setShiftDate} setEndDate={setEndDateOverride} setStartTime={setTimeIn} setEndTime={setTimeOut}
              showEndDateHint={!multipleBlocks} />

            <div>
              <label style={{ display: "block", marginBottom: 6, fontWeight: 600 }}>
                Service
              </label>
              <select
                value={service}
                onChange={(e) => {
                  setService(e.target.value);
                  if (multipleBlocks) updateBlocks(additionalBlocks, e.target.value);
                  else { setSelectedGoals([]); setPromptLevels({}); }
                }}
                style={inputStyle}
              >
                {(multipleBlocks ? continuousServices : activeServices).map((s) => (
                  <option key={s.id} value={s.service_name}>
                    {s.service_name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <div style={{ fontWeight: 600, marginBottom: 8 }}>
                Location of Services Provided
              </div>
              <label style={{ display: "block", marginBottom: 6, fontWeight: 600 }}>
                <input
                  type="radio"
                  name="location"
                  value="home"
                  checked={location === "home"}
                  onChange={(e) => setLocation(e.target.value)}
                  style={{ marginRight: 8 }}
                />
                Home
              </label>
              <label style={{ display: "block", fontWeight: 600 }}>
                <input
                  type="radio"
                  name="location"
                  value="community"
                  checked={location === "community"}
                  onChange={(e) => setLocation(e.target.value)}
                  style={{ marginRight: 8 }}
                />
                Community
              </label>
            </div>

            <ServiceBlocks blocks={additionalBlocks} services={continuousServices}
              onChange={(key, values) => updateBlocks(additionalBlocks.map(block => block.key === key ? { ...block, ...values } : block))}
              onRemove={key => updateBlocks(additionalBlocks.filter(block => block.key !== key))} />
            {canAddBlock && <div><button type="button" onClick={() => updateBlocks([...additionalBlocks,
              nextServiceBlock(additionalBlocks.at(-1) || { endDate: endDateOverride ?? suggestedEndDate(shiftDate, timeIn, timeOut), endTime: timeOut }),
            ])}>Add another service block</button></div>}

            <div
              className="dn-note-goals"
              style={{
                marginTop: 10,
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
                          color: "var(--dn-primary)",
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
                                border: "1px solid var(--dn-border)",
                                borderRadius: 10,
                                background: "var(--dn-legacy-panel, #fafafa)",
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
                                    {getParticipantPromptLevels(participant).map((level) => (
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
                                    disabled
                                    placeholder={goal.detail_prompt || "Add details"}
                                    style={disabledInputStyle}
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

            <div style={{ marginTop: 10 }}>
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
                disabled
                placeholder="Write service note..."
                style={{
                  width: "100%",
                  minHeight: 180,
                  padding: 12,
                  borderRadius: 12,
                  border: "1px solid var(--dn-border)",
                  fontSize: 16,
                  resize: "vertical",
                  background: "var(--dn-legacy-panel, #f8fafc)",
                  boxSizing: "border-box",
                }}
              />
            </div>

            {mileageReady && <MileageTrips participantId={participantId} shiftDate={shiftDate} settings={mileageView.settings}
              unavailableReason={!canAddMileage ? noteMileageUnavailableReason(mileageBlocks) : undefined}
              eligible={canAddMileage} trips={mileageTrips} tripDates={mileageDates} goals={visibleGoals.filter(goal => selectedGoals.includes(String(goal.id)))}
              onChange={setMileageTrips} />}
            <div style={{ marginTop: 10 }}>
              <label style={{ display: "block", marginBottom: 6, fontWeight: 600 }}>
                <span className="dn-note-section-title"><span className="dn-step dn-step-teal" aria-hidden="true">04</span>Signature</span>
                {hasMileage ? "A drawn signature is required when you include mileage." : "Signature Type"}
              </label>
              {!hasMileage && <>
              <label style={{ display: "block", marginBottom: 6, fontWeight: 600 }}>
                <input
                  type="radio"
                  name="signatureMode"
                  value="typed"
                  checked={signatureMode === "typed"}
                  onChange={(e) => setSignatureMode(e.target.value)}
                  style={{ marginRight: 8 }}
                />
                Type Signature
              </label>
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
              </>}
            </div>

            {!hasMileage && signatureMode === "typed" ? (
              <>
                <div style={{ marginTop: "1rem" }}>
                  <label
                    htmlFor="typedSignature"
                    style={{ display: "block", fontWeight: "600", marginBottom: "0.4rem" }}
                  >
                    SSP Signature
                  </label>
                  <input
                    id="typedSignature"
                    type="text"
                    disabled
                    placeholder="Enter your full name"
                    style={disabledInputStyle}
                  />
                </div>

                <div>
                  <label
                    htmlFor="signatureFont"
                    style={{ display: "block", fontWeight: "600", marginBottom: "0.4rem" }}
                  >
                    Signature Font
                  </label>
                  <select
                    id="signatureFont"
                    value={signatureFont}
                    onChange={(e) => setSignatureFont(e.target.value)}
                    style={inputStyle}
                  >
                    <option value="Pacifico">Pacifico</option>
                    <option value="GreatVibes">Great Vibes</option>
                    <option value="Allura">Allura</option>
                    <option value="AlexBrush">Alex Brush</option>
                  </select>
                </div>
              </>
            ) : (
              <div>
                <label style={{ display: "block", fontWeight: "600", marginBottom: "0.4rem" }}>
                  SSP Signature
                </label>
                <div
                  style={{
                    border: "1px solid #ccc",
                    borderRadius: "6px",
                    width: "100%",
                    height: 150,
                    background: "var(--dn-legacy-panel, #f8fafc)",
                    display: "grid",
                    placeItems: "center",
                    color: "var(--dn-muted, #64748b)",
                  }}
                >
                  Signature drawing area
                </div>
              </div>
            )}

            <label
              style={{
                display: "flex",
                gap: 10,
                alignItems: "flex-start",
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

            {hasMileage && <p><label><input type="checkbox" disabled /> {MILEAGE_ATTESTATION}</label></p>}
            <NoteActions preview />
          </div>

          <details style={cardStyle}>
            <summary style={{ cursor: "pointer", fontWeight: 800, fontSize: 20 }}>Outcome Information</summary>
            {(participant.participant_outcomes || []).length ? participant.participant_outcomes.map((outcome, index) => <div key={outcome.id || index} style={{ marginTop: 12, padding: 12, borderRadius: 9, background: "var(--dn-blue-pale)" }}><p><strong>Outcome Phrase:</strong> {outcome.outcome_phrase || "Not set"}</p><p><strong>Outcome Statement:</strong> {outcome.outcome_statement || "Not set"}</p><p><strong>Outcome Action Plan:</strong> {outcome.outcome_action_plan || "Not set"}</p></div>) : <p>No outcomes are set.</p>}
          </details>
        </>
      ) : null}
    </main>
  );
}
