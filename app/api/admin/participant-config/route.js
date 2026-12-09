import { createClient } from "@supabase/supabase-js";
import { saveGoalCategoryOrder, updateRenamedCategoryPosition } from "../../../../lib/save-goal-category-order.js";
import { CLE_PPL_FIELDS, currentCleName, normalizeCleEmail, parseClePrintedName, validClePplId } from "../../../../lib/cle-account-name.mjs";
import { workerMileageToolsEnabled } from "../../../../lib/mileage-worker-tools.mjs";

export const runtime = "nodejs";

const SERVICE_NAMES = [
  "In-Home and Community Supports",
  "In-Home and Community Supports Enhanced",
  "Companion",
  "Day Respite",
  "15-Minute Respite",
];

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function getAdminContext(request) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    return { response: json({ error: "Participant configuration is not available." }, 500) };
  }

  const authorization = request.headers.get("authorization") || "";
  const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!accessToken) return { response: json({ error: "Sign in again before continuing." }, 401) };

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: { user }, error: userError } = await admin.auth.getUser(accessToken);
  if (userError || !user) return { response: json({ error: "Your login session is invalid or expired." }, 401) };

  const { data: membership, error: membershipError } = await admin.from("workspace_memberships")
    .select("workspace_id, role").eq("user_id", user.id).eq("active", true)
    .in("role", ["owner", "admin"]).limit(1).maybeSingle();
  if (membershipError || !membership) {
    return { response: json({ error: "You do not have permission to manage participant settings." }, 403) };
  }
  return { admin, membership };
}

export async function GET(request) {
  const context = await getAdminContext(request);
  if (context.response) return context.response;
  const { admin, membership } = context;
  const workerMileageTools = workerMileageToolsEnabled();

  const { data: participants, error } = await admin.from("participants").select(`
    id, name, cle_email, cle_auth_user_id, cle_invited_at, active, service_name, workspace_id, prompt_levels, goal_category_order, continuous_notes_enabled,
    participant_services (id, service_name, active),
    participant_goals (
      id, participant_id, participant_service_id, applicable_service_ids, goal_label, category_name,
      sort_order, active, requires_detail, requires_prompt_level, detail_prompt${workerMileageTools ? ", show_in_worker_mileage" : ""}
    ),
    participant_outcomes (id, outcome_phrase, outcome_statement, outcome_action_plan)
  `).eq("workspace_id", membership.workspace_id).eq("active", true).order("name");
  if (error) return json({ error: error.message }, 400);
  const rows = participants || [];
  if (!rows.length) return json({ participants: rows, workerMileageTools });
  const contacts = await admin.from("participant_cle_contact_names").select(CLE_PPL_FIELDS)
    .in("participant_id", rows.map(participant => participant.id));
  if (contacts.error) return json({ participants: rows, workerMileageTools });
  const byParticipantId = new Map((contacts.data || []).map(contact => [contact.participant_id, contact]));
  return json({ workerMileageTools, participants: rows.map(participant => {
    const contact = byParticipantId.get(participant.id);
    const name = currentCleName(participant, contact);
    return { ...participant, cle_contact_name: name, cle_ppl_id: name ? contact.ppl_id || "" : "" };
  }) });
}

