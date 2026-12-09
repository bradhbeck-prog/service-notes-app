import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { googleMileageAllowed, googleMileagePracticeWorker, googlePublicQuery, searchGoogleMileage, viewGoogleMileageAddress } from "../lib/google-mileage-lookup.mjs";

const id = n => "12345678-1234-1234-1234-" + String(n).padStart(12, "0");
const pilot = {};
pilot[id(1)] = { workers: [id(11), id(12)], cle: false };
pilot[id(2)] = { workers: [id(21), id(22)], cle: true };
const env = { GOOGLE_MAPS_API_KEY: "test-not-a-real-key", DREAMNOTE_GOOGLE_MILEAGE_PILOT: JSON.stringify(pilot) };
const ctx = { participant: { id: id(2), name: "Fictional Participant", cle_auth_user_id: id(3) }, worker: { id: id(21) }, user: { id: id(5) } };
const address = [
  ["street_number", "4"], ["route", "Example Avenue"], ["locality", "Fiction City"],
  ["administrative_area_level_1", "Pennsylvania", "PA"], ["postal_code", "19000"], ["country", "United States", "US"],
].map(([type, longText, shortText]) => ({ types: [type], longText, shortText }));

test("only two exact workers per participant and the designated participant's current CLE qualify", () => {
  assert.equal(googleMileageAllowed("worker", ctx, {}), false);
  assert.equal(googleMileageAllowed("worker", ctx, env), true);
  assert.equal(googleMileageAllowed("worker", { ...ctx, worker: { id: id(12) } }, env), false);
  assert.equal(googleMileageAllowed("worker", { ...ctx, participant: { id: id(99) } }, env), false);
  assert.equal(googleMileageAllowed("admin", ctx, env), false);
  assert.equal(googleMileageAllowed("cle", ctx, env), false);
  const linkedCle = { ...ctx, user: { id: id(3) } };
  assert.equal(googleMileageAllowed("cle", linkedCle, env), true);
  assert.equal(googleMileageAllowed("cle", { ...linkedCle, participant: { ...ctx.participant, id: id(1) } }, env), false);
  assert.equal(googleMileageAllowed("worker", ctx, { ...env, DREAMNOTE_GOOGLE_MILEAGE_PILOT: "invalid" }), false);
});

test("the practice login is limited to the same participants and never reuses a live worker", () => {
  const practiceEnv = { ...env, DREAMNOTE_GOOGLE_MILEAGE_PRACTICE_WORKER: id(55) };
  assert.equal(googleMileagePracticeWorker(id(1), practiceEnv), id(55));
  assert.equal(googleMileagePracticeWorker(id(2), practiceEnv), id(55));
  assert.equal(googleMileagePracticeWorker(id(99), practiceEnv), null);
  assert.equal(googleMileagePracticeWorker(id(2), { ...practiceEnv, DREAMNOTE_GOOGLE_MILEAGE_PRACTICE_WORKER: id(21) }), null);
  assert.equal(googleMileageAllowed("worker", { ...ctx, worker: { id: id(55) } }, practiceEnv), false);
});

