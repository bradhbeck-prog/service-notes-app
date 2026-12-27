"use client";

import { useEffect, useId, useRef, useState } from "react";
import SignatureCanvas from "react-signature-canvas";
import { supabase } from "../../lib/supabase";
import {
  applyRememberedDistance, reverseTripDistance, isPastMileageWindow, MAX_MILEAGE_TRIPS, MILEAGE_AGE_WARNING, MILEAGE_ATTESTATION,
  knownMileageTripFields, mileageAddressKey, mileageLogDates, mileageTripDate, newTrip, wholeMiles,
} from "../../lib/mileage.mjs";

export async function readAdminMileageView(participantId, { view, workerId, page, signal }) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error("Sign in again to open this view.");
  const params = new URLSearchParams({ participantId, view });
  if (workerId) params.set("workerId", workerId);
  if (page !== undefined) params.set("page", String(page));
  const response = await fetch("/api/admin/mileage-view?" + params, { cache: "no-store", signal,
    headers: { Authorization: `Bearer ${session.access_token}` } });
  const result = await response.json();
  if (response.status === 404 && result.error === "Mileage is not available.") return { ready: false };
  if (!response.ok) throw new Error(result.error || "The mileage view could not be opened.");
  return result;
}
import { easternShiftDefaults } from "../../lib/shift-dates.mjs";

export async function mileageRequest(role, participantId, { body, query, signal, pdf } = {}) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error("Sign in again to use mileage.");
  const params = new URLSearchParams({ role, participantId, ...query });
  const response = await fetch(`/api/mileage?${params}`, {
    method: body ? "POST" : "GET", cache: "no-store", signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
    ...(body ? { body: JSON.stringify({ ...body, participantId }) } : {}),
  });
  if (response.ok && pdf) return response;
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || "Mileage is unavailable."), {
    status: response.status, manualForm: result.manualForm === true,
  });
  return result;
}

export function mileageSignatureImage(pad) {
  if (!pad || pad.isEmpty()) return "";
  const source = pad.getCanvas();
  if (!source.width || !source.height) return "";
  // The paper-colored background is CSS only; crop to the actual pen marks.
  // Avoid the signature package's optional CJS trim helper in browser builds.
  const { data } = source.getContext("2d").getImageData(0, 0, source.width, source.height);
  let left = source.width, right = -1, top = source.height, bottom = -1;
  for (let y = 0; y < source.height; y++) {
    for (let x = 0; x < source.width; x++) {
      if (!data[(y * source.width + x) * 4 + 3]) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < 0) return "";
  const width = right - left + 1, height = bottom - top + 1;
  const scale = Math.min(1, 764 / width, 276 / height);
  const inkWidth = Math.max(1, Math.round(width * scale)), inkHeight = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = inkWidth + 4;
  canvas.height = inkHeight + 4;
  canvas.getContext("2d").drawImage(source, left, top, width, height, 2, 2, inkWidth, inkHeight);
  return canvas.toDataURL();
}

const box = { marginTop: 16, padding: 14, border: "1px solid var(--dn-border)", borderRadius: 8 };
const fieldStyle = { display: "block", width: "100%", boxSizing: "border-box", margin: "4px 0 10px", font: "inherit", padding: 8 };
const actions = { display: "flex", gap: 8, flexWrap: "wrap", margin: "8px 0 12px" };
const total = (trips) => trips.reduce((sum, trip) => sum + (trip.miles ?? wholeMiles(trip.distance) ?? 0), 0);
const showDate = (value) => value.split("-").slice(1).concat(value.slice(0, 4)).join("/");
const blankPplForm = "/api/mileage/blank-form";

async function savePdfDownload(response, fallback) {
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1] || fallback;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return {};
}

async function downloadMileageLog(participantId, id, source) {
  const response = await mileageRequest("cle", participantId, { query: { pdf: id, source }, pdf: true });
  return savePdfDownload(response, "Mileage-Log.pdf");
}

