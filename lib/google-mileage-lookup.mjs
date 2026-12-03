import { createHmac, timingSafeEqual } from "node:crypto";
import { mileageAddressKey, uuid } from "./mileage.mjs";

const region = { low: { latitude: 39.80, longitude: -75.65 }, high: { latitude: 40.12, longitude: -75.11 } };
const google = "https://places.googleapis.com/v1/";
const placeId = value => typeof value === "string" && /^[\w-]{1,250}$/.test(value);
const key = env => env.GOOGLE_MAPS_API_KEY?.trim();
const windows = new Map();

function pilotRoster(env) {
  if (!key(env)) return null;
  try {
    const pilot = JSON.parse(env.DREAMNOTE_GOOGLE_MILEAGE_PILOT || "{}");
    const ids = Object.keys(pilot);
    if (ids.length !== 2 || !ids.every(uuid)
      || ids.filter(id => pilot[id]?.cle === true).length !== 1
      || ids.some(id => !Array.isArray(pilot[id]?.workers) || pilot[id].workers.length !== 2
        || new Set(pilot[id].workers).size !== 2 || !pilot[id].workers.every(uuid)
        || typeof pilot[id].cle !== "boolean")
      || new Set(ids.flatMap(id => pilot[id].workers)).size !== 4) return null;
    return pilot;
  } catch {
    return null;
  }
}

export function googleMileageAllowed(role, context, env = process.env) {
  const setting = pilotRoster(env)?.[context.participant.id];
  return role === "worker" ? setting?.workers.includes(context.worker?.id) === true
    : role === "cle" && setting?.cle === true && context.participant.cle_auth_user_id === context.user?.id;
}

export function googleMileagePracticeWorker(participantId, env = process.env) {
  const id = env.DREAMNOTE_GOOGLE_MILEAGE_PRACTICE_WORKER?.trim();
  const pilot = pilotRoster(env);
  if (!uuid(id) || !pilot?.[participantId]
    || Object.values(pilot).some(entry => entry.workers.includes(id))) return null;
  return id;
}

export function googlePublicQuery(value, home, name) {
  if (typeof value !== "string" || value.length > 100 || /[\x00-\x1f\x7f<>@]/.test(value)) return "";
  const query = value.trim().replace(/\s+/g, " ");
  if (query.length < 3 || !/\p{L}/u.test(query)) return "";
  const normalize = input => mileageAddressKey(input).replace(/\b(?:street|road|avenue|drive|lane|north|south|east|west)\b/g,
    word => ({ street: "st", road: "rd", avenue: "ave", drive: "dr", lane: "ln", north: "n", south: "s", east: "e", west: "w" })[word])
    .replace(/[^a-z0-9]+/g, " ").trim();
  const text = normalize(query), full = normalize(home), street = normalize(home?.split(",")[0]), participant = normalize(name);
  if ((full && (full.startsWith(text) || text.includes(full)))
    || (street.length >= 5 && text.includes(street))
    || (participant.length >= 5 && text.includes(participant))) return "";
  return query;
}

export function googleMileageThrottle(userId, now = Date.now()) {
  const recent = windows.get(userId);
  if (recent && recent.until > now) return ++recent.used <= 30;
  if (windows.size >= 128) {
    for (const [id, window] of windows) if (window.until <= now) windows.delete(id);
    if (windows.size >= 128) return false;
  }
  windows.set(userId, { until: now + 60_000, used: 1 });
  return true;
}

const string = value => typeof value === "string" ? value.trim().slice(0, 200) : "";
function formatAddress(components) {
  if (!Array.isArray(components)) return "";
  const get = (type, part = "longText") => string(components.find(c => c?.types?.includes(type))?.[part]);
  const number = get("street_number"), street = get("route"), unit = get("subpremise");
  const city = get("locality") || get("postal_town") || get("sublocality_level_1");
  const state = get("administrative_area_level_1", "shortText");
  const zip = get("postal_code"), suffix = get("postal_code_suffix");
  if (get("country", "shortText") !== "US" || !number || !street || !city || !/^[A-Z]{2}$/.test(state) || !/^\d{5}(-\d{4})?$/.test(zip)) return "";
  const address = number + " " + street + (unit ? " #" + unit : "") + ", " + city + ", " + state + " " + zip + (zip.length === 5 && /^\d{4}$/.test(suffix) ? "-" + suffix : "");
  return address.length <= 180 && !/[\r\n<>]/.test(address) ? address : "";
}

async function request(path, fields, apiKey, fetcher, body) {
  const response = await fetcher(google + path, {
    method: body ? "POST" : "GET", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { "Content-Type": "application/json", "X-Goog-Api-Key": apiKey, "X-Goog-FieldMask": fields },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error("Google lookup unavailable.");
  return response.json();
}

const proof = (id, expires, context, apiKey) => createHmac("sha256", apiKey)
  .update(JSON.stringify(["DreamNote Google mileage lookup", id, expires, context.user.id, context.participant.id]))
  .digest("hex");

export async function searchGoogleMileage(query, context, { env = process.env, fetcher = fetch, now = Date.now() } = {}) {
  const apiKey = key(env);
  const response = await request("places:autocomplete",
    "suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat,suggestions.placePrediction.types",
    apiKey, fetcher, { input: query, languageCode: "en", includedRegionCodes: ["us"], locationBias: { rectangle: region } });
  const results = new Map();
  const expires = now + 5 * 60_000;
  for (const { placePrediction: item } of (Array.isArray(response?.suggestions) ? response.suggestions : [])) {
    const id = item?.placeId, types = Array.isArray(item?.types) ? item.types : [];
    const title = string(item?.structuredFormat?.mainText?.text), subtitle = string(item?.structuredFormat?.secondaryText?.text);
    if (!placeId(id) || !title || !types.some(type => ["street_address", "premise", "subpremise", "establishment", "point_of_interest"].includes(type))) continue;
    if (!results.has(id)) results.set(id, { title, subtitle, token: id + "." + expires + "." + proof(id, expires, context, apiKey) });
    if (results.size === 5) break;
  }
  return [...results.values()];
}

export async function viewGoogleMileageAddress(token, context, { env = process.env, fetcher = fetch, now = Date.now() } = {}) {
  if (typeof token !== "string" || token.length > 335) return null;
  const [id, expires, mac, extra] = token.split(".");
  const apiKey = key(env);
  if (extra !== undefined || !placeId(id) || !/^\d{13}$/.test(expires) || Number(expires) < now
    || typeof mac !== "string" || !/^[0-9a-f]{64}$/.test(mac)
    || !timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(proof(id, Number(expires), context, apiKey), "hex"))) return null;
  const data = await request("places/" + id, "addressComponents", apiKey, fetcher);
  return formatAddress(data.addressComponents);
}
