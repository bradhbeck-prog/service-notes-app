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

test("shared routes reach only assigned, enrolled workers and the linked CLE, without PPL data", async () => {
  const source = (await readFile(new URL("../app/api/mileage/route.js", import.meta.url), "utf8"))
    .replace(/^import .*mileage-access\.js";$/m,
      "const mileageAccess = (...args) => globalThis.testKnownRoutesAccess(...args); const json = (body, status) => Response.json(body, { status });")
    .replace(/^import .*mileage-email\.js";$/m, "")
    .replace(/from "\.\.\/\.\.\/\.\.\/lib\/([^"]+\.mjs)"/g,
      (_, file) => "from " + JSON.stringify(new URL("../lib/" + file, import.meta.url).href));
  const { GET } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
  const id = "participant-fixture";
  let allowed = false, configured = false, workerMileage = false, workerProfile = false, reads = 0;
  const original = process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED;
  const privateRoute = { ...route, id: "old-private" };
  let activeWorker = "worker";
  const request = role => GET(new Request("https://test.invalid/api/mileage?knownRoutes=1&participantId=" + id + "&role=" + role));
  globalThis.testKnownRoutesAccess = async (_request, pid, role, options) => {
    assert.equal(pid, id);
    assert.equal(options, undefined, "practice access must not grant known route access");
    if (!allowed) return { response: Response.json({}, { status: 403 }) };
    assert.ok(["cle", "worker"].includes(role));
    return {
      participant: { id, workspace_id: "workspace", cle_auth_user_id: "cle", cle_email: "cle@example.invalid" },
      worker: { id: activeWorker }, db: { from(table) {
        const chain = { select: () => chain, order: () => chain, eq: (col, value) => {
          if (table === "mileage_saved_routes") assert.deepEqual([col, value], ["participant_id", id]);
          return chain;
        }, maybeSingle: async () => ({ data: table === "mileage_participants" ? configured && { enabled: workerMileage }
          : table === "mileage_workers" ? workerProfile && { worker_id: "worker" } : null }),
        then: resolve => {
          if (table === "mileage_worker_saved_routes") return resolve({ data: activeWorker === "worker" ? [privateRoute] : [] });
          assert.equal(table, "mileage_saved_routes"); reads++; resolve({ data: [route] });
        } };
        return chain;
      } },
    };
  };
  try {
    process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED = "true";
    assert.equal((await request("worker")).status, 403);
    allowed = true;
    assert.equal((await request("admin")).status, 403);
    assert.equal((await request("worker")).status, 403);
    configured = true; workerMileage = true;
    assert.equal((await request("worker")).status, 403);
    assert.equal(reads, 0);
    workerProfile = true;
    const shared = { ...route, shared: true };
    assert.deepEqual(await (await request("worker")).json(), { routes: [{ ...privateRoute, personal: true }, shared] });
    activeWorker = "other-worker";
    assert.deepEqual(await (await request("worker")).json(), { routes: [shared] });
    workerMileage = false;
    assert.deepEqual(await (await request("cle")).json(), { routes: [shared] });
    assert.equal((await request("worker")).status, 403);
    assert.equal(reads, 3);
  } finally {
    if (original === undefined) delete process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED;
    else process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED = original;
    delete globalThis.testKnownRoutesAccess;
  }
});
