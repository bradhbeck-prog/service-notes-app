import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { PDFDocument, PDFName, PDFPage, PDFRawStream, decodePDFRawStream } from "pdf-lib";
import { deflateSync, crc32 } from "node:zlib";
import { applyRememberedDistance, reverseTripDistance, isPastMileageWindow, mileageService, noteMileageDates, normalizeDraftTrips, validateTrips, wholeMiles } from "../lib/mileage.mjs";
import { blocks, ihcs } from "./fixtures/continuous-service-blocks.mjs";
import { normalizeMileageSignature, validMileageSignature } from "../lib/mileage-signature.mjs";
import { mileagePdf } from "../lib/mileage-pdf.mjs";
import { prepareCleMileagePdf, prepareWorkerMileagePdf, verifyMileageDelivery } from "../lib/mileage-delivery-proof.mjs";

function signature(blank = false, flip = false, metadata = false) {
  const w = 240, h = 45;
  const pixels = new Uint8Array(w * h * 4);
  if (!blank) for (let x = 8; x < w - 8; x++) {
    const y = Math.round(20 + 10 * Math.sin(x / (flip ? 5 : 9)) * Math.sin(x / 20));
    for (let i = 0; i < 3; i++) pixels[((y + i) * w + x) * 4 + 3] = 255;
  }
  function chunk(name, data) {
    const bytes = Buffer.alloc(data.length + 12);
    bytes.writeUInt32BE(data.length);
    bytes.write(name, 4);
    bytes.set(data, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = 6;
  const scanlines = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) scanlines.set(pixels.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  return "data:image/png;base64," + Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    ...(metadata ? [chunk("iCCP", Buffer.from("discard this color profile")), chunk("eXIf", Buffer.from("discard this metadata"))] : []),
    chunk("IDAT", deflateSync(scanlines)), chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}
const id = "11111111-1111-4111-8111-111111111111";
const goals = [{ id, goal_label: "Practice comparing prices and completing purchases independently" }];
const trip = { origin: "123 Example Road, Springfield, PA 19064", destination: "456 Example Avenue, Springfield, PA 19064", goalId: id, distance: "5.6" };
test("one-way mileage uses only eligible services, floors each leg, and preserves selected goal text", () => {
  assert.equal(mileageService("Companion"), false);
  assert.equal(mileageService("15-Minute Respite"), true);
  for (const [value, result] of [["5.6", 5], ["5.5", 5], ["0.7", 0], ["0", null], ["-1", null], ["1e2", null]]) {
    assert.equal(wholeMiles(value), result);
  }
  assert.deepEqual(validateTrips([trip, { ...trip, distance: "0.9" }], goals).trips.map(t => [t.miles, t.purpose]),
    [[5, goals[0].goal_label], [0, goals[0].goal_label]]);
  assert.match(validateTrips([trip], []).error, /choose an ISP goal/i);
  assert.match(validateTrips(Array(9).fill(trip), goals).error, /eight/);
  assert.match(validateTrips([{ ...trip, origin: trip.destination }], goals).error, /different/);
  assert.deepEqual(normalizeDraftTrips([{ ...trip, foreign: "not retained" }]), [trip]);
});
test("the signature validator rejects blank pads, arbitrary strings and malformed or oversized images", () => {
  assert.equal(validMileageSignature(signature()), true);
  assert.equal(validMileageSignature(signature(true)), false);
  assert.equal(validMileageSignature("Typed Name"), false);
  assert.equal(validMileageSignature("data:image/png;base64," + "A".repeat(310000)), false);
  assert.equal(validMileageSignature(signature().slice(0, -16)), false);
});
test("browser color profiles and metadata do not prevent signing or get saved into the PDF image", () => {
  assert.equal(normalizeMileageSignature(signature(false, false, true)), signature());
  assert.equal(normalizeMileageSignature(signature(true, false, true)), null);
});
test("remembered miles fill only a matching route and never overwrite a worker edit", () => {
  const row = { ...trip, origin: " 123 EXAMPLE   Road, Springfield, PA 19064 ", distance: "" };
  const match = { originKey: trip.origin.toLowerCase(), destinationKey: trip.destination.toLowerCase(), distance: "0.7" };
  assert.equal(applyRememberedDistance(row, match).distance, "0.7");
  assert.equal(applyRememberedDistance({ ...row, distance: "3" }, match).distance, "3");
  assert.equal(applyRememberedDistance({ ...row, distanceEdited: true }, match).distance, "");
  assert.equal(applyRememberedDistance(row, { ...match, destinationKey: "another stop" }).distance, "");
  assert.equal(applyRememberedDistance({ ...row, origin: row.destination }, match).distance, "");
});
test("mileage warning starts on day 121 using Pennsylvania's calendar", () => {
  assert.equal(isPastMileageWindow("2026-08-01", new Date("2026-11-30T04:59:00Z")), false);
  assert.equal(isPastMileageWindow("2026-08-01", new Date("2026-11-30T05:00:00Z")), true);
  assert.equal(isPastMileageWindow("2026-09-31", new Date("2027-11-30T05:00:00Z")), false);
});
test("any exact reverse leg can reuse earlier miles without guessing a different address", () => {
  const places = [trip, { ...trip, distance: "5" }];
  const returning = { origin: trip.destination.toUpperCase(), destination: "  123 Example   Road, Springfield, PA 19064 " };
  assert.equal(reverseTripDistance(returning, places), "5");
  assert.equal(reverseTripDistance({ ...returning, destination: "Another stop" }, places), null);
  assert.equal(reverseTripDistance({ ...returning, origin: "Another pharmacy" }, places), null);
  assert.equal(reverseTripDistance(returning, [{ ...trip, distance: "" }]), null);
  assert.equal(reverseTripDistance({ origin: trip.origin, destination: trip.origin }, places), null);
});
test("the approved October form includes all three pages, all eight trips and both signatures", async () => {
  const log = {
    worker_identity: { first_name: "Jamie", last_name: "Example", ppl_id: "W00001" },
    participant_identity: { first_name: "Jordan", last_name: "Example", ppl_id: "P00002" },
    service_date: "2026-11-29", worker_signed_at: "2026-11-30T02:30:00Z",
    worker_signature: signature(), cle_signature: signature(false, true),
    cle_name: "Taylor Example", cle_signed_at: "2026-11-30T18:30:00Z",
    trips: validateTrips(Array.from({ length: 8 }, (_, i) => ({
      ...trip, destination: `${456+i} Example Avenue, Springfield, PA 19064`,
    })), goals).trips,
  };
  await assert.rejects(mileagePdf({ ...log, cle_signature: null }), /both signatures/i);
  const pdf = await mileagePdf(log);
  const doc = await PDFDocument.load(pdf, { updateMetadata: false });
  assert.equal(doc.getPageCount(), 3);
  assert.equal(doc.getForm().getFields().length, 0);
  if (process.env.DREAMNOTE_TEST_PDF) await writeFile(process.env.DREAMNOTE_TEST_PDF, pdf);
});

test("a CLE-only PDF has the CLE checkmark and one image in the CLE signature position", async () => {
  const log = {
    source: "cle", claimant_ppl_id: "PA-CLE01",
    participant_identity: { first_name: "Jordan", last_name: "Example", ppl_id: "PA-P00002" },
    service_date: "2026-11-29", cle_signature: signature(), cle_name: "Taylor Example",
    cle_signed_at: "2026-11-30T18:30:00Z", trips: validateTrips([trip], goals, true).trips,
  };
  await assert.rejects(mileagePdf({ ...log, cle_signature: null }), /CLE.*drawn signature/i);
  const pdf = await mileagePdf(log);
  const doc = await PDFDocument.load(pdf, { updateMetadata: false });
  assert.equal(doc.getPageCount(), 3);
  assert.equal(doc.getForm().getFields().length, 0);
  const [, trips, agreement] = doc.getPages();
  const content = page => {
    const arrays = page.node.normalizedEntries().Contents;
    return Array.from({ length: arrays.size() }, (_, i) => {
      const stream = arrays.lookup(i);
      return stream instanceof PDFRawStream
        ? Buffer.from(decodePDFRawStream(stream).decode()).toString("latin1") : stream.getContentsString();
    }).join("\n");
  };
  assert.match(content(trips), /435 469\.92 m/);
  assert.doesNotMatch(content(trips), /169\.32 469\.92 m/);
  const { XObject } = agreement.node.normalizedEntries();
  assert.equal(XObject.entries().filter(([, ref]) => doc.context.lookup(ref)?.dict?.get(PDFName.of("Subtype")) === PDFName.of("Image")).length, 1);
  assert.match(content(agreement), /1 0 0 1 38 196 cm/);
  assert.doesNotMatch(content(agreement), /1 0 0 1 38 323 cm/);
  if (process.env.DREAMNOTE_TEST_CLE_PDF) await writeFile(process.env.DREAMNOTE_TEST_CLE_PDF, pdf);
});

const uid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const complete = {
  note_id: uid(1), participant_id: uid(2), worker_id: uid(3), worker_signed_by: uid(4), cle_signed_by: uid(5),
  worker_identity: { first_name: "Jamie", last_name: "Fiction", ppl_id: "PR-123" },
  participant_identity: { first_name: "Jordan", last_name: "Fiction", ppl_id: "PA-345" },
  service_date: "2026-10-01", worker_signed_at: "2026-10-01T21:00:00.123Z", cle_signed_at: "2026-10-01T23:00:00.456Z",
  worker_signature: signature(), cle_signature: signature(false, true),
  cle_name: "Taylor Fiction", cle_delivery_email: "cle@example.invalid", delivery_status: "not_sent",
  trips: validateTrips([trip], goals).trips,
};
const changeTrip = value => [{ ...complete.trips[0], ...value }];
test("mileage date choices only include days with eligible service, even at midnight", () => {
  assert.deepEqual(noteMileageDates(blocks), ["2026-11-13", "2026-11-14"]);
  assert.deepEqual(noteMileageDates(blocks.slice(0, 2)), ["2026-11-13"]);
  assert.deepEqual(noteMileageDates(blocks.slice(1)), ["2026-11-14"]);
  assert.deepEqual(noteMileageDates([blocks[1]]), []);
  assert.deepEqual(noteMileageDates([{ ...blocks[1], service: ihcs, endTime: "00:00" }]), ["2026-11-13"]);
  assert.deepEqual(noteMileageDates([{ ...blocks[1], service: ihcs, endTime: "23:01" }]), []);
  assert.deepEqual(normalizeDraftTrips([{ ...trip, serviceDate: "2026-11-14" }])[0].serviceDate, "2026-11-14");
});

test("a two-date log prints separate row dates and seals them with both signatures", async () => {
  const log = {
    ...complete, source: "worker", service_date: "2026-11-13",
    worker_signed_at: "2026-11-14T15:00:00Z", cle_signed_at: "2026-11-14T18:00:00Z",
    trips: [
      { ...complete.trips[0], serviceDate: "2026-11-13" },
      { ...complete.trips[0], origin: trip.destination, destination: trip.origin, serviceDate: "2026-11-14" },
    ],
  };
  const draw = PDFPage.prototype.drawText;
  const dates = [];
  let prepared;
  try {
    PDFPage.prototype.drawText = function (value, options) {
      if (["11/13/2026", "11/14/2026"].includes(value)) dates.push([value, options.y]);
      return draw.call(this, value, options);
    };
    prepared = await prepareWorkerMileagePdf(log);
  } finally {
    PDFPage.prototype.drawText = draw;
  }
  assert.deepEqual(dates.slice(0, 2).map(([value]) => value), ["11/13/2026", "11/14/2026"]);
  assert.ok(dates[0][1] > dates[1][1]);
  const signed = { ...log, ...prepared };
  assert.equal(await verifyMileageDelivery(signed), null);
  assert.match(await verifyMileageDelivery({ ...signed, trips: [log.trips[0], { ...log.trips[1], serviceDate: "2026-11-13" }] }), /does not match/);
  await assert.rejects(prepareWorkerMileagePdf({ ...log, worker_signed_at: "2026-11-13T22:00:00Z" }), /on or before both signatures/);
  await assert.rejects(prepareWorkerMileagePdf({ ...log, trips: [{ ...log.trips[0], serviceDate: "" }, log.trips[1]] }), /trip date/i);
  if (process.env.DREAMNOTE_DATED_MILEAGE_PDF) {
    await writeFile(process.env.DREAMNOTE_DATED_MILEAGE_PDF, Buffer.from(prepared.signed_pdf, "base64"));
  }
});

test("an incomplete, unreadable, or mismatched form cannot be prepared or verified", async () => {
  const sealed = { ...complete, ...await prepareWorkerMileagePdf(complete) };
  assert.equal(await verifyMileageDelivery(sealed), null);
  assert.equal(await verifyMileageDelivery({ ...sealed, cle_signed_at: "2026-10-01T23:00:00.456+00:00",
    participant_identity: { ppl_id: "PA-345", last_name: "Fiction", first_name: "Jordan" } }), null);
  for (const [change, message] of [
    [{ participant_identity: { ...complete.participant_identity, ppl_id: "" } }, /participant.*PPL ID/i],
    [{ worker_identity: { ...complete.worker_identity, last_name: "" } }, /worker.*last name/i],
    [{ worker_identity: { ...complete.worker_identity, ppl_id: "" } }, /worker.*PPL ID/i],
    [{ service_date: "2099-10-01" }, /trip date/i],
    [{ cle_name: " " }, /printed name/i],
    [{ cle_signature: signature(true) }, /both signatures/i],
    [{ worker_signed_at: "wrong-date" }, /signature date/i],
    [{ cle_signed_at: "2026-10-01T20:00:00Z" }, /cannot sign before the worker/i],
    [{ trips: changeTrip({ origin: "" }) }, /trip 1.*pickup/i],
    [{ trips: changeTrip({ destination: "" }) }, /trip 1.*destination/i],
    [{ trips: changeTrip({ purpose: "" }) }, /ISP goal/i],
    [{ trips: changeTrip({ miles: 9 }) }, /whole miles.*recorded distance/i],
    [{ trips: [] }, /one to eight/i],
  ]) {
    await assert.rejects(prepareWorkerMileagePdf({ ...complete, ...change }), message);
    assert.match(await verifyMileageDelivery({ ...sealed, ...change }), message);
  }
  await assert.rejects(prepareWorkerMileagePdf({ ...complete, trips: changeTrip({ purpose: "Valid goal " + "a".repeat(900) }) }),
    /too long to fit/i);
  await assert.rejects(prepareWorkerMileagePdf({ ...complete, trips: changeTrip({ purpose: "Valid goal 🛝" }) }),
    /cannot be printed/i);
  assert.match(await verifyMileageDelivery({ ...sealed, cle_delivery_email: "cle@example.invalid,other@example.invalid" }), /verified CLE email/);
  assert.match(await verifyMileageDelivery({ ...sealed, signed_pdf_seal: null }), /could not be verified/);
  assert.match(await verifyMileageDelivery({ ...sealed, signed_pdf: Buffer.from("%PDF-truncated").toString("base64") }), /does not match/);
  assert.match(await verifyMileageDelivery({ ...sealed, trips: changeTrip({ miles: 6, reportedDistance: "6.5" }) }), /does not match/);
  assert.match(await verifyMileageDelivery({ ...sealed, note_id: uid(55) }), /does not match/);
});

test("the sender never calls the email provider for a blocked claim, including retries", async () => {
  const source = (await readFile(new URL("../lib/mileage-email.js", import.meta.url), "utf8"))
    .replace('import { Resend } from "resend";', "const Resend = globalThis.testMileageMailer;")
    .replace(/from "(\.\/[^"]+\.mjs)"/g, (_, path) => "from " + JSON.stringify(new URL("../lib/" + path.slice(2), import.meta.url).href));
  const sent = [], updates = [];
  globalThis.testMileageMailer = class {
    emails = { send: async (...args) => { sent.push(args); return { data: { id: "fake-mail" } }; } };
  };
  const db = { from(table) {
    const query = {
      update: fields => { updates.push({ table, ...fields }); return query; },
      eq: () => query, select: () => query,
      maybeSingle: async () => ({ data: { delivery_started_at: new Date().toISOString() } }),
    };
    return query;
  } };
  const flags = Object.fromEntries(["DREAMNOTE_PPL_MILEAGE_EMAIL","RESEND_API_KEY"].map(k => [k,process.env[k]]));
  process.env.DREAMNOTE_PPL_MILEAGE_EMAIL = "true";
  process.env.RESEND_API_KEY = "fake-test-key";
  try {
    const { deliverMileage } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
    const valid = { ...complete, ...await prepareWorkerMileagePdf(complete) };
    const blocked = await deliverMileage(db, { ...valid, signed_pdf_seal: "" });
    assert.match(blocked.message, /not emailed to PPL/i);
    assert.equal(blocked.manualForm, true);
    const retry = await deliverMileage(db, { ...valid, delivery_status: "sending", signed_pdf: "bad" });
    assert.match(retry.message, /confirm the prior attempt/i);
    assert.equal(retry.manualForm, false);
    assert.equal(sent.length, 0);
    assert.equal(updates.length, 0);
    const result = await deliverMileage(db, valid);
    assert.match(result.message, /accepted for delivery/i);
    assert.deepEqual(updates.map(row => row.delivery_status), ["sending", "sent"]);
    assert.equal(sent[0][0].to, "PAODP@pplfirst.com");
    assert.equal(sent[0][0].attachments[0].content, valid.signed_pdf);
    assert.equal(sent[0][1].idempotencyKey, "mileage-ppl/" + valid.note_id);
    const standalone = { ...complete, source: "worker-standalone" };
    const goodStandalone = { ...standalone, ...await prepareWorkerMileagePdf(standalone) };
    assert.match((await deliverMileage(db, goodStandalone)).message, /accepted for delivery/i);
    assert.equal(updates.at(-1).table, "mileage_worker_claims");
    const cle = { ...complete, source: "cle", claimant_ppl_id: "PA-CLE1", worker_signature: null, worker_identity: null };
    const goodCle = { ...cle, ...await prepareCleMileagePdf(cle) };
    assert.equal(await verifyMileageDelivery(goodCle), null);
    assert.match(await verifyMileageDelivery({ ...goodCle, claimant_ppl_id: "PA-OTHER" }), /does not match/);
    assert.match((await deliverMileage(db, { ...goodCle, cle_signature: "" })).message, /not emailed/i);
    assert.equal(sent.length, 2);
    assert.match((await deliverMileage(db, goodCle)).message, /accepted for delivery/i);
    assert.equal(updates.at(-1).table, "mileage_cle_logs");
    assert.equal(sent[2][1].idempotencyKey, "mileage-ppl/cle/" + complete.note_id);
    process.env.DREAMNOTE_PPL_MILEAGE_EMAIL = "false";
    assert.match((await deliverMileage(db, valid)).message, /automatic PPL email is off/i);
    assert.equal(sent.length, 3);
  } finally {
    delete globalThis.testMileageMailer;
    for (const [key, value] of Object.entries(flags)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("the approval route keeps incomplete logs unsigned and requires explicit email consent", async () => {
  const source = (await readFile(new URL("../app/api/mileage/route.js", import.meta.url), "utf8"))
    .replace(/^import .*mileage-access\.js";$/m, [
      "const mileageAccess = async () => globalThis.testMileageApproval.ctx;",
      "const json = (body, status) => Response.json(body, { status });",
    ].join("\n"))
    .replace(/^import .*mileage-email\.js";$/m, [
      "const mileagePplEmailEnabled = () => true;",
      "const normalizeMileageDeliveryRecord = (log, source) => ({ ...log, source, note_id: log.note_id || log.id });",
      "const deliverMileage = async (...args) => { globalThis.testMileageApproval.deliveries.push(args); return { message: 'mock delivery' }; };",
    ].join("\n"))
    .replace(/from "\.\.\/\.\.\/\.\.\/lib\/([^"]+\.mjs)"/g,
      (_, path) => "from " + JSON.stringify(new URL("../lib/" + path, import.meta.url).href));
  const { POST } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
  function setRecord(log, enabled = true) {
    const writes = [], deliveries = [];
    const db = { from(table) {
      if (table === "mileage_participants") {
        const preference = { select: () => preference, eq: () => preference, maybeSingle: async () => ({ data: { ppl_auto_send: enabled } }) };
        return preference;
      }
      assert.equal(table, "mileage_logs");
      const query = { eq: () => query, select: () => query, is: () => query,
        update: write => { writes.push(write); return query; },
        maybeSingle: async () => ({ data: { ...log, ...writes.at(-1) } }),
      };
      return query;
    } };
    globalThis.testMileageApproval = { writes, deliveries, ctx: { db, participant: { id: complete.participant_id },
      user: { id: complete.cle_signed_by, email: complete.cle_delivery_email, email_confirmed_at: "verified" },
    } };
    return globalThis.testMileageApproval;
  }
  const post = (sendToPpl, saveWithoutSending) => POST(new Request("https://test.invalid/api/mileage", {
    method: "POST", body: JSON.stringify({ participantId: complete.participant_id, noteId: complete.note_id, action: "approve",
      attested: true, name: complete.cle_name, signature: complete.cle_signature, sendToPpl, saveWithoutSending }),
  }));
  try {
    const pending = { ...complete, cle_signed_at: null };
    let events = setRecord({ ...pending, trips: changeTrip({ destination: "" }) });
    const rejected = await post(true);
    assert.equal(rejected.status, 422);
    const issue = await rejected.json();
    assert.equal(issue.manualForm, true);
    assert.match(issue.error, /destination.*Nothing was signed or sent/i);
    assert.equal(events.writes.length, 0);
    assert.equal(events.deliveries.length, 0);
    events = setRecord(pending, false);
    const manual = await post(undefined);
    assert.equal(manual.status, 200);
    const saved = await manual.json();
    assert.match(saved.message, /not been emailed/i);
    assert.deepEqual(saved.download, { id: complete.note_id, source: "worker" });
    assert.match(events.writes[0].signed_pdf_seal, /^[a-f0-9]{64}$/);
    assert.equal(events.deliveries.length, 0);
    events = setRecord(pending);
    assert.equal((await post(undefined)).status, 409, "an old screen cannot sign and email without showing this step");
    assert.equal((await post(true, true)).status, 400, "conflicting delivery options fail closed");
    assert.equal(events.writes.length, 0);
    const saveOnly = await post(false, true);
    assert.equal(saveOnly.status, 200);
    assert.match((await saveOnly.json()).message, /not been emailed/i);
    assert.equal(events.writes[0].cle_delivery_email, null);
    assert.equal(events.deliveries.length, 0);
    events = setRecord(pending);
    assert.equal((await post(true)).status, 200);
    assert.equal(events.deliveries.length, 1);
  } finally {
    delete globalThis.testMileageApproval;
  }
});

test("standalone worker mileage needs both signatures and preserves the signed PDF for email", async () => {
  const source = (await readFile(new URL("../app/api/mileage/route.js", import.meta.url), "utf8"))
    .replace(/^import .*mileage-access\.js";$/m, [
      "const mileageAccess = async (_request, id, role) => globalThis.testStandaloneMileageAccess(id, role);",
      "const json = (body, status) => Response.json(body, { status });",
    ].join("\n"))
    .replace(/^import .*mileage-email\.js";$/m,
      'const mileagePplEmailEnabled = () => true; const normalizeMileageDeliveryRecord = (log, source) => ({ ...log, source, note_id: log.id }); const deliverMileage = async (_db, log) => globalThis.testStandaloneSend(log);')
    .replace(/from "\.\.\/\.\.\/\.\.\/lib\/([^"]+\.mjs)"/g,
      (_, path) => "from " + JSON.stringify(new URL("../lib/" + path, import.meta.url).href));
  const { POST } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
  const prior = process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED;
  const { note_id: id, ...rest } = complete;
  let log = { ...rest, id, cle_signed_at: null };
  const writes = [], deliveries = [];
  globalThis.testStandaloneSend = async log => { deliveries.push(log); return { message: "mock email" }; };
  let enabled = false;
  const db = { from(table) {
    if (table === "mileage_participants") {
      const preference = { select: () => preference, eq: () => preference, maybeSingle: async () => ({ data: { ppl_auto_send: enabled } }) };
      return preference;
    }
    assert.equal(table, "mileage_worker_claims");
    const chain = { select: () => chain, eq: (key, value) => {
      assert.equal(value, key === "id" ? id : complete.participant_id);
      return chain;
    }, maybeSingle: async () => ({ data: log }) };
    return chain;
  }, rpc: async (...args) => { writes.push(args); return { data: true }; } };
  globalThis.testStandaloneMileageAccess = (p, role) => {
    assert.equal(role, "cle");
    return p === complete.participant_id ? { db, participant: { id: p }, user: { id: complete.cle_signed_by,
      email: complete.cle_delivery_email, email_confirmed_at: "verified" } }
      : { response: Response.json({}, { status: 403 }) };
  };
  const post = p => POST(new Request("https://test.invalid/api/mileage", { method: "POST", body: JSON.stringify({
    participantId: p, action: "approve-standalone", noteId: id,
    attested: true, name: complete.cle_name, signature: complete.cle_signature, sendToPpl: true,
  }) }));
  try {
    process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED = "true";
    assert.equal((await post(uid(39))).status, 403);
    assert.equal((await post(complete.participant_id)).status, 409);
    enabled = true;
    log = { ...log, worker_signature: "" };
    assert.equal((await post(complete.participant_id)).status, 422);
    assert.equal(writes.length, 0);
    log = { ...log, worker_signature: complete.worker_signature };
    const saved = await post(complete.participant_id);
    assert.equal(saved.status, 200);
    assert.deepEqual((await saved.json()).download, { id, source: "worker-standalone" });
    const [[name, args]] = writes;
    assert.equal(name, "dreamnote_approve_worker_mileage_for_delivery");
    assert.equal(args.p_id, id);
    assert.match(args.p_seal, /^[0-9a-f]{64}$/);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].signed_pdf, args.p_pdf);
    assert.equal(await verifyMileageDelivery(deliveries[0]), null);
    const pdf = await PDFDocument.load(Buffer.from(args.p_pdf, "base64"));
    assert.equal(pdf.getPageCount(), 3);
    const { XObject } = pdf.getPages()[2].node.normalizedEntries();
    assert.equal(XObject.entries().filter(([, ref]) => pdf.context.lookup(ref)?.dict?.get(PDFName.of("Subtype")) === PDFName.of("Image")).length, 2);
  } finally {
    delete globalThis.testStandaloneMileageAccess;
    delete globalThis.testStandaloneSend;
    if (prior === undefined) delete process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED;
    else process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED = prior;
  }
});