function GoogleDestinationLookup({ participantId, role, onClose, addressLabel = "destination" }) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [result, setResult] = useState(null);
  const [detail, setDetail] = useState(null);
  const detailRequest = useRef(null);
  const term = query.trim();
  const current = result?.term === term ? result : null;
  useEffect(() => {
    if (term.length < 3) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const data = await mileageRequest(role, participantId, {
          body: { action: "google-search", text: term }, signal: controller.signal,
        });
        if (!controller.signal.aborted) setResult({ term, suggestions: data.suggestions || [] });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ term, error: error.message });
      }
    }, 450);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [participantId, role, term]);
  useEffect(() => () => detailRequest.current?.abort(), []);

  async function viewAddress(suggestion) {
    detailRequest.current?.abort();
    const controller = new AbortController();
    detailRequest.current = controller;
    setDetail({ label: suggestion.title, loading: true });
    try {
      const result = await mileageRequest(role, participantId, {
        body: { action: "google-address", token: suggestion.token }, signal: controller.signal,
      });
      if (!controller.signal.aborted) setDetail({ label: suggestion.title, address: result.address });
    } catch (error) {
      if (!controller.signal.aborted) setDetail({ label: suggestion.title, error: error.message });
    }
  }

  return <section style={{ ...box, marginTop: 0, marginBottom: 12 }} aria-label={`Google ${addressLabel} lookup`}>
    <label htmlFor={id}>Search for a public {addressLabel} address</label>
    <small id={id + "-help"}>Search text goes to Google. Enter private addresses directly in the mileage form.</small>
    <input autoFocus id={id} type="search" autoComplete="off" maxLength={100} aria-describedby={id + "-help"}
      placeholder="Business name or part of an address" value={query} style={fieldStyle}
      onChange={event => { detailRequest.current?.abort(); setDetail(null); setQuery(event.target.value); }}
      onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); onClose(); }
        if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
      }} />
    <p role="status" style={{ margin: "4px 0 8px" }}>
      {term.length < 3 ? "Try a business name and town." : !current ? "Looking for matches…" : current.error
        || (!current.suggestions.length ? "No matches. Try adding the town or ZIP." : "")}
    </p>
    {current?.suggestions?.length > 0 && <ul aria-label="Google suggestions" style={{ listStyle: "none", padding: 0, margin: "8px 0" }}>
      {current.suggestions.map(choice => <li key={choice.token} style={{ marginBottom: 6 }}>
        <button type="button" onClick={() => viewAddress(choice)} style={{ width: "100%", textAlign: "left", overflowWrap: "anywhere" }}>
          <strong>{choice.title}</strong>{choice.subtitle && <><br />{choice.subtitle}</>}
        </button>
      </li>)}
    </ul>}
    {detail && <p role="status"><strong>{detail.label}</strong><br />{detail.loading ? "Looking up the street address…"
      : detail.error || detail.address || "Google didn’t return a complete street address for this place."}</p>}
    {(current?.suggestions?.length > 0 || detail) && <small translate="no" style={{ whiteSpace: "nowrap" }}>Google Maps</small>}
    <p style={{ margin: "8px 0" }}><small>Enter the verified street address in the {addressLabel} field. Search results aren’t saved.</small></p>
    <button type="button" onClick={onClose}>Close lookup</button>
  </section>;
}

export function MileageLookupPractice({ participantId }) {
  const [open, setOpen] = useState(false);
  return <section style={box} aria-label="Mileage lookup practice">
    <h3 style={{ marginTop: 0 }}>Mileage lookup practice</h3>
    <p>Try a public destination, such as Wawa. This lookup doesn’t create or submit a mileage log.</p>
    {open ? <GoogleDestinationLookup participantId={participantId} role="worker" onClose={() => setOpen(false)} />
      : <button type="button" onClick={() => setOpen(true)}>Look up with Google</button>}
  </section>;
}

function KnownMileageRoutes({ id, participantId, role, onUse, onClose, previewRoutes }) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (previewRoutes) return;
    const controller = new AbortController();
    mileageRequest(role, participantId, { query: { knownRoutes: "1" }, signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setResult({ routes: data.routes }); })
      .catch(error => { if (!controller.signal.aborted) setResult({ error: error.message }); });
    return () => controller.abort();
  }, [participantId, role, previewRoutes]);
  const shown = previewRoutes ? { routes: previewRoutes } : result;

  return <section id={id} style={{ ...box, marginTop: 0, marginBottom: 12 }} aria-label="Known routes">
    {!shown ? <p role="status">Loading known routes…</p> : shown.error ? <p role="status">{shown.error}</p>
      : !shown.routes.length ? <p>No known routes saved yet.</p>
        : <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
          {shown.routes.map(route => {
            const description = id + "-" + route.id;
            return <li key={route.id} style={{ marginBottom: 12, overflowWrap: "anywhere" }}>
              <div id={description}>
                {route.label && <strong>{route.label}</strong>}
                {route.personal ? <small style={{ display: "block" }}>My saved route</small>
                  : route.shared && <small style={{ display: "block" }}>Shared with team</small>}
                <div>From: {route.origin}</div>
                <div>To: {route.destination}</div>
                <small>Saved distance: {route.distance} mi</small>
              </div>
              {onUse && <div style={actions}>
                <button type="button" aria-describedby={description} onClick={() => onUse(route, false, shown.routes)}>Use this route</button>
                <button type="button" aria-describedby={description} onClick={() => onUse(route, true, shown.routes)}>Use reverse trip</button>
              </div>}
            </li>;
          })}
        </ul>}
    <button type="button" onClick={onClose}>Close known routes</button>
  </section>;
}

