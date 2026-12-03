import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { googleMileageAllowed, googlePublicQuery, searchGoogleMileage, viewGoogleMileageAddress } from "../lib/google-mileage-lookup.mjs";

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
  assert.match(lookup, /Google results aren’t saved/);
});

test("the mileage endpoint rejects unauthorized roles and private inputs before contacting Google", async () => {
  const source = (await readFile(new URL("../app/api/mileage/route.js", import.meta.url), "utf8"))
    .replace(/^import .*mileage-access\.js";$/m, "const mileageAccess = async () => globalThis.testGoogleMileageCtx; const json = (body, status) => Response.json(body, { status });")
    .replace(/^import .*mileage-email\.js";$/m, "")
    .replace(/from "\.\.\/\.\.\/\.\.\/lib\/([^"]+\.mjs)"/g,
      (_, file) => "from " + JSON.stringify(new URL("../lib/" + file, import.meta.url).href));
  const { POST } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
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
  } finally {
    delete globalThis.testGoogleMileageCtx;
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