test("practice can bypass missing mileage enrollment only for the exact assigned active worker in the lookup mode", async () => {
  const source = (await readFile(new URL("../lib/mileage-access.js", import.meta.url), "utf8"))
    .replace(/^import .*@supabase\/supabase-js";$/m, "const createClient = () => globalThis.testGooglePracticeDb;")
    .replace(/^import .*mileage-pilot\.mjs";$/m, "const mileagePilotAllows = async () => false;")
    .replace(/from "\.\/([^"]+\.mjs)"/g, (_, file) => "from " + JSON.stringify(new URL("../lib/" + file, import.meta.url).href));
  const { mileageAccess } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
  const practice = { ...env, DREAMNOTE_GOOGLE_MILEAGE_PRACTICE_WORKER: id(55), DREAMNOTE_MILEAGE_ENABLED: "true",
    NEXT_PUBLIC_SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "fixture" };
  const old = Object.fromEntries(Object.keys(practice).map(k => [k, process.env[k]]));
  const request = new Request("https://example.invalid", { headers: { Authorization: "Bearer fixture" } });
  let actor = id(55), assigned = true, active = true;
  try {
    Object.assign(process.env, practice);
    globalThis.testGooglePracticeDb = { auth: { getUser: async () => ({ data: { user: { id: id(56) } } }) }, from(table) {
      const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({
        data: table === "participants" ? ctx.participant : table === "workers" ? active && { id: actor }
          : table === "worker_participants" ? assigned && { worker_id: actor } : null,
      }) };
      return chain;
    } };
    const access = (role = "worker", participant = id(2), allowGooglePractice = true) => mileageAccess(request, participant, role, { allowGooglePractice });
    assert.equal((await access()).googlePracticeOnly, true);
    assert.equal((await access("worker", id(2), false)).response.status, 404);
    assert.equal((await access("cle")).response.status, 404);
    assert.equal((await access("worker", id(99))).response.status, 404);
    actor = id(57);
    assert.equal((await access()).response.status, 404);
    actor = id(55); assigned = false;
    assert.equal((await access()).response.status, 404);
    assigned = true; active = false;
    assert.equal((await access()).response.status, 404);
  } finally {
    delete globalThis.testGooglePracticeDb;
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("recognizable participant names, saved home, and raw IDs do not become Google queries", () => {
  const home = "88 North Fiction Road, Fiction City, PA 19000";
  assert.equal(googlePublicQuery("Wawa Media", home, ctx.participant.name), "Wawa Media");
  for (const input of ["88 N Fic", "near 88 N Fiction Rd", "Fictional Participant", "123456789", "name@example.invalid"]) {
    assert.equal(googlePublicQuery(input, home, ctx.participant.name), "");
  }
});

test("Google gets public lookup input, not participant data; location-only matches are filtered; address tokens cannot cross accounts", async () => {
  const now = 1796291000000;
  let calls = 0;
  const run = { now, env, fetcher: async (url, init) => {
    calls++;
    assert.equal(new URL(url).origin, "https://places.googleapis.com");
    assert.equal(new URL(url).search, "");
    assert.equal(init.headers["X-Goog-Api-Key"], env.GOOGLE_MAPS_API_KEY);
    assert.equal(init.cache, "no-store");
    if (calls === 1) {
      const body = JSON.parse(init.body);
      assert.equal(body.input, "Example Market");
      assert.deepEqual(Object.keys(body).sort(), ["includedRegionCodes", "input", "languageCode", "locationBias"]);
      const place = { placeId: "shop_1", structuredFormat: { mainText: { text: "Example Market" }, secondaryText: { text: "Fiction City" } }, types: ["establishment"] };
      return Response.json({ suggestions: [place, { ...place, placeId: "town_1", types: ["locality"] }, place].map(placePrediction => ({ placePrediction })) });
    }
    assert.equal(new URL(url).pathname, "/v1/places/shop_1");
    assert.equal(init.headers["X-Goog-FieldMask"], "addressComponents");
    return Response.json({ displayName: { text: "Example Market" }, addressComponents: address });
  } };
  const choices = await searchGoogleMileage("Example Market", ctx, run);
  assert.equal(choices.length, 1);
  assert.equal(await viewGoogleMileageAddress(choices[0].token, { ...ctx, user: { id: id(6) } }, run), null);
  assert.equal(await viewGoogleMileageAddress(choices[0].token, ctx, { ...run, now: now + 300001 }), null);
  assert.equal(calls, 1);
  assert.equal(await viewGoogleMileageAddress(choices[0].token, ctx, run), "4 Example Avenue, Fiction City, PA 19000");
  assert.equal(calls, 2);
});

test("the Google lookup has no write path into a mileage trip or signed PDF", async () => {
  const source = await readFile(new URL("../app/components/Mileage.jsx", import.meta.url), "utf8");
  const lookup = source.split("function GoogleDestinationLookup(")[1].split("function MileageTrip(")[0];
  assert.doesNotMatch(lookup, /changeAddress|onChange\(trip|onPick|localStorage|sessionStorage/);
  assert.match(lookup, /Search results aren’t saved/);
  assert.match(source, /lookup\("origin", "pickup", pickup\)/);
  assert.match(source, /lookup\("destination", "destination", destination\)/);
  assert.match(source, /Find \{label\} address with Google/);
});

test("the mileage endpoint rejects unauthorized roles and private inputs before contacting Google", async () => {
  const source = (await readFile(new URL("../app/api/mileage/route.js", import.meta.url), "utf8"))
    .replace(/^import .*mileage-access\.js";$/m, "const mileageAccess = async () => globalThis.testGoogleMileageCtx; const json = (body, status) => Response.json(body, { status });")
    .replace(/^import .*mileage-email\.js";$/m, "")
    .replace(/from "\.\.\/\.\.\/\.\.\/lib\/([^"]+\.mjs)"/g,
      (_, file) => "from " + JSON.stringify(new URL("../lib/" + file, import.meta.url).href));
  const { GET, POST } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
  const old = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  const realFetch = globalThis.fetch;
  let calls = 0;
  const input = (role, text) => POST(new Request("https://test.invalid/api/mileage?role=" + role, {
    method: "POST", body: JSON.stringify({ participantId: ctx.participant.id, action: "google-search", text, unrelated: "not sent" }),
  }));
  try {
    Object.assign(process.env, env);
    globalThis.fetch = async (_url, options) => {
      calls++;
      assert.equal(JSON.parse(options.body).input, "Example Market");
      assert.doesNotMatch(options.body, /unrelated|Fictional Participant|Fiction Road/);
      return Response.json({ suggestions: [] });
    };
    globalThis.testGoogleMileageCtx = { ...ctx, db: { from(table) {
      const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({
        data: table === "mileage_participants" ? { enabled: true, home_address: "88 Fiction Road" } : { worker_id: ctx.worker.id },
      }) };
      return chain;
    } } };
    assert.equal((await input("admin", "Example Market")).status, 403);
    assert.equal((await input("cle", "Example Market")).status, 403);
    assert.equal((await input("worker", "88 Fiction R")).status, 400);
    assert.equal(calls, 0);
    assert.equal((await input("worker", "Example Market")).status, 200);
    assert.equal(calls, 1);
    globalThis.testGoogleMileageCtx = { ...globalThis.testGoogleMileageCtx, googlePracticeOnly: true, db: { from(table) {
      assert.equal(table, "mileage_participants");
      const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: null }) };
      return chain;
    } } };
    const status = await GET(new Request("https://test.invalid/api/mileage?role=worker&participantId=" + ctx.participant.id));
    assert.deepEqual(await status.json(), { enabled: false, ready: false, home: "", trips: [], googleLookupPractice: true });
    assert.equal((await input("worker", "Example Market")).status, 200);
    assert.equal(calls, 2);
  } finally {
    delete globalThis.testGoogleMileageCtx;
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