function MileageTrip({ participantId, trip, index, goals, home, earlierTrips, onEdit: change, onRemove, cleOnly, googleLookup, previewRoutes, tripDates }) {
  const [suggestions, setSuggestions] = useState(null);
  const [lookupField, setLookupField] = useState(null);
  const [routesOpen, setRoutesOpen] = useState(false);
  const routesId = useId();
  const routesButton = useRef(null);
  const pickup = useRef(null);
  const destination = useRef(null);
  const miles = useRef(null);
  const originKey = mileageAddressKey(trip.origin), destinationKey = mileageAddressKey(trip.destination);
  const originSuggestions = previewRoutes ? {
    destinationKey,
    saved: previewRoutes.filter(route => mileageAddressKey(route.origin) === originKey)
      .map(route => ({ address: route.destination, distance: route.distance, label: route.label, source: "admin" })),
    returnDistance: previewRoutes.find(route => mileageAddressKey(route.origin) === destinationKey
      && mileageAddressKey(route.destination) === originKey)?.distance,
  } : suggestions?.originKey === originKey ? suggestions : null;
  const saved = originSuggestions?.saved ?? [];
  const recent = (originSuggestions?.recent ?? []).filter(route =>
    !saved.some(item => mileageAddressKey(item.address) === mileageAddressKey(route.address)));
  const choices = [...saved, ...recent];
  const selected = choices.find(route => mileageAddressKey(route.address) === destinationKey);
  const resolved = originSuggestions?.destinationKey === destinationKey ? originSuggestions : null;
  const directMatch = resolved?.match ?? (selected?.distance ? selected : null);
  const reverse = resolved && !directMatch ? reverseTripDistance(trip, earlierTrips) ?? resolved.returnDistance : null;
  const match = directMatch ?? (reverse ? { distance: reverse, source: "return" } : null);
  const lastRecorded = match?.distance;
  useEffect(() => {
    if (!originKey || previewRoutes) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      mileageRequest(cleOnly ? "cle" : "worker", participantId, {
        body: { action: cleOnly ? "cle-suggestions" : "suggestions", origin: originKey, destination: destinationKey },
        signal: controller.signal,
      }).then(data => {
        if (!controller.signal.aborted) setSuggestions({ ...data, originKey, destinationKey });
      }).catch(() => { /* Manual entry remains available. */ });
    }, 350);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [participantId, originKey, destinationKey, cleOnly, previewRoutes]);
  useEffect(() => {
    if (lastRecorded && !trip.distance && !trip.distanceEdited) {
      change({ distance: lastRecorded }, { originKey, destinationKey });
    }
  }, [lastRecorded, trip.distance, trip.distanceEdited, originKey, destinationKey, change]);

  function changeAddress(key, address, recentDistance) {
    // Case and whitespace changes still refer to the same route. Keep edits.
    if (mileageAddressKey(trip[key]) === mileageAddressKey(address)) return change({ [key]: address });
    change({ [key]: address, distance: recentDistance || "", distanceEdited: false });
  }
  function lookup(field, label, fieldRef) {
    if (!googleLookup) return null;
    const close = () => { setLookupField(null); fieldRef.current?.focus(); };
    if (lookupField === field) return previewRoutes
      ? <p role="status">This account has Google address lookup. The read-only view does not send searches to Google. <button type="button" onClick={close}>Close lookup</button></p>
      : <GoogleDestinationLookup key={field} participantId={participantId} role={cleOnly ? "cle" : "worker"}
        addressLabel={label} onClose={close} />;
    return <button type="button" style={{ marginBottom: 10 }} onClick={() => { setLookupField(field); setRoutesOpen(false); }}>
      Find {label} address with Google
    </button>;
  }
  return <fieldset style={box}>
    <legend>Trip {index + 1}</legend>
    {(tripDates?.length > 1 || (tripDates?.length === 1 && trip.serviceDate && !tripDates.includes(trip.serviceDate))) && <>
      <label>Trip date<select style={fieldStyle} value={tripDates.includes(trip.serviceDate) ? trip.serviceDate : ""}
        onChange={event => change({ serviceDate: event.target.value })}>
        <option value="">Choose the date you drove</option>
        {tripDates.map(date => <option key={date} value={date}>{showDate(date)}</option>)}
      </select></label>
      {tripDates.includes(trip.serviceDate) && <MileageAgeWarning date={trip.serviceDate} />}
    </>}
    <label>Pickup address<input ref={pickup} style={fieldStyle} maxLength={180} value={trip.origin}
      autoComplete="off" onChange={e => changeAddress("origin", e.target.value)} /></label>
    {lookup("origin", "pickup", pickup)}
    {choices.length > 0 && <label>Saved or recent destinations<select style={fieldStyle}
      value={selected?.address || ""}
      onChange={e => {
        const route = choices.find(item => item.address === e.target.value);
        if (route) changeAddress("destination", route.address, route.distance);
      }}>
      <option value="" disabled>Choose a destination from this pickup</option>
      {saved.length > 0 && <optgroup label="Common routes">{saved.map(route =>
        <option key={route.address} value={route.address}>{route.label ? `${route.label} — ` : ""}{route.address}</option>)}</optgroup>}
      {recent.length > 0 && <optgroup label="Recent trips">{recent.map(route =>
        <option key={route.address} value={route.address}>{route.address}</option>)}</optgroup>}
    </select></label>}
    <label>Destination address<input ref={destination} style={fieldStyle} maxLength={180} value={trip.destination}
      autoComplete="off" onChange={e => changeAddress("destination", e.target.value)} /></label>
    {lookup("destination", "destination", destination)}
    <div style={actions}>
      <button ref={routesButton} type="button" aria-expanded={routesOpen} aria-controls={routesOpen ? routesId : undefined}
        onClick={() => { setRoutesOpen(value => !value); setLookupField(null); }}>Known routes</button>
      {home && <button type="button" onClick={() => changeAddress("destination", home)}>Use home as destination</button>}
    </div>
    {routesOpen && <KnownMileageRoutes id={routesId} participantId={participantId} role={cleOnly ? "cle" : "worker"} previewRoutes={previewRoutes}
      onClose={() => { setRoutesOpen(false); routesButton.current?.focus(); }}
      onUse={(route, reverse, knownRoutes) => {
        const values = knownMileageTripFields(trip, route, reverse, knownRoutes);
        if (!values) return;
        change(values);
        setRoutesOpen(false);
        miles.current?.focus();
      }} />}
    <label>Purpose of trip<select style={fieldStyle} value={trip.goalId} onChange={e => change({ goalId: e.target.value })}>
      <option value="">{goals.length ? "Choose a goal" : cleOnly ? "No active goals" : "Check a goal above first"}</option>
      {goals.map(goal => <option key={goal.id} value={goal.id}>{goal.goal_label}</option>)}
    </select></label>
    <label>Miles driven<input ref={miles} inputMode="decimal" style={fieldStyle} maxLength={14} value={trip.distance}
      onChange={e => change({ distance: e.target.value, distanceEdited: true })} /></label>
    {lastRecorded && <div role="status">{match.source === "return" ? "Suggested from the reverse route"
      : match.source === "admin" ? "Admin default" : "Last recorded"}: {lastRecorded} mi. Confirm or change the miles for this trip.</div>}
    {wholeMiles(trip.distance) !== null && <div>Whole miles on log: {wholeMiles(trip.distance)}</div>}
    <div style={actions}>
      <button type="button" onClick={onRemove}>Remove trip {index + 1}</button>
    </div>
  </fieldset>;
}

