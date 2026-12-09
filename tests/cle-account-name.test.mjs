import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { currentCleName, parseClePrintedName, loadCleAccountName } from "../lib/cle-account-name.mjs";

const participant = {
  id: "00000000-0000-4000-8000-000000000001",
  cle_email: " Taylor@example.invalid ",
  cle_auth_user_id: "00000000-0000-4000-8000-000000000002",
};
const contact = {
  participant_id: participant.id,
  printed_name: "Taylor Fiction",
  cle_email: "taylor@example.invalid",
  cle_auth_user_id: participant.cle_auth_user_id,
};

test("the name belongs to a participant and their current CLE account and email", async () => {
  assert.equal(currentCleName(participant, contact), "Taylor Fiction");
  assert.equal(currentCleName({ ...participant, cle_auth_user_id: "replacement-account" }, contact), "");
  assert.equal(currentCleName({ ...participant, cle_email: "new@example.invalid" }, contact), "");
  assert.equal(currentCleName({ ...participant, id: "another-participant" }, contact), "");
  const scope = [];
  const query = {
    select: () => query, eq: (...args) => { scope.push(args); return query; },
    maybeSingle: async () => ({ data: contact, error: null }),
  };
  const db = { from: table => { assert.equal(table, "participant_cle_contact_names"); return query; } };
  assert.equal((await loadCleAccountName(db, participant)).name, "Taylor Fiction");
  assert.deepEqual(scope, [["participant_id", participant.id]]);
});

test("empty names can clear a saved name, but invalid values are rejected", () => {
  assert.deepEqual(parseClePrintedName("  "), { name: "" });
  assert.deepEqual(parseClePrintedName(" Taylor Fiction "), { name: "Taylor Fiction" });
  assert.equal(parseClePrintedName("Bad\nName"), null);
  assert.equal(parseClePrintedName(null), null);
});

const source = (await readFile(new URL("../app/api/admin/participant-config/route.js", import.meta.url), "utf8"))
  .replace(/^import .*@supabase\/supabase-js";$/m, "const createClient = () => globalThis.cleContactTestDb;")
  .replace(/^import .*save-goal-category-order.js";$/m, "")
  .replace(/from "\.\.\/\.\.\/\.\.\/\.\.\/lib\/([^"]+\.mjs)"/g,
    (_, file) => "from " + JSON.stringify(new URL("../lib/" + file, import.meta.url).href));
const { POST } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
const settings = "https://test.invalid/api/admin/participant-config";
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-only";
function stub(allowed = true) {
  const calls = [];
  globalThis.cleContactTestDb = {
    auth: { getUser: async () => ({ data: { user: { id: "owner" } } }) },
    rpc: async (...args) => { calls.push(args); return { data: true }; },
    from(table) {
      const chain = {};
      for (const method of ["select", "eq", "in", "limit"]) chain[method] = () => chain;
      chain.maybeSingle = async () => ({ data: table === "workspace_memberships"
        ? allowed ? { workspace_id: "test-workspace", role: "owner" } : null
        : participant });
      return chain;
    },
  };
  return calls;
}
const save = overrides => POST(new Request(settings, {
  method: "POST", headers: { Authorization: "Bearer fake" },
  body: JSON.stringify({ action: "save_cle_contact_name", participantId: participant.id,
    cleName: "Taylor Fiction", clePplId: "PA-CLE01", cleAccountId: participant.cle_auth_user_id, cleEmail: participant.cle_email, ...overrides }),
}));

