"use client";

import { useId } from "react";
import ShiftDates from "./ShiftDates";

export function RecordedServiceTimes({ note }) {
  if (!Array.isArray(note.service_segments) || note.service_segments.length < 2) {
    return <p>{note.time_in}–{note.shift_end_date && note.shift_end_date !== note.shift_date ? `${note.shift_end_date} ` : ""}{note.time_out} · {note.location}</p>;
  }
  return <ul>{note.service_segments.map((block, index) => <li key={index}>
    {block.service} · {block.startDate} {block.startTime}–{block.endDate !== block.startDate ? `${block.endDate} ` : ""}{block.endTime} · {block.location === "home" ? "Home" : "Community"}
  </li>)}</ul>;
}

export default function ServiceBlocks({ blocks, services, onChange, onRemove }) {
  return blocks.map((block, index) => <ServiceBlock key={block.key} {...{ block, index, services, onChange, onRemove }} />);
}

function ServiceBlock({ block, index, services, onChange, onRemove }) {
  const id = useId();
  const update = fields => onChange(block.key, fields);
  return <div style={{ display: "grid", gap: 16, borderTop: "1px solid var(--dn-border)", paddingTop: 16 }}>
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
      <strong>Service block {index + 2}</strong>
      <button type="button" onClick={() => onRemove(block.key)} aria-label={`Remove service block ${index + 2}`}>Remove block</button>
    </div>
    <ShiftDates startDate={block.startDate} endDate={block.endDate} startTime={block.startTime} endTime={block.endTime}
      setStartDate={startDate => update({ startDate })} setEndDate={endDate => update({ endDate })}
      setStartTime={startTime => update({ startTime })} setEndTime={endTime => update({ endTime })} showEndDateHint={false} />
    <div>
      <label htmlFor={id + "-service"} style={{ display: "block", marginBottom: 6, fontWeight: 600 }}>Service</label>
      <select id={id + "-service"} value={block.service} onChange={event => update({ service: event.target.value })}
        style={{ width: "100%", padding: 10, fontSize: 16, borderRadius: 10, border: "1px solid var(--dn-border)", background: "var(--dn-blue-pale)" }}>
        <option value="">Choose a service</option>
        {block.service && !services.some(row => row.service_name === block.service) && <option value={block.service}>{block.service} (unavailable)</option>}
        {services.map(row => <option key={row.id} value={row.service_name}>{row.service_name}</option>)}
      </select>
    </div>
    <div>
      <p style={{ margin: "0 0 6px", fontWeight: 600 }}>Location of Services Provided</p>
      {[["home", "Home"], ["community", "Community"]].map(([value, label]) =>
        <label key={value} style={{ display: "block", marginBottom: 6 }}>
          <input type="radio" name={id + "-location"} value={value} checked={block.location === value}
            onChange={() => update({ location: value })} style={{ marginRight: 8 }} />{label}
        </label>)}
    </div>
  </div>;
}