function MileageAgeWarning({ date }) {
  return isPastMileageWindow(date) ? <p role="status" style={{ color: "var(--dn-text)", borderInlineStart: "3px solid var(--dn-yellow)", paddingInlineStart: 10 }}>
    {MILEAGE_AGE_WARNING}
  </p> : null;
}

export function MileageTrips({ participantId, shiftDate, settings, eligible, trips, goals, onChange, cleOnly = false, tripDates, unavailableReason }) {
  if (!eligible && !trips.length && !unavailableReason) return null;
  const ids = trips.map((trip, index) => trip.key || index);
  const displayDate = tripDates ? (tripDates.length === 1 ? tripDates[0] : "") : shiftDate;
  return <section style={box} aria-label="Transportation mileage">
    {!cleOnly && <h3 style={{ marginTop: 0 }}>Transportation mileage</h3>}
    {!eligible ? <><p role="status">{unavailableReason || "Mileage cannot be included for this shift."}</p>
      {trips.length > 0 && <button type="button" onClick={() => onChange([])}>Remove mileage from this note</button>}</> : !trips.length ? (
      <button type="button" onClick={() => onChange([{ ...newTrip(settings.home), key: crypto.randomUUID() }])}>Add mileage</button>
    ) : <>
      <p>{displayDate && !cleOnly ? `${showDate(displayDate)} · ` : ""}Add one line per one-way trip with the participant in the vehicle.</p>
      <MileageAgeWarning date={displayDate} />
      {trips.map((trip, index) => <MileageTrip key={ids[index]} {...{ participantId, trip, index, goals, cleOnly, tripDates }}
        home={settings.home} googleLookup={settings.googleLookup} previewRoutes={settings.previewRoutes} earlierTrips={trips.slice(0, index)}
        onEdit={(values, matched) => onChange(current => current.map((t, i) => {
          if ((t.key || i) !== ids[index]) return t;
          return matched ? applyRememberedDistance(t, { ...matched, ...values }) : { ...t, ...values };
        }))}
        onRemove={() => onChange(trips.filter((_, i) => i !== index))} />)}
      {trips.length < MAX_MILEAGE_TRIPS ? <button type="button" style={{ marginTop: 10 }}
        onClick={() => onChange([...trips, { ...newTrip(trips.at(-1)?.destination), key: crypto.randomUUID() }])}>Add another trip</button>
        : <p>This log holds eight trips. Use a separate paper log for any additional trips.</p>}
      <p><strong>Total: {total(trips)} whole miles</strong></p>
    </>}
  </section>;
}

