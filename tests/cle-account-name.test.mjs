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
  .replace('"../../../../lib/cle-account-name.mjs"', JSON.stringify(new URL("../lib/cle-account-name.mjs", import.meta.url).href));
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