test("only an admin in the participant's workspace can switch on continuous notes", async () => {
  const saveSetting = enabled => save({ action: "set_continuous_notes", enabled });
  stub(false);
  assert.equal((await saveSetting(true)).status, 403);
  stub(true);
  assert.equal((await saveSetting("true")).status, 400);
  const updates = [];
  const scoped = [];
  globalThis.cleContactTestDb.from = table => {
    const chain = {};
    let update;
    chain.eq = (...args) => { if (table === "participants") scoped.push(args); return chain; };
    chain.limit = chain.select = chain.in = () => chain;
    chain.update = values => { assert.equal(table, "participants"); update = values; updates.push(values); return chain; };
    chain.maybeSingle = async () => ({ data: table === "workspace_memberships"
      ? { workspace_id: "test-workspace", role: "owner" } : update || participant });
    return chain;
  };
  assert.equal((await (await saveSetting(true)).json()).enabled, true);
  assert.deepEqual(updates, [{ continuous_notes_enabled: true }]);
  assert.deepEqual(scoped, [
    ["id", participant.id], ["workspace_id", "test-workspace"], ["active", true],
    ["id", participant.id], ["workspace_id", "test-workspace"], ["active", true],
  ]);
});
test("the general admin endpoint saves the name with the current identity, without needing mileage enabled", async () => {
  const called = stub();
  assert.equal((await save()).status, 200);
  assert.deepEqual(called, [["dreamnote_set_cle_mileage_contact", {
    p_participant_id: participant.id, p_workspace_id: "test-workspace",
    p_cle_email: "taylor@example.invalid", p_cle_auth_user_id: participant.cle_auth_user_id, p_name: "Taylor Fiction", p_ppl_id: "PA-CLE01",
  }]]);
  const blocked = stub();
  assert.equal((await save({ cleEmail: "old@example.invalid" })).status, 409);
  assert.equal((await save({ cleAccountId: "replacement-account" })).status, 409);
  assert.equal((await save({ clePplId: "<ID>" })).status, 400);
  assert.equal(blocked.length, 0);
  assert.equal((await save({ cleName: "", clePplId: "" })).status, 200);
  assert.equal(blocked[0][1].p_name, "");
  const denied = stub(false);
  assert.equal((await save()).status, 403);
  assert.equal(denied.length, 0);
});

test("admin goal edits can hide only the standalone mileage option", async () => {
  const original = process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED;
  const goal = { id: "dishes", goalLabel: "Wash dishes", categoryName: "Home skills" };
  const goalUpdates = [];
  const admin = {
    auth: { getUser: async () => ({ data: { user: { id: "owner" } } }) },
    from(table) {
      const chain = {};
      for (const method of ["select", "eq", "in", "limit"]) chain[method] = () => chain;
      chain.maybeSingle = async () => ({ data: {
        workspace_memberships: { workspace_id: "test-workspace", role: "owner" },
        participants: participant,
        participant_goals: { id: goal.id, category_name: goal.categoryName, sort_order: 1 },
      }[table] });
      chain.update = values => { assert.equal(table, "participant_goals"); goalUpdates.push(values); return chain; };
      chain.single = async () => ({ data: { id: goal.id } });
      chain.then = resolve => { assert.equal(table, "participant_services"); resolve({ data: [] }); };
      return chain;
    },
  };
  globalThis.cleContactTestDb = admin;
  const setGoal = fields => POST(new Request(settings, {
    method: "POST", headers: { Authorization: "Bearer fake" },
    body: JSON.stringify({ action: "save_goal", participantId: participant.id, goal: { ...goal, ...fields } }),
  }));
  try {
    process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED = "false";
    assert.equal((await setGoal({ showInWorkerMileage: false })).status, 200);
    assert.ok(!("show_in_worker_mileage" in goalUpdates[0]));
    process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED = "true";
    assert.equal((await setGoal({ showInWorkerMileage: false })).status, 200);
    assert.equal(goalUpdates[1].show_in_worker_mileage, false);
    assert.equal(goalUpdates[1].active, true);
    assert.equal((await setGoal({ showInWorkerMileage: true })).status, 200);
    assert.equal(goalUpdates[2].show_in_worker_mileage, true);
    assert.equal((await setGoal({})).status, 200);
    assert.ok(!("show_in_worker_mileage" in goalUpdates[3]));
  } finally {
    if (original === undefined) delete process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED;
    else process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED = original;
  }
});