export async function POST(request) {
  const context = await getAdminContext(request);
  if (context.response) return context.response;
  const { admin, membership } = context;

  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
  const action = String(body.action || "");
  const participantId = String(body.participantId || "");
  if (!participantId) return json({ error: "Choose a participant." }, 400);

  const { data: participant } = await admin.from("participants").select("id, name, goal_category_order, cle_email, cle_auth_user_id")
    .eq("id", participantId).eq("workspace_id", membership.workspace_id).eq("active", true).maybeSingle();
  if (!participant) return json({ error: "Participant not found in your workspace." }, 404);

  if (action === "set_continuous_notes") {
    if (typeof body.enabled !== "boolean") return json({ error: "Choose whether to allow multiple service blocks." }, 400);
    const { data, error } = await admin.from("participants").update({ continuous_notes_enabled: body.enabled })
      .eq("id", participant.id).eq("workspace_id", membership.workspace_id).eq("active", true)
      .select("continuous_notes_enabled").maybeSingle();
    if (error || !data) return json({ error: "This service-note setting could not be saved." }, 503);
    return json({ enabled: data.continuous_notes_enabled, message: "Service-note setting saved." });
  }

  if (action === "save_cle_contact_name") {
    const parsed = parseClePrintedName(body.cleName);
    if (!parsed) return json({ error: "Enter a full CLE name (up to 130 characters), or leave it blank to clear it." }, 400);
    const pplId = typeof body.clePplId === "string" ? body.clePplId.trim() : "";
    if (pplId && (!parsed.name || !validClePplId(pplId))) {
      return json({ error: "To save a CLE PPL ID, enter the CLE name and a valid ID." }, 400);
    }
    const email = normalizeCleEmail(participant.cle_email);
    const userId = participant.cle_auth_user_id || null;
    if (!email && !userId) return json({ error: "Save a CLE email before adding their name." }, 400);
    if (email !== normalizeCleEmail(body.cleEmail) || userId !== (body.cleAccountId || null)) {
      return json({ error: "The CLE account changed. Reload the participant before saving the name." }, 409);
    }
    const { data, error } = await admin.rpc("dreamnote_set_cle_mileage_contact", {
      p_participant_id: participant.id, p_workspace_id: membership.workspace_id,
      p_cle_email: email || null, p_cle_auth_user_id: userId, p_name: parsed.name, p_ppl_id: pplId || null,
    });
    if (error) return json({ error: "The CLE name could not be saved." }, 503);
    if (!data) return json({ error: "The CLE account changed. Reload the participant before saving the name." }, 409);
    return json({ cleName: parsed.name, clePplId: pplId, message: parsed.name ? "CLE details saved." : "CLE details cleared." });
  }

  if (action === "save_services") {
    const selectedNames = [...new Set((Array.isArray(body.serviceNames) ? body.serviceNames : []).map(String))]
      .filter((name) => SERVICE_NAMES.includes(name));
    if (!selectedNames.length) return json({ error: "Choose at least one service." }, 400);

    const { data: loadedServices, error: loadError } = await admin.from("participant_services")
      .select("id, service_name, active").eq("participant_id", participantId);
    if (loadError) return json({ error: loadError.message }, 400);
    const existing = loadedServices || [];

    // Older participants may have a generic Respite row. Reuse its ID for Day
    // Respite so goals and historical references remain attached to the row.
    const legacyRespite = existing.find((row) => row.service_name.trim().toLowerCase() === "respite");
    const dayRespite = existing.find((row) => row.service_name === "Day Respite");
    if (selectedNames.includes("Day Respite") && legacyRespite && !dayRespite) {
      const { error } = await admin.from("participant_services")
        .update({ service_name: "Day Respite", active: true }).eq("id", legacyRespite.id);
      if (error) return json({ error: `Day Respite could not be saved: ${error.message}` }, 400);
      legacyRespite.service_name = "Day Respite";
      legacyRespite.active = true;
    }

    for (const row of existing) {
      const shouldBeActive = selectedNames.includes(row.service_name) && row.service_name.trim().toLowerCase() !== "respite";
      if (Boolean(row.active) !== shouldBeActive) {
        const { error } = await admin.from("participant_services").update({ active: shouldBeActive }).eq("id", row.id);
        if (error) return json({ error: error.message }, 400);
      }
    }

    for (const serviceName of selectedNames) {
      if (!existing.some((row) => row.service_name === serviceName)) {
        const { error } = await admin.from("participant_services")
          .insert({ participant_id: participantId, service_name: serviceName, active: true });
        if (error) return json({ error: error.message }, 400);
      }
    }

    const { data: verified, error: verifyError } = await admin.from("participant_services")
      .select("id, service_name, active").eq("participant_id", participantId).eq("active", true).order("service_name");
    if (verifyError) return json({ error: verifyError.message }, 400);
    const verifiedNames = (verified || []).map((row) => row.service_name).filter((name) => name.toLowerCase() !== "respite");
    if (selectedNames.some((name) => !verifiedNames.includes(name))) {
      return json({ error: "The services could not be verified after saving." }, 500);
    }
    return json({
      message: `Services saved for ${participant.name}: ${selectedNames.join(", ")}.`,
      services: verified,
      savedAt: new Date().toISOString(),
    });
  }

  if (action === "save_goal") {
    const goal = body.goal || {};
    const goalId = String(goal.id || "");
    const categoryName = String(goal.categoryName || "Uncategorized").trim() || "Uncategorized";
    const goalLabel = String(goal.goalLabel || "").trim();
    const requestedServiceIds = [...new Set((Array.isArray(goal.serviceIds) ? goal.serviceIds : []).map(String))];
    if (!goalLabel) return json({ error: "Enter the goal description." }, 400);

    const { data: activeServices, error: serviceError } = await admin.from("participant_services")
      .select("id").eq("participant_id", participantId).eq("active", true);
    if (serviceError) return json({ error: serviceError.message }, 400);
    const activeServiceIds = (activeServices || []).map((service) => service.id);
    const validServiceIds = requestedServiceIds.filter((id) => activeServiceIds.includes(id));
    if (activeServiceIds.length && !validServiceIds.length) return json({ error: "Choose at least one service for this goal." }, 400);

    let existingGoal = null;
    if (goalId) {
      const { data } = await admin.from("participant_goals")
        .select("id, category_name, sort_order").eq("id", goalId).eq("participant_id", participantId).maybeSingle();
      if (!data) return json({ error: "Goal not found for this participant." }, 404);
      existingGoal = data;
    }

    const categoryChanged = existingGoal && (existingGoal.category_name || "Goals") !== categoryName;
    let sortOrder = existingGoal?.sort_order || 1;
    if (!existingGoal || categoryChanged) {
      const { data: categoryGoals } = await admin.from("participant_goals")
        .select("sort_order").eq("participant_id", participantId).eq("category_name", categoryName).eq("active", true);
      sortOrder = Math.max(0, ...(categoryGoals || []).map((item) => Number(item.sort_order) || 0)) + 1;
    }

    const values = {
      participant_id: participantId,
      participant_service_id: null,
      applicable_service_ids: validServiceIds.length === activeServiceIds.length ? null : validServiceIds,
      category_name: categoryName,
      goal_label: goalLabel,
      requires_detail: Boolean(goal.requiresDetail),
      requires_prompt_level: Boolean(goal.requiresPromptLevel),
      detail_prompt: goal.requiresDetail ? String(goal.detailPrompt || "").trim() || null : null,
      active: true,
      sort_order: sortOrder,
      ...(workerMileageToolsEnabled() && typeof goal.showInWorkerMileage === "boolean"
        ? { show_in_worker_mileage: goal.showInWorkerMileage } : {}),
    };
    const { data: saved, error } = existingGoal
      ? await admin.from("participant_goals").update(values).eq("id", goalId).eq("participant_id", participantId).select("id").single()
      : await admin.from("participant_goals").insert(values).select("id").single();
    if (error || !saved) return json({ error: error?.message || "The goal could not be verified after saving." }, 400);
    return json({ message: existingGoal ? `Goal updated under ${categoryName}.` : `Goal added under ${categoryName}.`, goalId: saved.id });
  }

  if (action === "reorder_categories") {
    const result = await saveGoalCategoryOrder(admin, participantId, body.categoryOrder);
    return json(result.body, result.status);
  }

  if (action === "rename_category") {
    const oldCategory = String(body.oldCategory || "").trim();
    const newCategory = String(body.newCategory || "").trim();
    const goalIds = [...new Set((Array.isArray(body.goalIds) ? body.goalIds : []).map(String))];
    if (!oldCategory || !newCategory || !goalIds.length) {
      return json({ error: "Choose a category and enter its new name." }, 400);
    }

    const { data: renamed, error } = await admin.from("participant_goals")
      .update({ category_name: newCategory })
      .eq("participant_id", participantId)
      .eq("active", true)
      .in("id", goalIds)
      .select("id");
    if (error) return json({ error: error.message }, 400);
    if ((renamed || []).length !== goalIds.length) {
      return json({ error: "Not every goal in this category could be updated." }, 400);
    }
    const orderSaved = await updateRenamedCategoryPosition(admin, participant, oldCategory, newCategory);
    return json({ message: orderSaved
      ? `Category renamed from ${oldCategory} to ${newCategory}.`
      : "Category renamed, but its position could not be kept. Use the category arrows to reset it." });
  }

  if (action === "remove_category") {
    const category = String(body.category || "").trim();
    const goalIds = [...new Set((Array.isArray(body.goalIds) ? body.goalIds : []).map(String))];
    if (!category || !goalIds.length) return json({ error: "Choose a category to remove." }, 400);
    if (category === "Uncategorized") return json({ error: "The Uncategorized group cannot be removed." }, 400);
    const { data: updated, error } = await admin.from("participant_goals")
      .update({ category_name: "Uncategorized" }).eq("participant_id", participantId)
      .eq("active", true).in("id", goalIds).select("id");
    if (error) return json({ error: error.message }, 400);
    if ((updated || []).length !== goalIds.length) return json({ error: "Not every goal in this category could be updated." }, 400);
    await updateRenamedCategoryPosition(admin, participant, category, null);
    return json({ message: `${category} was removed. Its goals are now uncategorized.` });
  }

  if (action === "save_outcome") {
    const outcome = body.outcome || {};
    const outcomeId = String(outcome.id || "");
    const values = {
      participant_id: participantId,
      outcome_phrase: String(outcome.phrase || "").trim() || null,
      outcome_statement: String(outcome.statement || "").trim() || null,
      outcome_action_plan: String(outcome.actionPlan || "").trim() || null,
    };
    if (!values.outcome_phrase && !values.outcome_statement && !values.outcome_action_plan) {
      return json({ error: "Enter at least one part of the outcome." }, 400);
    }
    const query = outcomeId
      ? admin.from("participant_outcomes").update(values).eq("id", outcomeId).eq("participant_id", participantId)
      : admin.from("participant_outcomes").insert(values);
    const { data: saved, error } = await query.select("id").maybeSingle();
    if (error || !saved) return json({ error: error?.message || "The outcome could not be saved." }, 400);
    return json({ message: outcomeId ? "Outcome updated." : "Outcome added.", outcomeId: saved.id });
  }

  if (action === "delete_outcome") {
    const outcomeId = String(body.outcomeId || "");
    const { data: removed, error } = await admin.from("participant_outcomes").delete()
      .eq("id", outcomeId).eq("participant_id", participantId).select("id").maybeSingle();
    if (error || !removed) return json({ error: error?.message || "The outcome could not be removed." }, 400);
    return json({ message: "Outcome removed." });
  }

  if (action === "archive_goal") {
    const goalId = String(body.goalId || "");
    const { data, error } = await admin.from("participant_goals").update({ active: false })
      .eq("id", goalId).eq("participant_id", participantId).select("id").maybeSingle();
    if (error || !data) return json({ error: error?.message || "The goal was not removed." }, 400);
    return json({ message: "Goal removed from the active template." });
  }

  if (action === "reorder_goals") {
    const goalIds = [...new Set((Array.isArray(body.goalIds) ? body.goalIds : []).map(String))];
    for (let index = 0; index < goalIds.length; index += 1) {
      const { data, error } = await admin.from("participant_goals").update({ sort_order: index + 1 })
        .eq("id", goalIds[index]).eq("participant_id", participantId).select("id").maybeSingle();
      if (error || !data) return json({ error: error?.message || "A goal could not be reordered." }, 400);
    }
    return json({ message: "Goal order saved." });
  }

  return json({ error: "Unknown participant configuration action." }, 400);
}