const blank = { first_name: "", last_name: "", ppl_id: "", home_address: "" };
const blankRoute = { id: "", label: "", origin: "", destination: "", distance: "" };
function seedName(name) {
  const [first_name = "", ...last] = String(name || "").trim().split(/\s+/);
  return { ...blank, first_name, last_name: last.join(" ") };
}
function SetupFields({ value, onChange, home }) {
  const fields = [["first_name", "First name", 65], ["last_name", "Last name", 65], ["ppl_id", "PPL ID", 30]];
  if (home) fields.push(["home_address", "Home street address, city, state and ZIP", 180]);
  return fields.map(([key, label, maxLength]) => <label key={key}>{label}<input required style={fieldStyle} {...{maxLength}}
    value={value[key]} onChange={e => onChange({ ...value, [key]: e.target.value })} /></label>);
}
export function MileageAdmin({ participantId, participantName, workers }) {
  const [setup, setSetup] = useState(blank), [status, setStatus] = useState("");
  const [workerId, setWorkerId] = useState(""), [workerSetup, setWorkerSetup] = useState(blank);
  const [ready, setReady] = useState(false), [workerReady, setWorkerReady] = useState(false);
  const [active, setActive] = useState(false), [busy, setBusy] = useState(false);
  const [routeDraft, setRouteDraft] = useState(blankRoute), [savedRoutes, setSavedRoutes] = useState([]);
  const [participantSaved, setParticipantSaved] = useState(false), [workerMileageOn, setWorkerMileageOn] = useState(false);
  const [enrolled, setEnrolled] = useState(false);
  const [autoDelivery, setAutoDelivery] = useState(false), [emailSystemEnabled, setEmailSystemEnabled] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    mileageRequest("admin", participantId, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) {
        setSetup(result.setup || seedName(participantName)); setSavedRoutes(result.savedRoutes || []); setReady(true); setActive(true);
        setParticipantSaved(Boolean(result.setup)); setWorkerMileageOn(result.setup?.enabled === true);
        setEnrolled(result.enrolled === true);
        setAutoDelivery(result.setup?.ppl_auto_send === true);
        setEmailSystemEnabled(result.emailSystemEnabled === true);
      }
    }).catch(error => {
      if (error.status !== 404 && !controller.signal.aborted) { setActive(true); setStatus(error.message); }
    });
    return () => controller.abort();
  }, [participantId, participantName]);
  useEffect(() => {
    if (!workerId) return;
    const controller = new AbortController();
    setWorkerReady(false);
    mileageRequest("admin", participantId, { query: { workerId }, signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) {
        setWorkerSetup(result.worker || seedName(workers.find(w => w.id === workerId)?.name)); setWorkerReady(true);
      }
    }).catch(error => { if (!controller.signal.aborted) setStatus(error.message); });
    return () => controller.abort();
  }, [participantId, workerId, workers]);
  async function save(event, isWorker) {
    event.preventDefault();
    setBusy(true); setStatus("");
    const value = isWorker ? workerSetup : setup;
    try {
      const result = await mileageRequest("admin", participantId, { body: {
        action: isWorker ? "worker-setup" : "participant-setup", workerId,
        firstName: value.first_name, lastName: value.last_name, pplId: value.ppl_id, homeAddress: value.home_address,
      } });
      if (!isWorker) setParticipantSaved(true);
      setStatus(result.message);
    } catch (error) { setStatus(error.message); } finally { setBusy(false); }
  }
  async function toggleWorkerMileage(enrollOnly = false) {
    const enabled = !workerMileageOn;
    if ((enrollOnly || enabled) && !window.confirm(enrollOnly
      ? `Add ${participantName} to the mileage pilot without turning on worker mileage?`
      : `Turn on worker mileage for ${participantName}? Please confirm with their CLE before enabling it.`)) return;
    setBusy(true); setStatus("");
    try {
      const result = await mileageRequest("admin", participantId, { body: { action: enrollOnly ? "admin-enroll" : "admin-toggle", enabled } });
      if (!enrollOnly) setWorkerMileageOn(result.enabled);
      if (enrollOnly || result.enabled) setEnrolled(true);
      setStatus(result.message);
    } catch (error) { setStatus(error.message); } finally { setBusy(false); }
  }
  async function saveCommonRoute(action, route) {
    setBusy(true); setStatus("");
    try {
      const result = await mileageRequest("admin", participantId, { body: { ...route, routeId: route.id, action } });
      setStatus(result.message);
      setRouteDraft(blankRoute);
      const refreshed = await mileageRequest("admin", participantId);
      setSavedRoutes(refreshed.savedRoutes);
    } catch (error) { setStatus(error.message); } finally { setBusy(false); }
  }
  async function toggleAutoDelivery() {
    const enabled = !autoDelivery;
    if (enabled && !window.confirm(`Enable automatic PPL email for ${participantName}? After final signature, new mileage PDFs will go to PPL with the CLE copied. Use only for real claims, not test participants.`)) return;
    setBusy(true); setStatus("");
    try {
      const result = await mileageRequest("admin", participantId, { body: { action: "admin-auto-delivery", enabled } });
      setAutoDelivery(result.enabled); setStatus(result.message);
    } catch (error) { setStatus(error.message); } finally { setBusy(false); }
  }
  if (!active) return null;
  return <details style={box}>
    <summary><strong>Transportation mileage setup</strong></summary>
    <p>Enter the information as it appears in PPL. Check with the CLE before turning on worker mileage.</p>
    <div style={{ ...actions, alignItems: "center" }}>
      <strong>Worker mileage: {workerMileageOn ? "On" : "Off"}</strong>
      <button type="button" disabled={!participantSaved || busy} onClick={() => toggleWorkerMileage()}>
        {workerMileageOn ? "Turn off worker mileage" : "Turn on worker mileage"}
      </button>
      {!enrolled && <button type="button" disabled={!participantSaved || busy} onClick={() => toggleWorkerMileage(true)}>
        Enroll for CLE mileage only
      </button>}
    </div>
    {enrolled && participantSaved && <div style={box}>
      <label><input type="checkbox" checked={autoDelivery} disabled={busy} onChange={toggleAutoDelivery} /> Automatically email newly signed logs to PPL</label>
      <p>Applies only to this participant. Existing signed logs won’t be emailed. Leave off for test participants.</p>
      {!emailSystemEnabled && <p>Automatic email is currently off for the whole app.</p>}
    </div>}
    {!participantSaved && <p>Save the participant’s mileage details first.</p>}
    <form onSubmit={e => save(e, false)}>
      <fieldset disabled={busy || !ready} style={box}><legend>Participant</legend>
        <SetupFields value={setup} onChange={setSetup} home /><button type="submit">Save participant setup</button>
      </fieldset>
    </form>
    <form onSubmit={e => save(e, true)}>
      <fieldset disabled={busy} style={box}><legend>Worker</legend>
        <label>Assigned worker<select style={fieldStyle} value={workerId} onChange={e => { setWorkerReady(false); setWorkerId(e.target.value); }}>
          <option value="">Choose an assigned worker</option>
          {workers.map(worker => <option key={worker.id} value={worker.id}>{worker.name}</option>)}
        </select></label>
        {workerId && workerReady && <><SetupFields value={workerSetup} onChange={setWorkerSetup} /><button type="submit">Save worker setup</button></>}
      </fieldset>
    </form>
    <form onSubmit={e => { e.preventDefault(); saveCommonRoute("save-route", routeDraft); }}>
      <fieldset disabled={busy || !ready} style={box}>
        <legend>Common routes</legend>
        <p>Save a route once. If there are no miles recorded in the return direction, DreamNote suggests the reverse route’s miles.</p>
        {savedRoutes.map(route => <div key={route.id} style={box}>
          <strong>{route.label || route.destination}</strong>
          <p style={{ overflowWrap: "anywhere" }}>{route.origin} → {route.destination} · {route.distance} mi</p>
          <div style={actions}>
            <button type="button" onClick={() => setRouteDraft(route)}>Edit common route</button>
            <button type="button" onClick={() => {
              if (window.confirm("Remove this common route? Approved logs will not change.")) saveCommonRoute("remove-route", route);
            }}>Remove common route</button>
          </div>
        </div>)}
        {[
          ["label", "Place name (optional)", 80], ["origin", "Common route pickup address", 180],
          ["destination", "Common route destination address", 180], ["distance", "Default miles", 14],
        ].map(([key, label, maxLength]) => <label key={key}>{label}
          <input style={fieldStyle} required={key !== "label"} maxLength={maxLength}
            inputMode={key === "distance" ? "decimal" : undefined} value={routeDraft[key]}
            onChange={e => setRouteDraft({ ...routeDraft, [key]: e.target.value })} />
        </label>)}
        <div style={actions}>
          {setup.home_address && <button type="button" onClick={() => setRouteDraft({ ...routeDraft, origin: setup.home_address })}>Use home as pickup</button>}
          <button type="submit">Save common route</button>
          {routeDraft.id && <button type="button" onClick={() => setRouteDraft(blankRoute)}>Cancel edit</button>}
        </div>
      </fieldset>
    </form>
    <p role="status">{status}</p>
  </details>;
}

