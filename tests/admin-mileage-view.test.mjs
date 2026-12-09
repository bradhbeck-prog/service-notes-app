import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const [participant, workspace, worker, cle, matchedGoal, hiddenGoal, foreignGoal] = [1,2,3,4,5,6,7].map(id);
const urls = path => JSON.stringify(new URL("../lib/" + path, import.meta.url).href);
const imports = text => text.replace(/from "(?:\.\.\/)+lib\/([^"]+\.mjs)"/g, (_, file) => "from " + urls(file));
const loadRoute = async (path, rewrite) => {
  const source = imports(rewrite(await readFile(new URL("../" + path, import.meta.url), "utf8")));
  return import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
};
const state = { role: "admin", assigned: true, pilot: true, called: [], eligible: true };
const data = {
  workers: [{ id: worker, name: "Sample Worker", active: true }],
  mileage_participants: [{ participant_id: participant, enabled: true, home_address: "1 Testing Road", ppl_auto_send: false }],
  mileage_workers: [{ workspace_id: workspace, worker_id: worker }],
  participant_goals: [
    { id: matchedGoal, participant_id: participant, active: true, show_in_worker_mileage: true, goal_label: "Community outing" },
    { id: hiddenGoal, participant_id: participant, active: true, show_in_worker_mileage: false, goal_label: "Household goal" },
    { id: foreignGoal, participant_id: id(12), active: true, show_in_worker_mileage: true, goal_label: "Other participant" },
  ],
  mileage_saved_routes: [{ id: id(11), participant_id: participant, origin: "Test start", destination: "Test store", distance: "2", label: "Practice outing" }],
  mileage_logs: [], mileage_worker_claims: [], mileage_signed_history: [],
};
const db = { from(table) {
  assert.ok(table in data, "Unexpected read: " + table);
  state.called.push(table);
  let result = data[table];
  let fieldList;
  const emit = () => result.map(row => fieldList ? Object.fromEntries(fieldList.map(key => [key, row[key]])) : row);
  const select = {
    select: fields => { fieldList = fields.split(","); return select; },
    eq: (key, value) => { result = result.filter(row => row[key] === value); return select; },
    is: (key, value) => { result = result.filter(row => row[key] === value); return select; },
    or: () => select, order: () => select, limit: () => select, range: () => select,
    maybeSingle: async () => ({ data: emit()[0] }),
    then: resolve => resolve({ data: emit() }),
  };
  return select;
}, rpc() { assert.fail("A read-only view must not call an RPC"); } };
const ctx = { db, participant: { id: participant, workspace_id: workspace, cle_auth_user_id: cle }, user: { id: cle } };
globalThis.mileageViewFixture = { state, ctx };

test("View as requires workspace administrator access and an assigned worker; no private route data or write endpoints", async () => {
  const { GET, POST } = await loadRoute("app/api/admin/mileage-view/route.js", source => source
    .replace(/^import .*mileage-access\.js";$/m, `const json = (body, status) => Response.json(body, { status });
      const { state, ctx } = globalThis.mileageViewFixture;
      const mileageAccess = (_r, id, role) => {
        if (role !== "admin" || id !== ctx.participant.id || state.role !== "admin") return { response: json({}, 403) };
        return ctx;
      };
      const mileageAssigned = () => state.assigned;`)
    .replace(/^import .*mileage-pilot\.mjs";$/m, "const mileagePilotAllows = () => state.pilot;")
    .replace(/^import .*cle-account-name\.mjs";$/m, 'const loadCleAccountName = () => ({ name: "Test CLE", pplId: "fixture" });'));
  const request = (way, participantId = participant) => new Request(`https://test.invalid/?participantId=${participantId}&view=${way}&workerId=${worker}`);
  assert.equal(POST, undefined);
  state.role = "cle";
  assert.equal((await GET(request("worker"))).status, 403);
  state.role = "admin"; state.assigned = false;
  assert.equal((await GET(request("worker"))).status, 403);
  state.assigned = true; state.pilot = false;
  assert.deepEqual(await (await GET(request("worker"))).json(), { ready: false });
  state.pilot = true;
  assert.equal((await GET(request("worker", id(12)))).status, 403);
  const result = await (await GET(request("worker"))).json();
  assert.equal(result.workerName, "Sample Worker");
  assert.deepEqual(result.settings.goals.map(goal => goal.id), [matchedGoal]);
  assert.deepEqual(result.settings.routes, []);
  assert.equal(result.settings.previewRoutes.length, 1);
  const cleView = await (await GET(request("cle"))).json();
  assert.deepEqual(cleView.standalone.goals.map(goal => goal.id), [matchedGoal]);
  assert.equal(state.called.includes("mileage_worker_saved_routes"), false);
});

test("the live CLE's own form shows only enabled goals and rejects a hidden goal before saving", async () => {
  const { GET, POST } = await loadRoute("app/api/mileage/route.js", source => source
    .replace(/^import .*mileage-access\.js";$/m, 'const mileageAccess = () => globalThis.mileageViewFixture.ctx; const json = (body, status) => Response.json(body, { status });')
    .replace(/^import .*mileage-email\.js";$/m, 'const mileagePplEmailEnabled = () => false;')
    .replace(/^import .*mileage-signature\.mjs";$/m, 'const normalizeMileageSignature = () => "testing";')
    .replace(/^import .*cle-account-name\.mjs";$/m, 'const loadCleAccountName = () => ({ name: "Test CLE", pplId: "fixture" });'));
  const req = "https://test.invalid/?role=cle&participantId=" + participant;
  const loaded = await (await GET(new Request(req))).json();
  assert.deepEqual(loaded.standalone.goals.map(goal => goal.id), [matchedGoal]);
  const result = await POST(new Request(req, { method: "POST", body: JSON.stringify({
    action: "cle-submit", participantId: participant, claimId: id(21), serviceDate: "2026-11-01", attested: true,
    trips: [{ origin: "1 Test St", destination: "2 Test Ave", goalId: hiddenGoal, distance: "3" }],
  }) }));
  assert.equal(result.status, 400);
  assert.match((await result.json()).error, /goal/i);
});
