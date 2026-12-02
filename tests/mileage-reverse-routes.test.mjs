import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = (await readFile(new URL("../app/api/mileage/route.js", import.meta.url), "utf8"))
  .replace(/^import .*mileage-access\.js";$/m, [
    "const mileageAccess = async (_request, _id, role) => globalThis.reverseMileageTest(role);",
    "const json = (body, status) => Response.json(body, { status });",
  ].join("\n"))
  .replace(/^import .*mileage-email\.js";$/m, "")
  .replace(/from "\.\.\/\.\.\/\.\.\/lib\/([^"]+\.mjs)"/g,
    (_, path) => "from " + JSON.stringify(new URL("../lib/" + path, import.meta.url).href));
const { POST } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));

const participant = { id: "fictional-participant" };
const user = { id: "fictional-user" };
const worker = { id: "fictional-worker" };
const cvs = "100 Fiction Road, Springfield, PA";
const walmart = "200 Fiction Avenue, Springfield, PA";
const saved = (address, distance, matches = true) => ({ destination: address, distance, matches_destination: matches, saved: true, label: "Common route" });
const send = (role, origin, destination) => POST(new Request("https://test.invalid/api/mileage", {
  method: "POST", body: JSON.stringify({ action: role === "worker" ? "suggestions" : "cle-suggestions",
    participantId: participant.id, origin, destination }),
}));

test("worker and CLE mileage can use one saved trip in both directions without crossing access scopes", async () => {
  try {
    for (const role of ["worker", "cle"]) {
      const calls = [];
      let existing = [];
      let reverse = { data: [saved(walmart, "5.5")] };
      globalThis.reverseMileageTest = desiredRole => {
        assert.equal(desiredRole, role);
        return { participant, user, worker, db: { rpc: async (name, args) => {
          assert.equal(name, role === "worker" ? "dreamnote_mileage_route_suggestions" : "dreamnote_cle_mileage_route_suggestions");
          assert.equal(args.p_participant_id, participant.id);
          assert.equal(args.p_user_id, user.id);
          assert.equal(args.p_worker_id, role === "worker" ? worker.id : undefined);
          calls.push([args.p_origin, args.p_destination]);
          return args.p_origin === cvs ? reverse : { data: existing };
        } } };
      };
      const result = await send(role, walmart, cvs);
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), { recent: [], saved: [], match: null, returnDistance: "5.5" });
      assert.deepEqual(calls.splice(0), [[walmart, cvs], [cvs, walmart]]);

      existing = [saved(cvs, "7")];
      const direct = await (await send(role, walmart, cvs)).json();
      assert.equal(direct.match.distance, "7");
      assert.equal(direct.returnDistance, null);
      assert.deepEqual(calls.splice(0), [[walmart, cvs]], "an exact direction wins without a reverse lookup");

      existing = [];
      reverse = { data: [saved("A different address", "9", false)] };
      assert.equal((await (await send(role, walmart, cvs)).json()).returnDistance, null);
      reverse = { error: { message: "Lookup failed" } };
      const nonBlocking = await send(role, walmart, cvs);
      assert.equal(nonBlocking.status, 200);
      assert.equal((await nonBlocking.json()).returnDistance, null);

      calls.length = 0;
      await send(role, walmart, "");
      await send(role, walmart, walmart.toUpperCase());
      assert.equal(calls.length, 2, "an empty destination or a same-address trip does not ask for reverse miles");
    }
  } finally {
    delete globalThis.reverseMileageTest;
  }
});
