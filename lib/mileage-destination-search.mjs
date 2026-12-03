const PROVIDER = "https://api.geoapify.com/v1/geocode/autocomplete";
const PENNSYLVANIA = "rect:-80.53,39.70,-74.68,42.28";
const requestLimit = 10;
const resultLimit = 5;
const MAX_QUERY = 100;
const clean = value => typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
const validText = value => /[\p{L}\p{N}]/u.test(value) && !/[\x00-\x1f\x7f<>]/.test(value);

export const mileageDestinationSearchEnabled = (env = process.env) =>
  env.DREAMNOTE_DESTINATION_SEARCH_ENABLED === "true" && Boolean(env.GEOAPIFY_API_KEY?.trim());

export function parseDestinationSearch(value) {
  if (typeof value !== "string" || value.length > MAX_QUERY || /[\x00-\x1f\x7f<>@]/.test(value)) return "";
  const text = clean(value);
  return text.length >= 4 && validText(text) ? text : "";
}

const addressAliases = { north: "n", south: "s", east: "e", west: "w", street: "st", road: "rd",
  avenue: "ave", boulevard: "blvd", drive: "dr", lane: "ln", court: "ct", way: "way", highway: "hwy" };
const addressKey = value => clean(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ")
  .map(word => Object.hasOwn(addressAliases, word) ? addressAliases[word] : word).join(" ");

// Search is never prefilled with home/pickup information. Also intercept
// a recognisable saved home address (including common road abbreviations)
// before an accidentally typed search can leave DreamNote.
export function includesSavedHome(text, home) {
  const query = addressKey(text);
  const full = addressKey(home);
  const street = addressKey(typeof home === "string" ? home.split(",")[0] : "");
  if (query.length < 4 || !full) return false;
  return full.startsWith(query) || query.includes(full) || (street.length >= 8 && query.includes(street));
}

export function formatDestinationResults(rows, home) {
  if (!Array.isArray(rows)) return [];
  const choices = new Map();
  for (const row of rows.slice(0, requestLimit)) {
    // Only offer data covered by the attribution we display and print.
    if (clean(row?.country_code).toLowerCase() !== "us" || row.datasource?.sourcename !== "openstreetmap") continue;
    const number = clean(row.housenumber), street = clean(row.street);
    const locality = clean(row.city || row.town || row.village || row.municipality || row.county);
    const state = clean(row.state_code || row.state);
    const zip = /^\d{5}(?:-\d{4})?$/.test(row.postcode || "") ? row.postcode : "";
    if (![number, street, locality, state].every(validText)) continue;
    const streetLine = (street.toLowerCase().startsWith(number.toLowerCase() + " ") ? street : number + " " + street);
    const address = streetLine + ", " + locality + ", " + state + (zip ? " " + zip : "");
    if (address.length > 180 || includesSavedHome(address, home)) continue;
    const name = clean(row.name);
    const label = name && name.length <= 100 && validText(name) && addressKey(name) !== addressKey(streetLine) ? name : "";
    const key = addressKey(address);
    if (!choices.has(key) || (!choices.get(key).name && label)) choices.set(key, { name: label, address });
  }
  return [...choices.values()].slice(0, resultLimit);
}

// Only the search text and broad public region reach Geoapify. The request
// deliberately omits all participant/workspace IDs, home data, and mileage.
export async function fetchMileageDestinations(text, { apiKey, home, fetcher = fetch } = {}) {
  const url = new URL(PROVIDER);
  url.search = new URLSearchParams({
    text, format: "json", filter: "countrycode:us", bias: PENNSYLVANIA, lang: "en",
    limit: String(requestLimit), apiKey,
  }).toString();
  const response = await fetcher(url, {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000), headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error("Destination search is unavailable.");
  const result = await response.json();
  return formatDestinationResults(result?.results, home);
}

// A per-runtime burst guard for the small pilot. Use a provider project quota
// as the actual usage ceiling across server instances.
const searchWindows = new Map();
export function allowMileageSearch(userId, now = Date.now()) {
  const prior = searchWindows.get(userId);
  if (prior && now < prior.expires) {
    if (prior.count >= 25) return false;
    prior.count += 1;
    return true;
  }
  if (searchWindows.size >= 256) {
    for (const [key, window] of searchWindows) if (now >= window.expires) searchWindows.delete(key);
    if (searchWindows.size >= 256) return false;
  }
  searchWindows.set(userId, { count: 1, expires: now + 60_000 });
  return true;
}
