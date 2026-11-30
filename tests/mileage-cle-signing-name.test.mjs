import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const source = (await readFile(new URL("../app/api/mileage/route.js", import.meta.url), "utf8"))
  .replace(/^import .*mileage-access.js";$/m, `const mileageAccess = (...args) => globalThis.nameTestAccess(...args);
    const json = (body, status = 200) => Response.json(body, { status });`)
  .replace('"../../../lib/mileage.mjs"', JSON.stringify(new URL("../lib/mileage.mjs", import.meta.url).href))
  .replace(/^import .*mileage-signature.mjs";$/m, "")
  .replace(/^import .*mileage-pdf.mjs";$/m, "")
  .replace(/^import .*mileage-email.js";$/m, "const mileagePplEmailEnabled = () => false;");
const { GET, POST } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
const app = "https://test.invalid/api/mileage";
const participantId = "00000000-0000-4000-8000-000000000001";
const firstCle = "00000000-0000-4000-8000-000000000002";
const nextCle = "00000000-0000-4000-8000-000000000003";
function setup({ current = firstCle, role: allowed = "admin" } = {}) {
  const calls = [];
  const db = { from(table) {
    const filters = {};
    const chain = {
      select: () => chain, eq: (key, value) => { filters[key] = value; return chain; },
      order: () => chain, not: () => chain, is: () => chain, limit: () => chain,
      update(values) { calls.push({ table, values, filters }); return chain; },
      maybeSingle: async () => ({ data: table !== "mileage_participants" || (filters.cle_signer_user_id && filters.cle_signer_user_id !== firstCle)
        ? null : { participant_id: participantId, cle_printed_name: "Taylor Fiction", enabled: true } }),
      then(resolve) { resolve({ data: [] }); },
    };
    return chain;
  } };
  globalThis.nameTestAccess = async (_request, id, role) => allowed === role && id === participantId
    ? { db, user: { id: current }, participant: { cle_auth_user_id: current } }
    : { response: Response.json({ error: "Access denied" }, { status: 403 }) };
  return calls;
}
const write = (id, name) => POST(new Request(app, { method: "POST",
  body: JSON.stringify({ action: "cle-signing-name", participantId, cleAccountId: id, name }),
}));
const read = role => GET(new Request(`${app}?participantId=${participantId}&role=${role}`));
test("admin attaches the printed name to the linked CLE and an outdated setup form cannot replace it", async () => {
  const calls = setup();
  assert.equal((await write(firstCle, " Taylor Fiction ")).status, 200);
  assert.deepEqual(calls[0].values, { cle_printed_name: "Taylor Fiction", cle_signer_user_id: firstCle });
  assert.equal(calls[0].filters.participant_id, participantId);
  const stale = setup({ current: nextCle });
  assert.equal((await write(firstCle, "Taylor Fiction")).status, 409);
  assert.equal(stale.length, 0);
});
test("the matching CLE sees the default; the replacement CLE does not inherit it or set an admin default", async () => {
  setup({ role: "cle" });
  assert.equal((await (await read("cle")).json()).cleSigningName, "Taylor Fiction");
  setup({ role: "cle", current: nextCle });
  assert.equal((await (await read("cle")).json()).cleSigningName, "");
  assert.equal((await write(nextCle, "Another Signer")).status, 403);
});
test("an administrator can clear the default, without editing old logs", async () => {
  const calls = setup();
  assert.equal((await write(firstCle, "")).status, 200);
  assert.deepEqual(calls, [{ table: "mileage_participants", values: { cle_printed_name: null, cle_signer_user_id: null }, filters: { participant_id: participantId } }]);
});
