import { calendarDay, easternShiftDefaults, shiftInterval } from "./shift-dates.mjs";

export const MAX_MILEAGE_TRIPS = 8;
export const MILEAGE_AGE_WARNING = "This trip was more than 120 days ago. PPL may not approve reimbursement.";
export const MILEAGE_ATTESTATION = "I certify that the mileage information is accurate, the service was approved and provided as listed in the ISP, and the Transportation-Mile service rules were followed.";
export const MILEAGE_SERVICES = [
  "In-Home and Community Supports", "In-Home and Community Supports Enhanced", "Day Respite", "15-Minute Respite",
];
export const mileageService = (service) => MILEAGE_SERVICES.includes(service);
export const clean = (value) => typeof value === "string" ? value.trim() : "";
export const uuid = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value || "");
export const newTrip = (origin = "") => ({ origin, destination: "", goalId: "", distance: "" });
export const mileageAddressKey = (value) => clean(value).replace(/\s+/g, " ").toLowerCase();

// Only days that actually contain part of an eligible service. A block that
// ends at midnight provides no service on the following calendar day.
export function noteMileageDates(blocks) {
  if (!blocks.length) return [];
  const intervals = blocks.map(b => shiftInterval(b.startDate, b.startTime, b.endDate, b.endTime));
  const first = intervals[0], last = intervals.at(-1);
  if (intervals.some((part, i) => !part || (i > 0 && part.start !== intervals[i-1]?.end))
    || last.end - first.start > 1440) return [];
  const days = new Set();
  for (const [i, part] of intervals.entries()) {
    if (!mileageService(blocks[i].service)) continue;
    for (let day = Math.floor(part.start / 1440); day * 1440 < part.end; day++) {
      days.add(new Date(day * 86400000).toISOString().slice(0, 10));
    }
  }
  return [...days];
}

export const mileageTripDate = (log, trip) => trip.serviceDate ?? log.service_date;

export function noteMileageUnavailableReason(blocks) {
  if (blocks.some(block => !block.service)) return "Choose the service provided for each block in Shift details.";
  if (!blocks.some(block => mileageService(block.service))) {
    return "Mileage isn’t available for the service selected on this note.";
  }
  if (blocks.some(block => !shiftInterval(block.startDate, block.startTime, block.endDate, block.endTime))) {
    return "Enter the actual shift dates and times above. The end must be after the start.";
  }
  return "Check that service blocks are back-to-back, without gaps or overlaps, and that the shift is no longer than 24 hours.";
}
export function mileageLogDates(log) {
  return log.trips?.length ? [...new Set(log.trips.map(trip => mileageTripDate(log, trip)))].sort() : [log.service_date];
}

export function knownMileageTripFields(trip, route, reverse, knownRoutes = []) {
  const origin = clean(reverse ? route?.destination : route?.origin);
  const destination = clean(reverse ? route?.origin : route?.destination);
  const originKey = mileageAddressKey(origin), destinationKey = mileageAddressKey(destination);
  if (!originKey || !destinationKey || originKey === destinationKey) return null;
  if (originKey === mileageAddressKey(trip.origin) && destinationKey === mileageAddressKey(trip.destination)) {
    return { origin, destination };
  }
  const exact = reverse ? knownRoutes.find(item => mileageAddressKey(item.origin) === originKey &&
    mileageAddressKey(item.destination) === destinationKey) ?? (route.personal ? route : null) : route;
  const distance = wholeMiles(exact?.distance) === null ? "" : String(exact.distance);
  // Private routes are only exposed by Known routes. For shared routes, let
  // the ordinary mileage lookup check actual-direction history before fallback.
  return { origin, destination, distance, distanceEdited: false };
}

export function reverseTripDistance(trip, earlierTrips) {
  const originKey = mileageAddressKey(trip.origin), destinationKey = mileageAddressKey(trip.destination);
  if (!originKey || !destinationKey || originKey === destinationKey) return null;
  return earlierTrips.findLast(item => mileageAddressKey(item.origin) === destinationKey
    && mileageAddressKey(item.destination) === originKey && wholeMiles(item.distance) !== null)?.distance ?? null;
}

export function applyRememberedDistance(trip, match) {
  if (trip.distance || trip.distanceEdited || wholeMiles(match.distance) === null
    || mileageAddressKey(trip.origin) !== match.originKey
    || mileageAddressKey(trip.destination) !== match.destinationKey) return trip;
  return { ...trip, distance: match.distance };
}

export function isPastMileageWindow(serviceDate, now = new Date()) {
  const tripDay = calendarDay(serviceDate);
  return tripDay !== null && calendarDay(easternShiftDefaults(now).date) - tripDay > 120;
}

export function wholeMiles(value) {
  const str = typeof value === "number" ? String(value) : clean(value);
  if (!/^\d{1,4}(?:\.\d{1,8})?$/.test(str)) return null;
  const number = Number(str);
  return number > 0 && number <= 9999 ? Math.floor(number) : null;
}
export function normalizeDraftTrips(value) {
  if (!Array.isArray(value) || value.length > MAX_MILEAGE_TRIPS) return null;
  return value.map((trip) => ({
    origin: clean(trip?.origin).slice(0, 180),
    destination: clean(trip?.destination).slice(0, 180),
    goalId: uuid(trip?.goalId) ? trip.goalId : "",
    distance: clean(trip?.distance).slice(0, 20),
    ...(trip?.distanceEdited === true ? { distanceEdited: true } : {}),
    ...(calendarDay(clean(trip?.serviceDate)) !== null ? { serviceDate: trip.serviceDate.trim() } : {}),
  }));
}
export function validateTrips(trips, goals, cleOnly = false, noteDates) {
  if (!Array.isArray(trips) || !trips.length || trips.length > MAX_MILEAGE_TRIPS) {
    return { error: "Enter one to eight one-way trips." };
  }
  const byId = new Map(goals.map((goal) => [String(goal.id), goal.goal_label]));
  const result = [];
  for (const [index, trip] of trips.entries()) {
    const origin = clean(trip?.origin), destination = clean(trip?.destination);
    const goalId = clean(trip?.goalId), purpose = clean(byId.get(goalId));
    const miles = wholeMiles(trip?.distance);
    if (!origin || !destination || origin.length > 180 || destination.length > 180 || mileageAddressKey(origin) === mileageAddressKey(destination)) {
      return { error: `Trip ${index + 1}: Enter different pickup and destination addresses.` };
    }
    if (!purpose) return { error: `Trip ${index + 1}: ${cleOnly ? "Choose an ISP goal for this trip." : "Choose an ISP goal checked on this note."}` };
    if (miles === null) return { error: `Trip ${index + 1}: Enter a positive driving distance in miles.` };
    const serviceDate = clean(trip.serviceDate) || (noteDates?.length === 1 ? noteDates[0] : "");
    if (noteDates && !noteDates.includes(serviceDate)) {
      return { error: `Trip ${index + 1}: Choose the date you drove from the eligible dates on this note.` };
    }
    result.push({ origin, destination, goalId, purpose, miles, reportedDistance: String(trip.distance).trim(),
      ...(noteDates ? { serviceDate } : {}) });
  }
  if (!result.some((trip) => trip.miles > 0)) return { error: "There are no whole miles to submit on this log." };
  return { trips: result };
}
