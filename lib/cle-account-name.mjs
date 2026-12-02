export const normalizeCleEmail = (email) => typeof email === "string" ? email.trim().toLowerCase() : "";
export const CLE_NAME_FIELDS = "participant_id, printed_name, cle_email, cle_auth_user_id";
export const CLE_PPL_FIELDS = CLE_NAME_FIELDS + ", ppl_id";
export const validClePplId = value => typeof value === "string" && /^[a-z0-9-]{1,30}$/i.test(value);

export function currentCleName(participant, contact) {
  if (!contact || contact.participant_id !== participant.id
    || (contact.cle_auth_user_id || null) !== (participant.cle_auth_user_id || null)
    || normalizeCleEmail(contact.cle_email) !== normalizeCleEmail(participant.cle_email)) return "";
  return contact.printed_name || "";
}

export function parseClePrintedName(value) {
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (name && (name.length < 2 || name.length > 130 || /[\x00-\x1f\x7f<>]/.test(name))) return null;
  return { name };
}

export async function loadCleAccountName(db, participant, includePplId = false) {
  const { data, error } = await db.from("participant_cle_contact_names").select(includePplId ? CLE_PPL_FIELDS : CLE_NAME_FIELDS)
    .eq("participant_id", participant.id).maybeSingle();
  const name = currentCleName(participant, data);
  return { name, ...(includePplId && { pplId: name && validClePplId(data?.ppl_id) ? data.ppl_id : "" }), error };
}
