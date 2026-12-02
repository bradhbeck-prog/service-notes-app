import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const source = (await readFile(new URL("../lib/mileage-access.js", import.meta.url), "utf8"))
  .replace('import { createClient } from "@supabase/supabase-js";', "const createClient = () => globalThis.mileageTestDb;")
  .replace('"./mileage-pilot.mjs"', JSON.stringify(new URL("../lib/mileage-pilot.mjs", import.meta.url).href))
  .replace('"./mileage.mjs"', JSON.stringify(new URL("../lib/mileage.mjs", import.meta.url).href));
const { mileageAccess } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
const participantId = "00000000-0000-4000-8000-000000000001";
const workerId = "00000000-0000-4000-8000-000000000002";
const url = "https://test.invalid/api/mileage";
const auth = new Request(url, { headers: { Authorization: "Bearer test" } });
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-only";

function mock(login, data) {
  const calls = [];
  globalThis.mileageTestDb = {
    auth: { getUser: async () => ({ data: { user: { id: login } } }) },
    from(table) {
      const chain = {};
      for (const method of ["select", "eq", "in", "limit"]) chain[method] = (...args) => {
        calls.push([table, method, ...args]); return chain;
      };
      chain.maybeSingle = async () => ({ data: data[table] });
      return chain;
    },
  };
  return calls;
}
test("mileage is off by default and requires a verified login when turned on", async () => {
  delete process.env.DREAMNOTE_MILEAGE_ENABLED;
  assert.equal((await mileageAccess(auth, participantId, "cle")).response.status, 404);
  process.env.DREAMNOTE_MILEAGE_ENABLED = "true";
  assert.equal((await mileageAccess(new Request(url), participantId, "cle")).response.status, 401);
});
test("another CLE cannot open or sign a mileage log", async () => {
  mock("another-cle", { participants: { id: participantId, cle_auth_user_id: "linked-cle" } });
  assert.equal((await mileageAccess(auth, participantId, "cle")).response.status, 403);
  mock("linked-cle", { participants: { id: participantId, cle_auth_user_id: "linked-cle" } });
  assert.equal((await mileageAccess(auth, participantId, "cle")).participant.id, participantId);
});
test("workers must be assigned, and workspace membership is required for admin setup", async () => {
  const calls = mock("worker", { participants: { id: participantId, workspace_id: "workspace" }, workers: { id: workerId } });
  assert.equal((await mileageAccess(auth, participantId, "worker")).response.status, 403);
  assert.equal((await mileageAccess(auth, participantId, "admin")).response.status, 403);
  assert.ok(calls.some(call => JSON.stringify(call) === JSON.stringify(["workspace_memberships", "eq", "workspace_id", "workspace"])));
  assert.ok(calls.some(call => JSON.stringify(call) === JSON.stringify(["worker_participants", "eq", "participant_id", participantId])));
});
test("production mileage is hidden outside the private roster, even with a valid CLE login", async () => {
  const previous = process.env.VERCEL_ENV;
  process.env.VERCEL_ENV = "production";
  try {
    mock("linked-cle", { participants: { id: participantId, cle_auth_user_id: "linked-cle" } });
    assert.equal((await mileageAccess(auth, participantId, "cle")).response.status, 404);
    mock("outsider", { participants: { id: participantId, workspace_id: "workspace" } });
    assert.equal((await mileageAccess(auth, participantId, "admin")).response.status, 403);
    mock("workspace-admin", { participants: { id: participantId, workspace_id: "workspace" }, workspace_memberships: { role: "admin" } });
    assert.equal((await mileageAccess(auth, participantId, "admin")).participant.id, participantId);
    mock("linked-cle", { mileage_pilot_participants: { participant_id: participantId },
      participants: { id: participantId, cle_auth_user_id: "linked-cle" } });
    assert.equal((await mileageAccess(auth, participantId, "cle")).participant.id, participantId);
  } finally {
    if (previous === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previous;
  }
});
