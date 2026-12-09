import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { blocks, ihcs, services } from "./fixtures/continuous-service-blocks.mjs";
const file = new URL("../app/api/worker/submit-note/route.js", import.meta.url);
const source = (await readFile(file, "utf8"))
  .replace('import { createClient } from "@supabase/supabase-js";', "const createClient = () => globalThis.overnightTestDb;")
  .replace("const submittedAt = new Date();", "const submittedAt = new Date(globalThis.overnightTestTime);")
  .replace(/^import .*mileage-email\.js";$/m, 'const mileageReviewWarning = "Check with your CLE."; const notifyMileageReview = async (...args) => { globalThis.reviewNotices?.push(args.slice(1)); return true; };')
  .replace('import { normalizeMileageSignature } from "../../../../lib/mileage-signature.mjs";', 'const normalizeMileageSignature = value => value === "mock-drawn-ink" ? value : null;')
  .replace('"../../../../lib/mileage.mjs"', JSON.stringify(new URL("../lib/mileage.mjs", import.meta.url).href))
  .replace('"../../../../lib/mileage-pilot.mjs"', JSON.stringify(new URL("../lib/mileage-pilot.mjs", import.meta.url).href))
  .replace('"../../../../lib/shift-dates.mjs"', JSON.stringify(new URL("../lib/shift-dates.mjs", import.meta.url).href))
  .replace('"../../../../lib/continuous-service-notes.mjs"', JSON.stringify(new URL("../lib/continuous-service-notes.mjs", import.meta.url).href));
const { POST } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-only";

function mockDb(results) {
  const calls = [];
  globalThis.overnightTestDb = {
    auth: { getUser: async () => ({ data: { user: { id: "worker-login" } } }) },
    rpc(name, args) {
      calls.push(["rpc", name, args]);
      return { single: async () => results.shift() };
    },
    from(table) {
      const chain = {};
      for (const method of ["select", "eq", "lte", "or", "in", "insert", "update", "delete"]) {
        chain[method] = (...args) => { calls.push([table, method, ...args]); return chain; };
      }
      chain.maybeSingle = chain.single = async () => results.shift();
      chain.then = (resolve, reject) => Promise.resolve(results.shift()).then(resolve, reject);
      return chain;
    },
  };
  return calls;
}
const setup = () => ["worker", "assignment", "participant", "service"].map(id => ({ data: { id } }));
globalThis.overnightTestTime = "2026-11-14T17:00:00Z";
function submit(overrides = {}) {
  return POST(new Request("https://test.invalid/api/worker/submit-note", {
    method: "POST", headers: { Authorization: "Bearer test" },
    body: JSON.stringify({
      participantId: "participant", shiftDate: "2026-11-13", shiftEndDate: "2026-11-14",
      timeIn: "21:00", timeOut: "06:00", service: "Companion", location: "home",
      noteText: "Fictional note.", signatureAttested: true, typedSignature: "Test Worker", ...overrides,
    }),
  }));
}
test("persists overnight dates and records completion on the server", async () => {
  const calls = mockDb([...setup(), { data: [] }, { data: { id: "note" } }, {},
    { data: { id: "note", date_completed: "2026-11-14", signed_at: "2026-11-14T11:00:00Z" } }]);
  assert.equal((await submit({ dateCompleted: "2001-01-01" })).status, 201);
  const values = calls.find(([table, method]) => table === "service_notes" && method === "insert")[2];
  assert.equal(values.shift_end_date, "2026-11-14");
  assert.equal(values.status, "draft");
  const finalized = calls.find(([table, method]) => table === "service_notes" && method === "update")[2];
  assert.equal(finalized.status, "submitted");
  assert.equal(finalized.date_completed, "2026-11-14");
  assert.equal(finalized.late_submission_reason, null);
  assert.notEqual(finalized.date_completed, "2001-01-01");
  assert.ok(finalized.signed_at);
});
test("an overnight submission rejects an overlap on the end date before saving", async () => {
  const calls = mockDb([...setup(), { data: [{ shift_date: "2026-11-14", shift_end_date: null,
    time_in: "05:30:00", time_out: "07:30:00" }] }]);
  assert.equal((await submit()).status, 409);
  assert.ok(calls.some(([table, method, field, value]) =>
    table === "service_notes" && method === "lte" && field === "shift_date" && value === "2026-11-14"));
  assert.ok(!calls.some(([, method]) => method === "insert"));
});
test("a required prompt level must still be filled in", async () => {
  const calls = mockDb([...setup(), { data: [] }, { data: [{ id: "goal", goal_label: "Evening routine", requires_prompt_level: true }] }]);
  assert.equal((await submit({ selectedGoals: ["goal"] })).status, 400);
  assert.ok(!calls.some(([, method]) => method === "insert"));
});

test("an 11:59 p.m. shift ending yesterday requires a nonblank reason before any write", async () => {
  globalThis.overnightTestTime = "2026-11-14T05:02:00Z";
  const calls = mockDb([...setup(), { data: [] }]);
  const response = await submit({ shiftEndDate: "2026-11-13", timeOut: "23:59", lateSubmissionReason: "   " });
  assert.equal(response.status, 422);
  assert.equal((await response.json()).code, "LATE_SUBMISSION_REASON_REQUIRED");
  assert.ok(!calls.some(([, method]) => ["insert", "update", "delete"].includes(method)));
});

test("a late signed note stores the trimmed reason separately from its narrative", async () => {
  globalThis.overnightTestTime = "2026-11-15T05:01:00Z";
  const calls = mockDb([...setup(), { data: [] }, { data: { id: "note" } }, {},
    { data: { id: "note", date_completed: "2026-11-15", signed_at: "2026-11-15T05:01:00Z" } }]);
  assert.equal((await submit({ lateSubmissionReason: "  Internet service was down.  " })).status, 201);
  assert.equal(calls.find(([, method]) => method === "insert")[2].narrative, "Fictional note.");
  assert.equal(calls.find(([, method]) => method === "update")[2].late_submission_reason, "Internet service was down.");
});

test("a submission after UTC midnight but before Eastern midnight does not need a reason", async () => {
  globalThis.overnightTestTime = "2026-11-14T04:59:00Z";
  const calls = mockDb([...setup(), { data: [] }, { data: { id: "note" } }, {},
    { data: { id: "note", date_completed: "2026-11-13", signed_at: "2026-11-14T04:59:00Z" } }]);
  assert.equal((await submit({ shiftEndDate: "2026-11-13", timeOut: "23:58" })).status, 201);
  assert.equal(calls.find(([, method]) => method === "update")[2].late_submission_reason, null);
});

const mileageInput = {
  shiftDate: "2026-11-14", shiftEndDate: "2026-11-14", timeIn: "09:00", timeOut: "14:00",
  service: "Day Respite", selectedGoals: ["goal"], signatureMode: "draw", drawnSignature: "mock-drawn-ink",
  mileage: { attested: true, trips: [{ origin: "1 Example Rd", destination: "2 Example Ave", goalId: "goal", distance: "5.6" }] },
};
test("mileage goes through one atomic finalize call using verified goals and rounded down miles", async () => {
  process.env.DREAMNOTE_MILEAGE_ENABLED = "true";
  globalThis.overnightTestTime = "2026-11-14T20:00:00Z";
  const calls = mockDb([...setup(), { data: [] }, { data: [{ id: "goal", goal_label: "Community participation" }] },
    { data: { enabled: true } }, { data: { worker_id: "worker" } }, { data: { id: "note" } }, {}, {},
    { data: { id: "note", date_completed: "2026-11-14", signed_at: "2026-11-14T20:00:00Z" } }]);
  assert.equal((await submit(mileageInput)).status, 201);
  assert.deepEqual(calls.find(([kind]) => kind === "rpc")[2].p_trips,
    [{ origin: "1 Example Rd", destination: "2 Example Ave", goalId: "goal", purpose: "Community participation", miles: 5, reportedDistance: "5.6" }]);
  assert.ok(!calls.some(([kind, method]) => kind === "service_notes" && method === "update"));
});
test("mileage rejects a typed signature and overnight trips without saving", async () => {
  for (const change of [{ signatureMode: "typed" }, { shiftEndDate: "2026-11-15" }, { service: "Companion" }]) {
    const calls = mockDb([...setup(), { data: [] }, { data: [{ id: "goal", goal_label: "Community participation" }] }]);
    assert.equal((await submit({ ...mileageInput, ...change })).status, 400);
    assert.ok(!calls.some(([kind, method]) => kind === "rpc" || method === "insert"));
  }
});

const mixedSetup = (enabled = true) => [
  { data: { id: "worker" } }, { data: { id: "assignment" } },
  { data: { id: "participant", continuous_notes_enabled: enabled } }, { data: services },
];
test("combined note stores the full schedule, deduped goals, and one signed narrative", async () => {
  globalThis.overnightTestTime = "2026-11-14T20:00:00Z";
  const goals = [
    { id: "home", applicable_service_ids: ["ihcs"] },
    { id: "night", participant_service_id: "companion", requires_detail: true },
    { id: "shared", applicable_service_ids: ["ihcs", "companion"] },
  ];
  const calls = mockDb([...mixedSetup(), { data: [] }, { data: goals }, { data: { id: "note" } }, {}, {},
    { data: { id: "note" } }]);
  const response = await submit({ serviceSegments: blocks, shiftDate: "1900-01-01", timeOut: "21:01", location: "home",
    selectedGoals: ["home", "night", "shared", "shared"], goalDetails: { night: "One verbal reminder." } });
  assert.equal(response.status, 201);
  const note = calls.find(([table, method]) => table === "service_notes" && method === "insert")[2];
  assert.deepEqual(note.service_segments, blocks);
  assert.deepEqual([note.shift_date, note.time_in, note.shift_end_date, note.time_out, note.service, note.location],
    ["2026-11-13", "21:00", "2026-11-14", "09:00", ihcs, "community"]);
  assert.deepEqual(note.goals, ["home", "night", "shared"]);
  assert.equal(note.narrative, "Fictional note.");
  assert.equal(calls.find(([table, method]) => table === "service_notes" && method === "update")[2].late_submission_reason, null);
});

test("submission rejects opt-out, an invalid break, mileage, and unavailable or unanswered goals", async () => {
  for (const [results, input, status, reason] of [
    [mixedSetup(false), {}, 403, /not enabled/],
    [mixedSetup(), { serviceSegments: [blocks[0], { ...blocks[1], startTime: "23:10" }] }, 400, /break/],
    [[...mixedSetup(), { data: [] }, { data: [{ id: "goal", applicable_service_ids: ["other"] }] }],
      { selectedGoals: ["goal"] }, 400, /not available/],
    [[...mixedSetup(), { data: [] }, { data: [{ id: "goal", participant_service_id: "companion", requires_detail: true }] }],
      { selectedGoals: ["goal"] }, 400, /required response/],
  ]) {
    const calls = mockDb(results);
    const response = await submit({ serviceSegments: blocks, ...input });
    assert.equal(response.status, status);
    assert.match((await response.json()).error, reason);
    assert.ok(!calls.some(([, method]) => ["insert", "update"].includes(method)));
  }
});

test("mixed overnight mileage attaches one batch with each verified day", async () => {
  process.env.DREAMNOTE_MILEAGE_ENABLED = "true";
  globalThis.overnightTestTime = "2026-11-14T20:00:00Z";
  const goal = { id: "goal", goal_label: "Community participation", participant_service_id: "ihcs" };
  const ready = [...mixedSetup(), { data: [] }, { data: [goal] }];
  const calls = mockDb([...ready, { data: { enabled: true } }, { data: { worker_id: "worker" } },
    { data: { id: "note" } }, {}, {}, { data: { id: "note" } }]);
  const drive = mileageInput.mileage.trips[0];
  const payload = { ...mileageInput, serviceSegments: blocks };
  const mileage = { attested: true, trips: ["2026-11-13", "2026-11-14"].map(serviceDate => ({ ...drive, serviceDate })) };
  globalThis.reviewNotices = [];
  assert.equal((await submit({ ...payload, mileage })).status, 201);
  assert.deepEqual(globalThis.reviewNotices, [["participant", "note"]]);
  assert.equal(calls.filter(([kind]) => kind === "rpc").length, 1);
  assert.deepEqual(calls.find(([kind]) => kind === "rpc")[2].p_trips.map(trip => trip.serviceDate), ["2026-11-13", "2026-11-14"]);
  for (const trips of [[drive], [{ ...drive, serviceDate: "2026-11-12" }]]) {
    const rejected = mockDb([...ready]);
    const result = await submit({ ...payload, mileage: { attested: true, trips } });
    assert.equal(result.status, 400);
    assert.match((await result.json()).error, /choose the date/i);
    assert.ok(!rejected.some(([table, method]) => table === "rpc" || method === "insert"));
  }
  assert.equal(globalThis.reviewNotices.length, 1);
  delete globalThis.reviewNotices;
});

test("combined notes reject overlaps across midnight and use the final end date for lateness", async () => {
  globalThis.overnightTestTime = "2026-11-15T05:00:00Z";
  mockDb([...mixedSetup(), { data: [{ shift_date: "2026-11-14", time_in: "06:00", time_out: "09:00" }] }]);
  assert.equal((await submit({ serviceSegments: blocks })).status, 409);
  mockDb([...mixedSetup(), { data: [] }]);
  const late = await submit({ serviceSegments: blocks });
  assert.equal(late.status, 422);
  assert.equal((await late.json()).code, "LATE_SUBMISSION_REASON_REQUIRED");
});