function MileageApproval({ participantId, log, emailEnabled, cleSigningName, busy, run, readOnly, linkedReview }) {
  const pad = useRef(null);
  const [open, setOpen] = useState(Boolean(linkedReview));
  const [nameOverride, setNameOverride] = useState(null);
  const [attested, setAttested] = useState(false), [signed, setSigned] = useState(false);
  const name = nameOverride ?? cleSigningName ?? "";
  const standalone = log.source === "worker-standalone";
  const canEmail = emailEnabled === true;
  async function download(mileage) {
    await run(async () => {
      if (mileage) return downloadMileageLog(participantId, log.note_id, log.source);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error("Sign in again to view the note.");
      const response = await fetch(`/api/cle/note-pdf/${log.note_id}`, { cache: "no-store", headers: { Authorization: `Bearer ${session.access_token}` } });
      if (!response.ok) throw new Error("The service-note PDF could not be opened.");
      return savePdfDownload(response, "Service-Note.pdf");
    }, false);
  }
  return <details id={linkedReview ? "mileage-review-log" : undefined} open={linkedReview || undefined} style={box} onToggle={e => {
    setOpen(e.currentTarget.open);
    if (!e.currentTarget.open) setSigned(false);
  }}>
    <summary>{mileageLogDates(log).map(showDate).join(" & ")} · {log.workerName}{log.source === "cle" ? " (CLE)" : standalone ? " (mileage only)" : ""} · {total(log.trips)} mi · {
      log.delivery_status === "sent" ? "Email accepted for delivery" : log.delivery_status === "sending" ? "Email not confirmed" : log.cle_signed_at ? "Signed" : "Awaiting signature"
    }</summary>
    {log.delivery_status !== "sent" && <MileageAgeWarning date={log.service_date} />}
    <ol style={{ overflowWrap: "anywhere" }}>{log.trips.map((trip, i) =>
      <li key={i} style={{ marginBottom: 10 }}>{trip.origin} → {trip.destination}<br />
        {trip.serviceDate && `${showDate(mileageTripDate(log, trip))} · `}{trip.purpose} · {trip.miles} mi</li>)}</ol>
    {log.source === "worker" && <button type="button" disabled={busy || readOnly} onClick={() => download(false)}>Download service note</button>}
    {log.cle_signed_at ? <div style={actions}>
      <button type="button" disabled={busy || readOnly} onClick={() => download(true)}>Download signed mileage log</button>
      {canEmail && log.delivery_status === "sending" && <button type="button" disabled={busy || readOnly}
        onClick={() => run(() => mileageRequest("cle", participantId, { body: { action: "retry", noteId: log.note_id, source: log.source } }))}>Retry PPL email</button>}
      {log.delivery_status === "sending" && <span>Check delivery before sending this log yourself.</span>}
    </div> : open && <form onSubmit={event => {
      event.preventDefault();
      if (readOnly) return;
      const signature = mileageSignatureImage(pad.current);
      if (!signature) return;
      run(() => mileageRequest("cle", participantId, { body: { action: standalone ? "approve-standalone" : "approve",
        noteId: log.note_id, name, attested, signature, sendToPpl: canEmail && event.nativeEvent.submitter?.value === "send" } }));
    }}>
      <fieldset disabled={busy || readOnly} style={box}>
        <legend>CLE signature</legend>
        {!cleSigningName || nameOverride !== null
          ? <label>Printed name<input required value={name} maxLength={130} style={fieldStyle} onChange={e => setNameOverride(e.target.value)} /></label>
          : <p>Signing as: <strong>{name}</strong>{" "}
            <button type="button" onClick={() => { setNameOverride(name); setAttested(false); }}>Edit printed name</button>
          </p>}
        <label><input type="checkbox" checked={attested} onChange={e => setAttested(e.target.checked)} /> {MILEAGE_ATTESTATION}</label>
        <p>Draw your signature below.</p>
        <MileageCleSignature pad={pad} onEnd={() => setSigned(!pad.current.isEmpty())} readOnly={readOnly} />
        <div style={actions}><button type="button" onClick={() => { pad.current.clear(); setSigned(false); }}>Clear signature</button>
          <button type="submit" name="mileageDelivery" value={canEmail ? "send" : "sign"}
            disabled={!attested || !signed || !name.trim()}>{canEmail ? "Sign & email to PPL" : "Approve and sign"}</button></div>
        <p>{canEmail ? "DreamNote will email the signed PDF to PPL and copy you. Don’t also submit it in MyAccount."
          : "After signing, download the PDF from Saved mileage logs and submit it to PPL yourself."}</p>
      </fieldset>
    </form>}
  </details>;
}

