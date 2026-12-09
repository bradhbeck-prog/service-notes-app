import { shiftInterval, suggestedEndDate } from "./shift-dates.mjs";

export const MAX_SERVICE_BLOCKS = 12;
const text = value => typeof value === "string" ? value.trim() : "";
const minuteTime = value => /^\d{2}:\d{2}(:00(?:\.0+)?)?$/.test(value) ? value.slice(0, 5) : "";
export const CONTINUOUS_NOTE_SERVICES = ["In-Home and Community Supports", "Companion"];

export function eligibleContinuousServices(rows) {
  return (rows || []).filter(row => row.active && CONTINUOUS_NOTE_SERVICES.includes(row.service_name));
}

export function goalAppliesToServices(goal, serviceIds) {
  const configured = Array.isArray(goal.applicable_service_ids) && goal.applicable_service_ids.length
    ? goal.applicable_service_ids.map(String)
    : goal.participant_service_id ? [String(goal.participant_service_id)] : [];
  return configured.length === 0 || serviceIds.some(id => configured.includes(String(id)));
}

// Editor state can have an automatic end date. Saved blocks have actual dates.
export function serviceBlock({ service, location, startDate, startTime, endDate, endTime }) {
  return { service, location, startDate, startTime, endDate: endDate ?? suggestedEndDate(startDate, startTime, endTime), endTime };
}

export function nextServiceBlock(previous) {
  const { endDate, endTime } = serviceBlock(previous);
  return { key: crypto.randomUUID(), service: "", location: "", startDate: endDate, startTime: endTime, endDate: null, endTime };
}

export function validateContinuousBlocks(value, services) {
  if (!Array.isArray(value) || value.length < 2 || value.length > MAX_SERVICE_BLOCKS) {
    return { error: `Use between two and ${MAX_SERVICE_BLOCKS} service blocks.` };
  }
  const allowed = new Map(eligibleContinuousServices(services).map(row => [row.service_name, row.id]));
  const segments = [];
  let last = null;
  for (const [index, raw] of value.entries()) {
    const block = {
      service: text(raw?.service), location: text(raw?.location),
      startDate: text(raw?.startDate), endDate: text(raw?.endDate),
      startTime: minuteTime(text(raw?.startTime)), endTime: minuteTime(text(raw?.endTime)),
    };
    const name = `Service block ${index + 1}`;
    if (!allowed.has(block.service)) return { error: `${name}: choose one of this participant’s eligible active services.` };
    if (!["home", "community"].includes(block.location)) return { error: `${name}: choose where the service was provided.` };
    const window = shiftInterval(block.startDate, block.startTime, block.endDate, block.endTime);
    if (!window) return { error: `${name}: the end date and time must be after the start.` };
    if (last && window.start !== last.end) return { error: window.start < last.end
      ? `${name} overlaps the previous block. Check the times.`
      : `${name} starts after the previous block ended. Use a separate note if there was a break in service.` };
    last = window;
    segments.push(block);
  }
  return { segments, serviceIds: [...new Set(segments.map(b => allowed.get(b.service)))] };
}

export function noteServiceNames(note) {
  return [...new Set(Array.isArray(note?.service_segments) && note.service_segments.length
    ? note.service_segments.map(block => block.service).filter(Boolean) : [note?.service].filter(Boolean))];
}

export function noteServiceLabel(note) {
  return noteServiceNames(note).join(" / ") || "Service";
}

export function noteCoversDate(note, date) {
  return !date || Boolean(note?.shift_date && note.shift_date <= date && (note.shift_end_date || note.shift_date) >= date);
}
