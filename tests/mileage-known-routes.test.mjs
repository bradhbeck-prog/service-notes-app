import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { knownMileageTripFields } from "../lib/mileage.mjs";

const route = { id: "route1", label: "Café to home", origin: "10 Fiction Road", destination: "20 Example Ave", distance: "5.5" };
const returning = { origin: " 20  Example Ave", destination: "10 Fiction Road", distance: "6" };

test("choosing a known route fills both addresses and saved miles without changing the purpose", () => {
  const trip = { origin: "Other", destination: "", goalId: "goal1", distance: "1", distanceEdited: true };
  const result = knownMileageTripFields(trip, route, false);
  assert.deepEqual({ ...trip, ...result }, { origin: route.origin, destination: route.destination,
    goalId: "goal1", distance: "5.5", distanceEdited: false });
  assert.equal(knownMileageTripFields(trip, { ...route, destination: route.origin }, true), null);
});

test("reverse selection swaps both addresses and prefers a saved exact reverse; otherwise mileage suggestions can resolve", () => {
  const trip = { origin: route.origin, destination: route.destination, distance: "5.5" };
  assert.deepEqual(knownMileageTripFields(trip, route, true, [route, returning]), {
    origin: route.destination, destination: route.origin, distance: "6", distanceEdited: false,
  });
  assert.deepEqual(knownMileageTripFields(trip, route, true, [route]), {
    origin: route.destination, destination: route.origin, distance: "", distanceEdited: false,
  });
  assert.deepEqual(knownMileageTripFields({ ...trip, distance: "17", distanceEdited: true }, route, false),
    { origin: route.origin, destination: route.destination });
});

test("known routes reach only assigned, enrolled workers and the configured CLE, without PPL data", async () => {
  const source = (await readFile(new URL("../app/api/mileage/route.js", import.meta.url), "utf8"))
    .replace(/^import .*mileage-access\.js";$/m,
      "const mileageAccess = (...args) => globalThis.testKnownRoutesAccess(...args); const json = (body, status) => Response.json(body, { status });")
    .replace(/^import .*mileage-email\.js";$/m, "")
    .replace(/from "\.\.\/\.\.\/\.\.\/lib\/([^"]+\.mjs)"/g,
      (_, file) => "from " + JSON.stringify(new URL("../lib/" + file, import.meta.url).href));
  const { GET } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
  const id = "participant-fixture";
  let allowed = false, configured = false, workerMileage = false, workerProfile = false, cleProfile = false, reads = 0;
  const request = role => GET(new Request("https://test.invalid/api/mileage?knownRoutes=1&participantId=" + id + "&role=" + role));
  globalThis.testKnownRoutesAccess = async (_request, pid, role, options) => {
    assert.equal(pid, id);
    assert.equal(options, undefined, "practice access must not grant known route access");
    if (!allowed) return { response: Response.json({}, { status: 403 }) };
    assert.ok(["cle", "worker"].includes(role));
    return {
      participant: { id, workspace_id: "workspace", cle_auth_user_id: "cle", cle_email: "cle@example.invalid" },
      worker: { id: "worker" }, db: { from(table) {
        const chain = { select: () => chain, order: () => chain, eq: (col, value) => {
          if (table === "mileage_saved_routes") assert.deepEqual([col, value], ["participant_id", id]);
          return chain;
        }, maybeSingle: async () => ({ data: table === "mileage_participants" ? configured && { enabled: workerMileage }
          : table === "mileage_workers" ? workerProfile && { worker_id: "worker" }
            : cleProfile && { participant_id: id, printed_name: "Test CLE", cle_auth_user_id: "cle", cle_email: "cle@example.invalid", ppl_id: "CLE-1" } }),
        then: resolve => { assert.equal(table, "mileage_saved_routes"); reads++; resolve({ data: [route] }); } };
        return chain;
      } },
    };
  };
  try {
    assert.equal((await request("worker")).status, 403);
    allowed = true;
    assert.equal((await request("admin")).status, 403);
    assert.equal((await request("worker")).status, 403);
    configured = true; workerMileage = true;
    assert.equal((await request("worker")).status, 403);
    assert.equal((await request("cle")).status, 403);
    assert.equal(reads, 0);
    workerProfile = true;
    assert.deepEqual(await (await request("worker")).json(), { routes: [route] });
    cleProfile = true; workerMileage = false;
    assert.deepEqual(await (await request("cle")).json(), { routes: [route] });
    assert.equal((await request("worker")).status, 403);
    assert.equal(reads, 2);
  } finally {
    delete globalThis.testKnownRoutesAccess;
  }
});
