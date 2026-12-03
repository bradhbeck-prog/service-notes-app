import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  allowMileageSearch, fetchMileageDestinations, formatDestinationResults, includesSavedHome,
  mileageDestinationSearchEnabled, parseDestinationSearch,
} from "../lib/mileage-destination-search.mjs";

const home = "808 North Fiction Road, Springfield, PA 19064";
const place = {
  datasource: { sourcename: "openstreetmap" },
  name: "Example Market", housenumber: "100", street: "Public Avenue", city: "Springfield",
  state_code: "PA", postcode: "19064", country_code: "us", lat: 40, lon: -75,
};
const option = { name: "Example Market", address: "100 Public Avenue, Springfield, PA 19064" };

test("destination search is off until explicitly enabled with a server key", () => {
  assert.equal(mileageDestinationSearchEnabled({}), false);
  assert.equal(mileageDestinationSearchEnabled({ GEOAPIFY_API_KEY: "test" }), false);
  assert.equal(mileageDestinationSearchEnabled({ DREAMNOTE_DESTINATION_SEARCH_ENABLED: "true", GEOAPIFY_API_KEY: " " }), false);
  assert.equal(mileageDestinationSearchEnabled({ DREAMNOTE_DESTINATION_SEARCH_ENABLED: "true", GEOAPIFY_API_KEY: "test" }), true);
});

test("typed public queries work and saved home and its partial address are recognized", () => {
  assert.equal(parseDestinationSearch("  Example Market  "), "Example Market");
  assert.equal(parseDestinationSearch("100 Public Ave"), "100 Public Ave");
  assert.equal(parseDestinationSearch("abc"), "");
  assert.equal(parseDestinationSearch("name@example.invalid"), "");
  assert.equal(parseDestinationSearch("bad\nquery"), "");
  assert.equal(includesSavedHome("808 N. Fict", home), true);
  assert.equal(includesSavedHome("808 N Fiction Rd, Springfield 19064", home), true);
  assert.equal(includesSavedHome("100 Public Ave, Springfield 19064", home), false);
});

test("autocomplete returns named branch options and an address without the business name", () => {
  const result = formatDestinationResults([
    place, { ...place, name: "", housenumber: "100" }, { ...place, housenumber: "125" },
    { ...place, name: "", housenumber: "200" },
    { ...place, housenumber: "808", street: "North Fiction Road" },
    { ...place, name: "Incomplete", housenumber: "" },
    { ...place, housenumber: "125", country_code: "ca" },
    { ...place, housenumber: "126", datasource: { sourcename: "unknown" } },
  ], home);
  assert.deepEqual(result, [
    option,
    { name: "Example Market", address: "125 Public Avenue, Springfield, PA 19064" },
    { name: "", address: "200 Public Avenue, Springfield, PA 19064" },
  ]);
});

test("only lookup text and a broad region go to the provider, and provider failures stay generic", async () => {
  const result = await fetchMileageDestinations("Example Market", { apiKey: "fake-provider-key", home,
    fetcher: async (url, options) => {
      assert.equal(url.origin, "https://api.geoapify.com");
      assert.equal(url.pathname, "/v1/geocode/autocomplete");
      assert.equal(url.searchParams.get("text"), "Example Market");
      assert.equal(url.searchParams.get("filter"), "countrycode:us");
      assert.match(url.searchParams.get("bias"), /^rect:/);
      assert.equal(url.searchParams.get("apiKey"), "fake-provider-key");
      assert.doesNotMatch(decodeURIComponent(url.toString()), /Fiction|Springfield|19064/);
      assert.equal(options.cache, "no-store");
      return Response.json({ results: [place] });
    },
  });
  assert.deepEqual(result, [option]);
  await assert.rejects(fetchMileageDestinations("Example Market", { apiKey: "fake-provider-key",
    fetcher: async () => new Response("Provider quota exceeded", { status: 429 }),
  }), /search is unavailable/i);
});