function MileageCleSignature({ pad, onEnd, readOnly }) {
  const style = { display: "block", width: "100%", maxWidth: 500, height: 125, background: "white", touchAction: "none", border: "1px solid #888" };
  return readOnly ? <div style={style} aria-label="CLE signature area, disabled in this view" />
    : <SignatureCanvas ref={pad} penColor="black" clearOnResize={false} onEnd={onEnd} canvasProps={{ "aria-label": "Draw CLE signature", style }} />;
}

function CleOwnMileage({ participantId, settings, name, busy, emailEnabled, onSubmit, onCancel, readOnly }) {
  const pad = useRef(null);
  const claimId = useRef(null);
  const [date, setDate] = useState(() => easternShiftDefaults().date);
  const [trips, setTrips] = useState(() => [{ ...newTrip(settings.home), key: "first-trip" }]);
  const [attested, setAttested] = useState(false), [signed, setSigned] = useState(false);
  return <form onSubmit={async event => {
    event.preventDefault();
    if (readOnly) return;
    const signature = mileageSignatureImage(pad.current);
    if (!signature) return;
    claimId.current ??= crypto.randomUUID();
    await onSubmit({ action: "cle-submit", claimId: claimId.current, serviceDate: date, trips, attested, signature,
      sendToPpl: emailEnabled === true && event.nativeEvent.submitter?.value === "send" });
  }}>
    <fieldset disabled={busy} style={box}>
      <legend>Log my own mileage</legend>
      <label>Trip date<input type="date" required style={fieldStyle} value={date} max={easternShiftDefaults().date}
        onChange={event => { setDate(event.target.value); setAttested(false); }} /></label>
      <MileageTrips {...{ participantId, settings, trips }} shiftDate={date} eligible goals={settings.goals}
        onChange={next => { setTrips(next); setAttested(false); }} cleOnly />
      {trips.length > 0 && <>
        <p>Signing as: <strong>{name}</strong></p>
        <label><input type="checkbox" checked={attested} onChange={event => setAttested(event.target.checked)} /> {MILEAGE_ATTESTATION}</label>
        <p>Draw your signature below.</p>
        <MileageCleSignature pad={pad} onEnd={() => setSigned(!pad.current.isEmpty())} readOnly={readOnly} />
        <button type="button" disabled={readOnly} onClick={() => { pad.current.clear(); setSigned(false); }}>Clear signature</button>
      </>}
      <div style={actions}>
        <button type="submit" name="mileageDelivery" value={emailEnabled ? "send" : "sign"}
          disabled={readOnly || !date || !attested || !signed || !trips.length}>{emailEnabled ? "Sign & email to PPL" : "Sign and save mileage log"}</button>
        <button type="button" onClick={onCancel}>Cancel</button>
      </div>
      <p>{emailEnabled ? "DreamNote will email the signed PDF to PPL and copy you. Don’t also submit it in MyAccount."
        : "Nothing is sent to PPL when you save. Download the signed PDF from Saved mileage logs."}</p>
    </fieldset>
  </form>;
}

