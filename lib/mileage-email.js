import { Resend } from "resend";
import { getParticipantInitials } from "./note-filenames.mjs";
import { fullName } from "./mileage-pdf.mjs";
import { validMileageDeliveryEmail, verifyMileageDelivery } from "./mileage-delivery-proof.mjs";
import { mileageLogDates } from "./mileage.mjs";
import { mileageReviewPath } from "./mileage-review-link.mjs";

export const mileagePplEmailEnabled = () => process.env.DREAMNOTE_PPL_MILEAGE_EMAIL === "true";
const sender = "notes@supportsbroker.com";
const resend = () => new Resend(process.env.RESEND_API_KEY);
const filename = (log) => `${getParticipantInitials(fullName(log.participant_identity))}-${mileageLogDates(log).join("_and_")}-Mileage-Log.pdf`;
export { filename as mileageFilename };
export const mileageDeliveryTables = {
  worker: { table: "mileage_logs", idColumn: "note_id" },
  "worker-standalone": { table: "mileage_worker_claims", idColumn: "id" },
  cle: { table: "mileage_cle_logs", idColumn: "id" },
};

export function normalizeMileageDeliveryRecord(log, source) {
  return { ...log, source, note_id: log.note_id || log.id,
    ...(source === "cle" ? { cle_name: log.claimant_name } : {}) };
}

export const mileageReviewWarning = "The log is in the CLE portal, but DreamNote couldn’t confirm the notification email. Please let your CLE know. Don’t submit the mileage again.";

export async function notifyMileageReview(db, participantId, noteId, source = "worker") {
  try {
    if (!process.env.RESEND_API_KEY) return false;
    const { data, error } = await db.from("participants").select("cle_auth_user_id").eq("id", participantId).eq("active", true).maybeSingle();
    if (error || !data?.cle_auth_user_id) return false;
    const { data: account, error: authError } = await db.auth.admin.getUserById(data.cle_auth_user_id);
    const user = account?.user;
    if (authError || !user?.email_confirmed_at || !validMileageDeliveryEmail(user.email)) return false;
    const link = new URL(mileageReviewPath({ participantId, id: noteId, source }), "https://notes.supportsbroker.com").href;
    const result = await resend().emails.send({
      from: `DreamNote <${sender}>`, to: user.email,
      subject: "Mileage log awaiting your approval",
      text: `A worker submitted a mileage log for your review.\n\nReview mileage in DreamNote:\n${link}\n\nSign in if prompted, check the trip dates, addresses, and miles, and draw your signature. If you see “Sign & email to PPL,” that button sends the signed mileage PDF to PPL and copies you. Don’t send a second copy.\n\nNothing is sent to PPL when the worker first submits the log.`,
    }, { idempotencyKey: source === "worker" ? `mileage-review/${noteId}` : `mileage-review/${source}/${noteId}` });
    return Boolean(!result.error && result.data?.id);
  } catch {
    return false;
  }
}

// Fail closed: a timeout or lost DB acknowledgement keeps the claim in
// 'sending'. Retry with the same PDF, envelope and key only inside the
// provider's deduplication window. Never reset or resend automatically later.
export async function deliverMileage(db, log) {
  const status = log.delivery_status;
  const reply = (message, manualForm = false) => ({ message, manualForm });
  if (status === "sent") return reply("This log has already been emailed to PPL.");
  if (!["not_sent", "sending"].includes(status)) return reply("The email status could not be verified. Contact your administrator before sending it yourself.");
  if (!mileagePplEmailEnabled() || !process.env.RESEND_API_KEY) {
    return status === "sending" ? reply("Automatic PPL email is off. A previous attempt may have been sent; confirm delivery before submitting again.")
      : reply("Automatic PPL email is off. Download the signed form to send it yourself.");
  }
  const issue = await verifyMileageDelivery(log);
  if (issue) {
    return status === "sending" ? reply("DreamNote did not retry this email. " + issue + " Confirm the prior attempt with your administrator before submitting again.")
      : reply("Not emailed to PPL. " + issue + " Contact your administrator or complete the official blank form by hand.", true);
  }
  const { table, idColumn } = mileageDeliveryTables[log.source || "worker"];
  const claim = fields => db.from(table).update(fields).eq("participant_id", log.participant_id)
    .eq(idColumn, log.note_id).eq("signed_pdf_seal", log.signed_pdf_seal);
  let started = log.delivery_started_at;
  if (log.delivery_status === "not_sent") {
    const result = await claim({
      delivery_status: "sending", delivery_started_at: new Date().toISOString(),
    }).eq("delivery_status", "not_sent").select("delivery_started_at").maybeSingle();
    if (result.error || !result.data) return reply("Delivery is already being handled or could not be started. Refresh before retrying.");
    started = result.data.delivery_started_at;
  }
  const age = Date.now() - Date.parse(started);
  if (!Number.isFinite(age) || age > 23 * 3600000) {
    return reply("Delivery could not be confirmed. Check with your administrator before sending again.");
  }
  const name = (log.source === "cle" ? log.cle_name : fullName(log.worker_identity)).replace(/[<>,\r\n]/g, "").trim();
  const initials = getParticipantInitials(fullName(log.participant_identity));
  const dates = mileageLogDates(log).join(" and ");
  try {
    const { data, error } = await resend().emails.send({
      from: `${name} via DreamNote <${sender}>`, to: "PAODP@pplfirst.com", cc: log.cle_delivery_email,
      subject: `Transportation Mileage Log — ${initials} — ${dates}`,
      text: `Attached is the Transportation Mileage Log for ${name}, for participant ${initials}, for ${dates}.`,
      attachments: [{ filename: filename(log), content: log.signed_pdf }],
    }, { idempotencyKey: `mileage-ppl/${log.source && log.source !== "worker" ? log.source + "/" : ""}${log.note_id}` });
    if (!error && data?.id) {
      const saved = await claim({
        delivery_status: "sent", delivered_at: new Date().toISOString(), delivery_id: data.id,
      }).eq("delivery_status", "sending").select(idColumn).maybeSingle();
      if (!saved.error && saved.data) return reply("The email was accepted for delivery to PPL.");
    }
  } catch {
    // The provider may have accepted it before the connection failed.
  }
  return reply("The log is signed, but email delivery could not be confirmed. Use Retry PPL Email, not a separate submission.");
}
