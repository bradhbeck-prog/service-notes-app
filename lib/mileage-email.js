import { Resend } from "resend";
import { getParticipantInitials } from "./note-filenames.mjs";
import { fullName } from "./mileage-pdf.mjs";

export const mileagePplEmailEnabled = () => process.env.DREAMNOTE_PPL_MILEAGE_EMAIL === "true";
const sender = "notes@supportsbroker.com";
const resend = () => new Resend(process.env.RESEND_API_KEY);
const filename = (log) => `${getParticipantInitials(fullName(log.participant_identity))}-${log.service_date}-Mileage-Log.pdf`;
export { filename as mileageFilename };

export async function notifyMileageReview(db, participantId, noteId) {
  if (process.env.DREAMNOTE_MILEAGE_REVIEW_EMAIL !== "true") return;
  const { data } = await db.from("participants").select("cle_auth_user_id").eq("id", participantId).eq("active", true).maybeSingle();
  if (!data?.cle_auth_user_id) return;
  const { data: { user } } = await db.auth.admin.getUserById(data.cle_auth_user_id);
  if (!user?.email || !user.email_confirmed_at) return;
  const result = await resend().emails.send({
    from: `DreamNote <${sender}>`, to: user.email,
    subject: "Mileage log awaiting review",
    text: "A mileage log is ready for review. Sign in to your DreamNote CLE portal to review and sign it.",
  }, { idempotencyKey: `mileage-review/${noteId}` });
  if (result.error) throw new Error("The review email could not be sent.");
}

// Fail closed: a timeout or lost DB acknowledgement keeps the claim in
// 'sending'. Retry with the same PDF, envelope and key only inside the
// provider's deduplication window. Never reset or resend automatically later.
export async function deliverMileage(db, log) {
  if (!mileagePplEmailEnabled() || !process.env.RESEND_API_KEY) return "Automatic PPL email is off. Download the signed form to send it yourself.";
  if (log.delivery_status === "sent") return "This log has already been emailed to PPL.";
  if (!log.signed_pdf || !log.cle_delivery_email) return "The log needs both signatures and a verified CLE email.";
  if (log.delivery_status === "not_sent") {
    const result = await db.from("mileage_logs").update({
      delivery_status: "sending", delivery_started_at: new Date().toISOString(),
    }).eq("note_id", log.note_id).eq("delivery_status", "not_sent").select("*").maybeSingle();
    if (result.error || !result.data) return "Delivery is already being handled or could not be started. Refresh before retrying.";
    log = result.data;
  }
  const age = Date.now() - Date.parse(log.delivery_started_at);
  if (!Number.isFinite(age) || age > 23 * 3600000) {
    return "Delivery could not be confirmed. Check with your administrator before sending again.";
  }
  const name = fullName(log.worker_identity).replace(/[<>,\r\n]/g, "").trim();
  const initials = getParticipantInitials(fullName(log.participant_identity));
  try {
    const { data, error } = await resend().emails.send({
      from: `${name} via DreamNote <${sender}>`, to: "PAODP@pplfirst.com", cc: log.cle_delivery_email,
      subject: `Transportation Mileage Log — ${initials} — ${log.service_date}`,
      text: `Attached is the Transportation Mileage Log for ${name}, for participant ${initials}, for ${log.service_date}.`,
      attachments: [{ filename: filename(log), content: log.signed_pdf }],
    }, { idempotencyKey: `mileage-ppl/${log.note_id}` });
    if (!error && data?.id) {
      const saved = await db.from("mileage_logs").update({
        delivery_status: "sent", delivered_at: new Date().toISOString(), delivery_id: data.id,
      }).eq("note_id", log.note_id).eq("delivery_status", "sending");
      if (!saved.error) return "The email was accepted for delivery to PPL.";
    }
  } catch {
    // The provider may have accepted it before the connection failed.
  }
  return "The log is signed, but email delivery could not be confirmed. Use Retry PPL Email, not a separate submission.";
}
