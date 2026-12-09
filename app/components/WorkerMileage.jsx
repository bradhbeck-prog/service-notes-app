"use client";

import { useEffect, useRef, useState } from "react";
import SignatureCanvas from "react-signature-canvas";
import { supabase } from "../../lib/supabase";
import { MILEAGE_ATTESTATION, newTrip } from "../../lib/mileage.mjs";
import { easternShiftDefaults } from "../../lib/shift-dates.mjs";
import { MileageTrips, mileageSignatureImage } from "./Mileage";
import { parsePersonalMileageRoute } from "../../lib/mileage-worker-tools.mjs";

export async function workerMileageRequest(participantId, { body, signal, statusOnly } = {}) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error("Sign in again to use mileage.");
  const params = new URLSearchParams({ participantId, ...(statusOnly ? { status: "1" } : {}) });
  const response = await fetch("/api/mileage/worker-tools?" + params, {
    method: body ? "POST" : "GET", cache: "no-store", signal,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + session.access_token },
    ...(body ? { body: JSON.stringify({ ...body, participantId }) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Mileage is unavailable.");
  return result;
}

const field = { display: "block", width: "100%", boxSizing: "border-box", margin: "5px 0 12px", padding: 8, font: "inherit" };
const row = { display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 12 };
const signatureStyle = { display: "block", width: "100%", maxWidth: 500, height: 125, background: "white", touchAction: "none", border: "1px solid #888" };
const blankRoute = { id: "", label: "", origin: "", destination: "", distance: "", scope: "shared" };

function StandaloneMileageForm({ participantId, settings, busy, run, onDirty, onSaved, readOnly }) {
  const pad = useRef(null);
  const claimId = useRef(null);
  const [date, setDate] = useState("");
  const [trips, setTrips] = useState(() => [{ ...newTrip(settings.home), key: "first-trip" }]);
  const [signed, setSigned] = useState(false), [attested, setAttested] = useState(false), [notLogged, setNotLogged] = useState(false);
  const clearSignature = () => { pad.current?.clear(); setSigned(false); setAttested(false); setNotLogged(false); };
  if (!settings.goals.length) return <p>No goals are available for standalone mileage. Ask your CLE to check with the DreamNote administrator before starting a log.</p>;
  return <form onSubmit={async event => {
    event.preventDefault();
    if (readOnly || busy || !signed || !attested || !notLogged) return;
    const signature = mileageSignatureImage(pad.current);
    if (!signature) return;
    claimId.current ??= crypto.randomUUID();
    if (await run({ action: "submit-log", claimId: claimId.current, serviceDate: date,
      trips, signature, attested, notAlreadyLogged: notLogged })) onSaved();
  }}>
    <fieldset disabled={busy}>
      <legend>New mileage log</legend>
      <p>Only log trips that haven’t already been recorded. This doesn’t create or replace a service note.</p>
      <label>Date of transportation<input type="date" required max={easternShiftDefaults().date} value={date} style={field}
        onChange={e => { setDate(e.target.value); onDirty(true); clearSignature(); }} /></label>
      <MileageTrips participantId={participantId} shiftDate={date} settings={settings} eligible trips={trips} goals={settings.goals}
        onChange={next => { setTrips(next); onDirty(true); clearSignature(); }} />
      <label style={{ display: "block" }}><input type="checkbox" checked={notLogged}
        onChange={e => { setNotLogged(e.target.checked); onDirty(true); }} /> I haven’t already logged these trips for mileage.</label>
      <label style={{ display: "block", margin: "12px 0" }}><input type="checkbox" checked={attested}
        onChange={e => { setAttested(e.target.checked); onDirty(true); }} /> {MILEAGE_ATTESTATION}</label>
      <p>Draw your signature below. Your CLE will review and sign the log.</p>
      {readOnly ? <div style={signatureStyle} aria-label="Worker signature area, disabled in this view" /> : <SignatureCanvas ref={pad} penColor="black" clearOnResize={false} onEnd={() => {
        setSigned(!pad.current.isEmpty()); onDirty(true);
      }} canvasProps={{ "aria-label": "Draw worker signature", style: signatureStyle }} />}
      <div style={{ ...row, marginTop: 10 }}>
        <button type="button" disabled={readOnly} onClick={clearSignature}>Clear signature</button>
        <button type="submit" disabled={readOnly || !date || !trips.length || !signed || !attested || !notLogged}>Submit for CLE review</button>
      </div>
    </fieldset>
  </form>;
}

function PersonalRouteForm({ settings, busy, run, onDirty, readOnly }) {
  const [route, setRoute] = useState(blankRoute);
  const hasEdits = item => Boolean(item.id || item.origin || item.destination || item.label || item.distance);
  function choose(next) { setRoute(next); onDirty(hasEdits(next)); }
  return <>
    <h2>Saved routes</h2>
    {readOnly ? <p>Try adding a practice route. The worker’s private routes are not opened, and practice routes disappear when you leave this view.</p>
      : <p>New routes are shared with this participant’s workers and CLE under <strong>Known routes</strong>. Only save addresses they should be able to see.</p>}
    {settings.routes.length > 0 && <ul style={{ paddingLeft: 18 }}>
      {settings.routes.map(item => <li key={item.id} style={{ marginBottom: 12, overflowWrap: "anywhere" }}>
        {item.label && <strong>{item.label}<br /></strong>}
        {item.origin} → {item.destination} · {item.distance} mi
        <small style={{ display: "block" }}>{readOnly ? "Practice only" : item.scope === "private" ? "Private · only you can see it" : "Shared with the team"}</small>
        <div style={row}>
          <button type="button" disabled={busy} onClick={() => {
            if (!hasEdits(route) || window.confirm("Discard changes to this route?")) choose(item);
          }}>Edit route</button>
          {!readOnly && item.scope === "private" && <button type="button" disabled={busy} onClick={async () => {
            if (window.confirm("Share this route’s pickup, destination, name, and miles with this participant’s workers and CLE?")
              && await run({ action: "share-route", routeId: item.id, shareWithTeam: true }, true) && route.id === item.id) choose(blankRoute);
          }}>Share with team</button>}
          <button type="button" disabled={busy} onClick={async () => {
            if ((readOnly || window.confirm(item.scope === "shared"
              ? "Remove this route from Known routes for the whole team? Submitted logs won’t change."
              : "Remove this private route? Submitted logs won’t change."))
              && await run({ action: "remove-route", routeId: item.id, scope: item.scope }, true) && route.id === item.id) choose(blankRoute);
          }}>Remove route</button>
        </div>
      </li>)}
    </ul>}
    <form onSubmit={async event => {
      event.preventDefault();
      const shareWithTeam = !route.id || route.scope === "shared";
      if (await run({ ...route, action: "save-route", routeId: route.id, shareWithTeam }, true)) choose(blankRoute);
    }}>
      <fieldset disabled={busy}>
        <legend>{route.id ? "Edit a route" : "Add a route"}</legend>
        {[
          ["label", "Route name (optional)", 80], ["origin", "Pickup address", 180],
          ["destination", "Destination address", 180], ["distance", "Usual miles", 14],
        ].map(([key, label, maxLength]) => <label key={key}>{label}<input required={key !== "label"} maxLength={maxLength}
          inputMode={key === "distance" ? "decimal" : undefined} style={field}
          value={route[key]} onChange={e => choose({ ...route, [key]: e.target.value })} /></label>)}
        <div style={row}>
          <button type="button" onClick={() => choose({ ...route, origin: settings.home })}>Use home as pickup</button>
          <button type="button" onClick={() => choose({ ...route, destination: settings.home })}>Use home as destination</button>
          <button type="submit">{readOnly ? "Try saving a route" : route.scope === "private" ? "Save private route" : "Save shared route"}</button>
          {route.id && <button type="button" onClick={() => choose(blankRoute)}>Cancel edit</button>}
        </div>
      </fieldset>
    </form>
  </>;
}

export function WorkerMileage({ participant, onBack, previewSettings = null }) {
  const readOnly = Boolean(previewSettings);
  const [settings, setSettings] = useState(previewSettings), [screen, setScreen] = useState(null);
  const [status, setStatus] = useState(readOnly ? "" : "Loading mileage…"), [busy, setBusy] = useState(false), [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (readOnly) return;
    const controller = new AbortController();
    workerMileageRequest(participant.id, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) { setSettings(value); setStatus(""); }
    }).catch(error => { if (!controller.signal.aborted) setStatus(error.message); });
    return () => controller.abort();
  }, [participant.id, readOnly]);
  useEffect(() => {
    if (!dirty || readOnly) return;
    const warn = event => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, readOnly]);

  async function run(body, refreshRoutes = false) {
    if (readOnly) {
      if (body.action === "save-route") {
        const { route, error } = parsePersonalMileageRoute(body);
        if (error) { setStatus(error); return false; }
        const { origin, destination, label, distance } = route;
        const existing = settings.routes.find(item => item.id !== body.routeId
          && item.origin_key === route.origin_key && item.destination_key === route.destination_key);
        if (existing) { setStatus("That direction is already in your practice routes."); return false; }
        const practice = { ...route, origin, destination, label, distance, id: body.routeId || crypto.randomUUID(), scope: "shared", personal: true };
        setSettings(value => ({ ...value, routes: [...value.routes.filter(item => item.id !== practice.id), practice] }));
        setStatus("Practice route added to this view only."); return true;
      }
      if (body.action === "remove-route") {
        setSettings(value => ({ ...value, routes: value.routes.filter(item => item.id !== body.routeId) }));
        setStatus("Practice route removed from this view."); return true;
      }
      return false;
    }
    if (busy) return false;
    setBusy(true);
    setStatus("");
    try {
      const result = await workerMileageRequest(participant.id, { body });
      setStatus(result.message);
      if (refreshRoutes) {
        try { setSettings(await workerMileageRequest(participant.id)); }
        catch { setStatus(result.message + " Reopen Mileage to refresh the list."); }
      }
      return true;
    } catch (error) {
      setStatus(error.message);
      return false;
    } finally { setBusy(false); }
  }
  function leave(next) {
    if (busy || (!readOnly && dirty && !window.confirm("Leave mileage? Unsaved changes will be lost."))) return;
    setDirty(false); setStatus("");
    next();
  }
  return <main style={{ padding: 30, maxWidth: 700, margin: "0 auto" }}>
    <button type="button" disabled={busy} onClick={() => leave(onBack)}>{readOnly ? "← Back to worker view" : "← Back to participants"}</button>
    <h1>Mileage</h1>
    <p>{participant.name}</p>
    {readOnly && <p role="status">Read-only worker view. No mileage can be signed or submitted here.</p>}
    {settings && <div style={row}>
      <button type="button" disabled={busy} aria-pressed={screen === "claim"}
        onClick={() => { if (screen !== "claim") leave(() => setScreen("claim")); }}>New mileage log</button>
      <button type="button" disabled={busy} aria-pressed={screen === "routes"}
        onClick={() => { if (screen !== "routes") leave(() => setScreen("routes")); }}>Saved routes</button>
    </div>}
    <p role="status">{status}</p>
    {settings && screen === "claim" && <StandaloneMileageForm participantId={participant.id}
      settings={readOnly ? { ...settings, previewRoutes: [...settings.routes, ...settings.previewRoutes] } : settings}
      busy={busy} run={run} onDirty={setDirty} readOnly={readOnly} onSaved={() => { setDirty(false); setScreen(null); }} />}
    {settings && screen === "routes" && <PersonalRouteForm settings={settings} busy={busy} run={run} onDirty={setDirty} readOnly={readOnly} />}
  </main>;
}
