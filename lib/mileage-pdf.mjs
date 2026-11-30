import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PDFDict, PDFDocument, PDFName, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";

const root = process.cwd();
export const fullName = (identity) => `${identity.first_name} ${identity.last_name}`;
const formatDate = (date) => date.split("-").slice(1).concat(date.slice(0, 4)).join("/");
const signingDate = (value) => new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", month: "2-digit", day: "2-digit", year: "numeric",
}).format(new Date(value));

function wrap(font, value, size, width) {
  const lines = [];
  let current = "";
  for (const word of value.trim().split(/\s+/)) {
    if (font.widthOfTextAtSize(current ? current + " " + word : word, size) <= width) {
      current = current ? current + " " + word : word;
      continue;
    }
    if (current) lines.push(current);
    current = "";
    for (const char of word) {
      if (font.widthOfTextAtSize(current + char, size) > width) {
        lines.push(current);
        current = "";
      }
      current += char;
    }
  }
  if (current) lines.push(current);
  return lines;
}
function put(page, font, value, box, { center = false, maxLines = 1, size = 11 } = {}) {
  const min = maxLines > 1 ? 6 : 7;
  const width = box.width - 6;
  for (; size >= min; size -= .5) {
    const lines = wrap(font, String(value), size, width);
    const lineHeight = size * 1.15;
    if (lines.length > maxLines || lines.length * lineHeight > box.height - 2) continue;
    const y = box.y + (box.height + lines.length * lineHeight) / 2 - size;
    for (const [i, line] of lines.entries()) page.drawText(line, {
      font, size, x: center ? box.x + (box.width - font.widthOfTextAtSize(line, size)) / 2 : box.x + 3, y: y - i * lineHeight,
    });
    return;
  }
  throw new Error("A mileage form field is too long to print legibly.");
}
async function sign(doc, page, signature, y) {
  const image = await doc.embedPng(signature);
  const size = image.scaleToFit(325, 24);
  page.drawImage(image, { x: 38, y, ...size });
}

export async function mileagePdf(log) {
  if (!log.cle_signature || !log.worker_signature || !log.cle_signed_at || !log.worker_signed_at) {
    throw new Error("Both signatures are required.");
  }
  const doc = await PDFDocument.load(await readFile(join(root, "lib/transportation-mileage-template.pdf")));
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(await readFile(join(root, "public/fonts/Lato-Regular.ttf")), { subset: true });
  const form = doc.getForm();
  const boxes = new Map(form.getFields().map(field => [field.getName(), field.acroField.getWidgets()[0].getRectangle()]));
  // Render a static signed copy rather than leave the underlying fields editable.
  for (const page of doc.getPages()) {
    const annotations = page.node.Annots();
    for (let i = (annotations?.size() || 0) - 1; i >= 0; i--) {
      const annotation = annotations.lookupMaybe(i, PDFDict);
      if (annotation?.get(PDFName.of("Subtype")) === PDFName.of("Widget")) annotations.remove(i);
    }
  }
  doc.catalog.delete(PDFName.of("AcroForm"));
  const [, trips, approval] = doc.getPages();
  const field = (page, key, value, options) => {
    if (!boxes.has(key)) throw new Error("The mileage template fields have changed.");
    put(page, font, value, boxes.get(key), options);
  };
  for (const page of [trips, approval]) {
    field(page, "Provider’s or CLE’s Name", fullName(log.worker_identity));
    field(page, "Provider or CLE PPL ID", log.worker_identity.ppl_id);
    field(page, "Participant Name", fullName(log.participant_identity));
    field(page, "Participant PPL ID", log.participant_identity.ppl_id);
  }
  const { x, y } = boxes.get("Supports Service Professional (SSP)");
  trips.drawLine({ start: { x: x+3, y: y+6 }, end: { x: x+6, y: y+3 }, thickness: 1.4, color: rgb(0,0,0) });
  trips.drawLine({ start: { x: x+6, y: y+3 }, end: { x: x+12, y: y+10 }, thickness: 1.4, color: rgb(0,0,0) });
  log.trips.forEach((trip, i) => {
    const row = i + 1;
    field(trips, `Date of Service Delivery Row ${row}`, formatDate(log.service_date), { center: true, size: 9 });
    field(trips, `Address from point of pick up Row ${row}`, trip.origin, { maxLines: 4, size: 9 });
    field(trips, `Address from point of destination Row ${row}`, trip.destination, { maxLines: 4, size: 9 });
    field(trips, `Purpose of trip Row ${row}`, trip.purpose, { maxLines: 4, size: 9 });
    field(trips, `Total miles Row ${row}`, trip.miles, { center: true });
  });
  field(trips, "Total miles for all trips on this Mileage Log", log.trips.reduce((sum, trip) => sum + trip.miles, 0), { center: true });
  field(approval, "Printed Name of Individual Requesting Reimbursement", fullName(log.worker_identity));
  field(approval, "Printed Name of Common Law Employer (CLE)", log.cle_name);
  field(approval, "Date of signature of Individual requesting reimbursement", signingDate(log.worker_signed_at));
  field(approval, "Date of Signature of Common Law Employer (CLE)", signingDate(log.cle_signed_at));
  await sign(doc, approval, log.worker_signature, 323);
  await sign(doc, approval, log.cle_signature, 196);
  doc.setTitle("Transportation Mileage Log");
  return Buffer.from(await doc.save());
}