export function MileageCle({ participantId, style, readOnly = false, review }) {
  const [data, setData] = useState(null), [busy, setBusy] = useState(false), [status, setStatus] = useState("");
  const [ownOpen, setOwnOpen] = useState(false), [page, setPage] = useState(0);
  const [teamRoutesOpen, setTeamRoutesOpen] = useState(false);
  const teamRoutesId = useId();
  const teamRoutesButton = useRef(null);
  const [downloadReady, setDownloadReady] = useState(null), [manualForm, setManualForm] = useState(false);
  const archive = useRef(null);
  const panel = useRef(null);
  const issue = useRef(null);
  useEffect(() => { if (manualForm) issue.current?.focus(); }, [manualForm]);
  const linked = log => log.note_id === review?.id && log.source === review?.source;
  const reviewIsSigned = Boolean(review && data?.history.some(linked));
  const reviewReady = Boolean(review && data);
  useEffect(() => {
    if (!reviewReady || !panel.current) return;
    panel.current.open = true;
    if (reviewIsSigned && archive.current) archive.current.open = true;
    const target = panel.current.querySelector("#mileage-review-log > summary");
    if (target) target.focus();
    else panel.current.scrollIntoView({ block: "start" });
  }, [review, reviewReady, reviewIsSigned]);
  useEffect(() => {
    const controller = new AbortController();
    const request = readOnly ? readAdminMileageView(participantId, { view: "cle", signal: controller.signal })
      : mileageRequest("cle", participantId, { signal: controller.signal });
    request.then(result => {
      if (!controller.signal.aborted) setData({ logs: [], history: [], ...result });
    }).catch(error => {
      if (error.status !== 404 && !controller.signal.aborted) { setData({ logs: [], history: [] }); setStatus(error.message); }
    });
    return () => controller.abort();
  }, [participantId, readOnly]);
  async function run(action, refresh = true) {
    if (busy || readOnly) return false;
    setStatus(""); setBusy(true); setManualForm(false);
    try {
      const result = await action();
      setStatus(result.message || "");
      if (refresh) setDownloadReady(result.download ?? null);
      setManualForm(result.manualForm === true);
      if (refresh) {
        try { setData(await mileageRequest("cle", participantId)); setPage(0); }
        catch { setStatus(`${result.message || "Change saved."} Refresh to see the latest logs.`); }
      }
      return true;
    } catch (error) {
      setStatus(error.message);
      setManualForm(error.manualForm === true);
      if (refresh) setDownloadReady(null);
      return false;
    } finally { setBusy(false); }
  }
  async function loadHistory() {
    if (busy) return;
    setBusy(true); setStatus("");
    try {
      const next = readOnly ? await readAdminMileageView(participantId, { view: "cle", page: page + 1 })
        : await mileageRequest("cle", participantId, { query: { historyPage: page + 1 } });
      setData(current => ({ ...current, more: next.more,
        history: [...new Map([...current.history, ...next.history].map(log => [`${log.source}:${log.note_id}`, log])).values()] }));
      setPage(page + 1);
    } catch (error) { setStatus(error.message); } finally { setBusy(false); }
  }
  if (!data) return null;
  const pending = data.logs.filter(log => !log.cle_signed_at).length;
  return <details ref={panel} style={{ ...box, ...style }}>
    <summary><strong>Transportation mileage{pending ? ` · ${pending} to review` : ""}</strong></summary>
    {readOnly && <p>Read-only CLE view. Try the mileage form and known routes. Signing, sending, downloads, and settings changes are disabled here.</p>}
    {data.ready ? <label><input type="checkbox" checked={data.enabled} disabled={busy || readOnly}
      onChange={e => {
        const enabled = e.target.checked;
        run(() => mileageRequest("cle", participantId, { body: { action: "toggle", enabled } }));
      }} /> Allow workers to add mileage to eligible notes</label> : <p>Ask your administrator to finish mileage setup.</p>}
    {data.ready && <div style={actions}>
      <button type="button" ref={teamRoutesButton} aria-expanded={teamRoutesOpen} aria-controls={teamRoutesOpen ? teamRoutesId : undefined}
        onClick={() => setTeamRoutesOpen(value => !value)}>Known routes for this participant</button>
    </div>}
    {data.ready && teamRoutesOpen && <KnownMileageRoutes id={teamRoutesId} participantId={participantId} role="cle"
      previewRoutes={readOnly ? data.previewRoutes || [] : undefined}
      onClose={() => { setTeamRoutesOpen(false); teamRoutesButton.current?.focus(); }} />}
    <p ref={issue} tabIndex={-1} role={manualForm ? "alert" : "status"}>{status}</p>
    {manualForm && <p><a href={blankPplForm} target="_blank" rel="noopener noreferrer">Download the official blank PPL mileage form</a></p>}
    {downloadReady && <button type="button" disabled={busy}
      onClick={() => run(() => downloadMileageLog(participantId, downloadReady.id, downloadReady.source), false)}>Download PDF</button>}
    {data.standalone ? data.standalone.goals.length ? ownOpen
      ? <CleOwnMileage participantId={participantId} settings={data.standalone} name={data.cleSigningName} busy={busy} emailEnabled={data.emailEnabled} readOnly={readOnly}
        onCancel={() => setOwnOpen(false)} onSubmit={async body => {
          if (await run(() => mileageRequest("cle", participantId, { body }))) {
            setOwnOpen(false); if (archive.current) archive.current.open = true;
          }
        }} />
      : <button type="button" disabled={busy} onClick={() => setOwnOpen(true)}>Log my own mileage</button>
      : <p>No goals are available for standalone mileage. Ask your DreamNote administrator to check the participant’s mileage goals.</p>
      : data.ready && <p>To log your own mileage, ask your administrator to save your CLE name and PPL ID.</p>}
    {pending > 0 && <h3>Worker mileage to review</h3>}
    {review && !data.logs.some(linked) && !data.history.some(linked) &&
      <p role="status">This log isn’t in the review list. If it’s already signed, check Saved mileage logs.</p>}
    {data.logs.map(log => <MileageApproval key={`${log.source}:${log.note_id}`} {...{ participantId, log, busy, run, readOnly }}
      linkedReview={linked(log)} cleSigningName={data.cleSigningName} emailEnabled={data.emailEnabled} />)}
    <details ref={archive} style={box}>
      <summary><strong>Saved mileage logs</strong></summary>
      {!data.history.length && <p>No signed mileage logs yet.</p>}
      {data.history.map(log => <MileageApproval key={`${log.source}:${log.note_id}`} {...{ participantId, log, busy, run, readOnly }}
        linkedReview={linked(log)} emailEnabled={data.emailEnabled} />)}
      {data.more && <button type="button" disabled={busy} onClick={loadHistory}>Load older logs</button>}
    </details>
  </details>;
}
