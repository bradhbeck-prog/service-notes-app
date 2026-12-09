import { clean, MAX_MILEAGE_TRIPS, mileageAddressKey, mileageTripDate, uuid, wholeMiles } from "./mileage.mjs";
import { normalizeMileageSignature } from "./mileage-signature.mjs";
import { calendarDay, easternShiftDefaults } from "./shift-dates.mjs";

export class MileageFormError extends Error {}
const fail = message => { throw new MileageFormError(message); };
const text = (value, max) => {
  const entry = clean(value);
  return entry.length <= max && /[\p{L}\p{N}]/u.test(entry) && !/[\x00-\x1f\x7f<>]/.test(entry);
};
const pplId = value => typeof value === "string" && /^[A-Za-z0-9-]{1,30}$/.test(value) && /[A-Za-z0-9]/.test(value);
const dateTime = value => typeof value === "string"
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  && calendarDay(value.slice(0, 10)) !== null && Number.isFinite(Date.parse(value));

function person(identity, label) {
  if (!text(identity?.first_name, 65) || !text(identity?.last_name, 65)) {
    fail(label + " first and last name are missing or invalid.");
  }
  if (!pplId(identity.ppl_id)) fail(label + " PPL ID is missing or invalid.");
}

// Check the immutable claim itself, not the current settings or what a browser
// claims it validated. Blank unused lines on the official form are intentional.
export function validateMileageForm(log, now = new Date()) {
  if (!log || ![undefined, "worker", "worker-standalone", "cle"].includes(log.source)) fail("The mileage claim type is invalid.");
  const cleOnly = log.source === "cle";
  person(log.participant_identity, "The participant’s");
  if (!cleOnly) person(log.worker_identity, "The worker’s");
  if (!text(log.cle_name, 130)) fail("The CLE’s printed name is missing or invalid.");
  if (cleOnly && !pplId(log.claimant_ppl_id)) fail("The CLE’s PPL ID is missing or invalid.");
  if (typeof log.service_date !== "string" || calendarDay(log.service_date) === null
    || log.service_date > easternShiftDefaults(now).date) fail("The trip date is missing, invalid, or in the future.");
  const cleSignature = normalizeMileageSignature(log.cle_signature);
  const workerSignature = cleOnly ? null : normalizeMileageSignature(log.worker_signature);
  if (!cleSignature || (!cleOnly && !workerSignature)) fail(cleOnly
    ? "The CLE’s drawn signature is missing or unreadable."
    : "A worker log needs both signatures. The worker’s or CLE’s drawn signature is missing or unreadable.");
  if (!dateTime(log.cle_signed_at) || (!cleOnly && !dateTime(log.worker_signed_at))) fail("A signature date is missing or invalid.");
  const signedAt = cleOnly ? [log.cle_signed_at] : [log.worker_signed_at, log.cle_signed_at];
  if (signedAt.some(value => Date.parse(value) > now.getTime() || easternShiftDefaults(new Date(value)).date < log.service_date)
    || (!cleOnly && Date.parse(log.worker_signed_at) > Date.parse(log.cle_signed_at))) {
    fail("The signatures must be dated on or after the trip date, and the CLE cannot sign before the worker.");
  }
  if (!Array.isArray(log.trips) || !log.trips.length || log.trips.length > MAX_MILEAGE_TRIPS) {
    fail("The log must contain one to eight one-way trips.");
  }
  let total = 0;
  const tagged = log.trips.some(trip => trip && Object.hasOwn(trip, "serviceDate"));
  const days = [];
  for (const [i, trip] of log.trips.entries()) {
    const label = "Trip " + (i + 1) + ": ";
    if (!text(trip?.origin, 180)) fail(label + "The pickup address is missing or invalid.");
    if (tagged && ((log.source && log.source !== "worker") || typeof trip.serviceDate !== "string")) {
      fail(label + "The trip date is missing or does not match the log type.");
    }
    const day = mileageTripDate(log, trip);
    const offset = calendarDay(day);
    if (offset === null || day < log.service_date || offset - calendarDay(log.service_date) > 1
      || signedAt.some(value => easternShiftDefaults(new Date(value)).date < day)) {
      fail(label + "The trip date must be within the log’s dates and on or before both signatures.");
    }
    days.push(day);
    if (!text(trip.destination, 180) || mileageAddressKey(trip.origin) === mileageAddressKey(trip.destination)) {
      fail(label + "Enter an actual destination address different from the pickup.");
    }
    if (!uuid(trip.goalId) || !text(trip.purpose, 1000)) fail(label + "The ISP goal is missing or invalid.");
    if (!Number.isInteger(trip.miles) || trip.miles !== wholeMiles(trip.reportedDistance)) {
      fail(label + "The whole miles do not match the recorded distance.");
    }
    total += trip.miles;
  }
  if (!days.includes(log.service_date)) fail("The log date does not match its earliest trip.");
  if (total < 1) fail("There are no whole miles to submit on this log.");
  return { cleOnly, cleSignature, workerSignature, total };
}
