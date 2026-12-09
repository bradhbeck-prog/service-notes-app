import { createHash } from "node:crypto";
import { PDFDocument, PDFName } from "pdf-lib";
import { mileageTripDate, uuid } from "./mileage.mjs";
import { MileageFormError, validateMileageForm } from "./mileage-form-validation.mjs";
import { mileagePdf } from "./mileage-pdf.mjs";

const maxPdf = 3 * 1024 * 1024;
const identity = value => [value.first_name, value.last_name, value.ppl_id];
export const validMileageDeliveryEmail = value => typeof value === "string" && value.length <= 254
  && /^[^\s<>,;@"\\]+@[^\s<>,;@"\\]+\.[^\s<>,;@"\\]+$/.test(value);

// Bind the bytes to the exact certified claim snapshot. Explicit tuples are
// stable when PostgreSQL reorders JSON keys or normalizes timestamp strings.
function seal(log, pdf) {
  if (log.source === "cle") {
    const snapshot = [
      log.note_id, log.participant_id, log.service_date, identity(log.participant_identity),
      log.claimant_ppl_id, log.cle_name, log.cle_signature, log.cle_signed_by, new Date(log.cle_signed_at).toISOString(),
      log.trips.map(t => [t.origin, t.destination, t.goalId, t.purpose, t.miles, t.reportedDistance]), log.cle_delivery_email ?? null,
    ];
    return createHash("sha256").update("dreamnote-w7271-cle-v1\n").update(JSON.stringify(snapshot)).update("\n").update(pdf).digest("hex");
  }
  const dated = log.trips.some(t => Object.hasOwn(t, "serviceDate"));
  const snapshot = [
    log.note_id, log.participant_id, log.worker_id, log.service_date, identity(log.worker_identity),
    identity(log.participant_identity), log.trips.map(t => dated
      ? [t.origin, t.destination, t.goalId, t.purpose, t.miles, t.reportedDistance, mileageTripDate(log, t)]
      : [t.origin, t.destination, t.goalId, t.purpose, t.miles, t.reportedDistance]),
    log.worker_signed_by, log.worker_signature, new Date(log.worker_signed_at).toISOString(),
    log.cle_signed_by, log.cle_name, log.cle_signature, new Date(log.cle_signed_at).toISOString(), log.cle_delivery_email ?? null,
  ];
  return createHash("sha256").update(dated ? "dreamnote-w7271-v2\n" : "dreamnote-w7271-v1\n").update(JSON.stringify(snapshot)).update("\n").update(pdf).digest("hex");
}

function validWorkerRecord(log) {
  return [log.note_id, log.participant_id, log.worker_id, log.worker_signed_by, log.cle_signed_by]
    .every(value => typeof value === "string" && uuid(value));
}

async function verifyCompletedPdf(pdf) {
  if (pdf.length < 1000 || pdf.length > maxPdf || pdf.subarray(0, 5).toString() !== "%PDF-") {
    throw new Error("The signed mileage PDF is invalid.");
  }
  const doc = await PDFDocument.load(pdf, { updateMetadata: false, throwOnInvalidObject: true });
  if (doc.getPageCount() !== 3 || doc.getTitle() !== "Transportation Mileage Log"
    || doc.catalog.has(PDFName.of("AcroForm")) || doc.getPages().some(page => !page.node.Contents())) {
    throw new Error("The signed mileage PDF is incomplete.");
  }
}

export async function prepareWorkerMileagePdf(log) {
  if (!validWorkerRecord(log)) throw new MileageFormError("The worker or CLE signing record could not be verified.");
  const pdf = await mileagePdf(log);
  await verifyCompletedPdf(pdf);
  return { signed_pdf: pdf.toString("base64"), signed_pdf_seal: seal(log, pdf) };
}

export async function prepareCleMileagePdf(log) {
  if (log.source !== "cle" || ![log.note_id, log.participant_id, log.cle_signed_by].every(uuid)) {
    throw new MileageFormError("The CLE signing record could not be verified.");
  }
  const pdf = await mileagePdf(log);
  await verifyCompletedPdf(pdf);
  return { signed_pdf: pdf.toString("base64"), signed_pdf_seal: seal(log, pdf) };
}

export async function verifyMileageDelivery(log) {
  try {
    if (log.source === "cle" ? ![log.note_id, log.participant_id, log.cle_signed_by].every(uuid) : !validWorkerRecord(log)) {
      return "The worker or CLE signing record could not be verified.";
    }
    validateMileageForm(log);
    if (!validMileageDeliveryEmail(log.cle_delivery_email)) return "A verified CLE email is required.";
    const { signed_pdf: value, signed_pdf_seal: proof } = log;
    if (typeof proof !== "string" || !/^[a-f0-9]{64}$/.test(proof)
      || typeof value !== "string" || value.length > Math.ceil(maxPdf / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
      return "The signed PDF could not be verified.";
    }
    const pdf = Buffer.from(value, "base64");
    if (pdf.toString("base64") !== value || seal(log, pdf) !== proof) return "The signed PDF does not match the certified mileage record.";
    await verifyCompletedPdf(pdf);
    return null;
  } catch (error) {
    return error instanceof MileageFormError ? error.message : "The signed PDF could not be verified.";
  }
}