test("repeated searches are bounded per signed-in account", () => {
  for (let i = 0; i < 25; i++) assert.equal(allowMileageSearch("fictional-user", 1000), true);
  assert.equal(allowMileageSearch("fictional-user", 1000), false);
  assert.equal(allowMileageSearch("another-fictional-user", 1000), true);
  assert.equal(allowMileageSearch("fictional-user", 61_000), true);
});

test("the app won't contact the provider without role access and won't export the saved home address", async () => {
  const source = (await readFile(new URL("../app/api/mileage/route.js", import.meta.url), "utf8"))
    .replace(/^import .*mileage-access\.js";$/m, [
      "const mileageAccess = async (_request, _id, role) => globalThis.testDestinationRoute(role);",
      "const json = (body, status) => Response.json(body, { status });",
    ].join("\n"))
    .replace(/^import .*mileage-email\.js";$/m, "")
    .replace(/from "\.\.\/\.\.\/\.\.\/lib\/([^"]+\.mjs)"/g,
      (_, path) => "from " + JSON.stringify(new URL("../lib/" + path, import.meta.url).href));
  const { POST } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
  const flag = process.env.DREAMNOTE_DESTINATION_SEARCH_ENABLED, key = process.env.GEOAPIFY_API_KEY;
  const baseFetch = globalThis.fetch;
  let requests = 0, authorized = false, enabled = true;
  process.env.DREAMNOTE_DESTINATION_SEARCH_ENABLED = "true";
  process.env.GEOAPIFY_API_KEY = "fake-key";
  globalThis.fetch = async (url) => {
    requests++;
    assert.equal(url.searchParams.get("text"), "Example Market");
    assert.ok(!decodeURIComponent(url.toString()).includes(home));
    return Response.json({ results: [place] });
  };
  globalThis.testDestinationRoute = role => {
    assert.ok(["worker", "cle"].includes(role));
    if (!authorized) return { response: Response.json({ error: "Access denied" }, { status: 403 }) };
    const participant = { id: "fictional-participant", workspace_id: "fictional-workspace", cle_auth_user_id: "fictional-search-user" };
    return { participant, user: { id: "fictional-search-user" }, worker: { id: "fictional-worker" }, db: {
      from(table) {
        const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({
          data: table === "mileage_participants" ? { enabled, home_address: home }
            : table === "mileage_workers" ? { worker_id: "fictional-worker" }
            : { participant_id: participant.id, printed_name: "Sample CLE", cle_auth_user_id: participant.cle_auth_user_id, ppl_id: "PA-123" },
        }) };
        return chain;
      },
    } };
  };
  const submit = (role, text) => POST(new Request("https://test.invalid/api/mileage?role=" + role, {
    method: "POST", body: JSON.stringify({ participantId: "fictional-participant", action: "destination-search",
      text, home, origin: home, goal: "not exported", privateNote: "not exported" }),
  }));
  try {
    assert.equal((await submit("worker", "Example Market")).status, 403);
    assert.equal((await submit("admin", "Example Market")).status, 403);
    authorized = true;
    enabled = false;
    assert.equal((await submit("worker", "Example Market")).status, 403);
    enabled = true;
    assert.equal((await submit("worker", "808 N Fict")).status, 400);
    assert.equal(requests, 0);
    assert.deepEqual(await (await submit("worker", "Example Market")).json(), { matches: [option] });
    assert.deepEqual(await (await submit("cle", "Example Market")).json(), { matches: [option] });
    assert.equal(requests, 2);
  } finally {
    globalThis.fetch = baseFetch;
    delete globalThis.testDestinationRoute;
    if (flag === undefined) delete process.env.DREAMNOTE_DESTINATION_SEARCH_ENABLED;
    else process.env.DREAMNOTE_DESTINATION_SEARCH_ENABLED = flag;
    if (key === undefined) delete process.env.GEOAPIFY_API_KEY;
    else process.env.GEOAPIFY_API_KEY = key;
  }
});
