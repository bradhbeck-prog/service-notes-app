import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { PDFDocument } from "pdf-lib";
import { deflateSync, crc32 } from "node:zlib";
import { applyRememberedDistance, homeboundOutboundDistance, isPastMileageWindow, mileageService, normalizeDraftTrips, validateTrips, wholeMiles } from "../lib/mileage.mjs";
import { normalizeMileageSignature, validMileageSignature } from "../lib/mileage-signature.mjs";
import { mileagePdf } from "../lib/mileage-pdf.mjs";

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
test("an exact trip home can borrow the outbound distance, but unrelated trips cannot", () => {
  const home = trip.origin;
  const places = [trip, { ...trip, distance: "5" }];
  const returning = { origin: trip.destination, destination: home };
  assert.equal(homeboundOutboundDistance(returning, home, places), "5");
  assert.equal(homeboundOutboundDistance({ ...returning, destination: "Another stop" }, home, places), null);
  assert.equal(homeboundOutboundDistance({ ...returning, origin: "Another pharmacy" }, home, places), null);
  assert.equal(homeboundOutboundDistance(returning, home, [{ ...trip, distance: "" }]), null);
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
