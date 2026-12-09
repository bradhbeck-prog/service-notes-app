import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const [participant, workspace, coordinator, claim, stranger] = [1,2,3,4,5].map(id);
const source = (await readFile(new URL("../app/api/sc/mileage/route.js", import.meta.url), "utf8"))
  .replace(/^import .*@supabase\/supabase-js";$/m, "const createClient = () => globalThis.coordinatorMileageDb;")
  .replace(/from "\.\.\/\.\.\/\.\.\/\.\.\/lib\/([^"]+\.mjs)"/g,
    (_, file) => "from " + JSON.stringify(new URL("../lib/" + file, import.meta.url).href));
const { GET } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));

test("coordinator mileage access is active, assigned, explicit and checked independently on every PDF", async () => {
  const original = { NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY };
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "fixture";
  const get = (query = "", signedIn = true) => GET(new Request("https://test.invalid/api/sc/mileage?participantId=" + participant + query,
    { headers: signedIn ? { Authorization: "Bearer fixture" } : {} }));
  let active = true, permission = true, assigned = true, accessWorkspace = workspace, signed = true;
  const rows = () => ({
    support_coordinators: [{ id: coordinator, workspace_id: workspace, auth_user_id: id(9), active }],
    support_coordinator_participants: assigned ? [{ support_coordinator_id: coordinator, participant_id: participant, can_view_mileage: permission }] : [],
    participants: [{ id: participant, active: true, name: "Test Sample", workspace_id: accessWorkspace }],
    mileage_signed_history: [
      { note_id: claim, participant_id: participant, source: "worker-standalone", cle_signed_at: signed ? "done" : null },
      { note_id: stranger, participant_id: stranger, source: "worker", cle_signed_at: "done" },
    ],
    mileage_worker_claims: [{ id: claim, participant_id: participant, cle_signed_at: signed ? "done" : null,
      signed_pdf: Buffer.from("%PDF-test").toString("base64"), service_date: "2026-11-03" }],
  });
  globalThis.coordinatorMileageDb = { auth: { getUser: async () => ({ data: { user: { id: id(9) } } }) },
    from(table) {
      let data = rows()[table];
      assert.ok(data, table);
      const query = {
        select: () => query, order: () => query, eq: (key, value) => { data = data.filter(row => row[key] === value); return query; },
        in: (key, values) => { data = data.filter(row => values.includes(row[key])); return query; },
        not: (key, operator, value) => { assert.equal(operator, "is"); data = data.filter(row => row[key] !== value); return query; },
        range: async (from, to) => ({ data: data.slice(from, to + 1) }), maybeSingle: async () => ({ data: data[0] }),
      };
      return query;
    } };
  try {
    assert.equal((await get("", false)).status, 401);
    assert.deepEqual((await (await get()).json()).logs.map(log => log.note_id), [claim]);
    const pdf = "&pdf=" + claim + "&source=worker-standalone";
    assert.equal((await get(pdf)).headers.get("Content-Type"), "application/pdf");
    signed = false;
    assert.equal((await get(pdf)).status, 404);
    assert.deepEqual((await (await get()).json()).logs, []);
    signed = true; permission = false;
    assert.equal((await get(pdf)).status, 403);
    permission = true; assigned = false;
    assert.equal((await get()).status, 403);
    assigned = true; accessWorkspace = stranger;
    assert.equal((await get()).status, 403);
    accessWorkspace = workspace; active = false;
    assert.equal((await get()).status, 403);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    delete globalThis.coordinatorMileageDb;
  }
});
