"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { supabase } from "../../lib/supabase";
import { managementGoalGroups, moveCategory } from "../../lib/goal-category-order.mjs";
import GoalCategoryOrderButtons from "../components/GoalCategoryOrderButtons";
import { MileageAdmin } from "../components/Mileage";

const C = { ink: "var(--dn-text)", muted: "var(--dn-muted)", teal: "var(--dn-primary)", blue: "var(--dn-blue)", pink: "var(--dn-pink)", yellow: "var(--dn-yellow)", pale: "var(--dn-form)", border: "var(--dn-border)" };
const emptyCoordinator = { id: "", name: "", email: "", assignmentRole: "coordinator", canViewMileage: false };
const SERVICE_CATALOG = [
  { name: "In-Home and Community Supports", code: "W7060" },
  { name: "In-Home and Community Supports Enhanced", code: "W7061" },
  { name: "Companion", code: "W1726" },
  { name: "Day Respite", code: "W9798" },
  { name: "15-Minute Respite", code: "W9862" },
];
const SERVICE_CODES = Object.fromEntries(SERVICE_CATALOG.map((service) => [service.name, service.code]));
const HIDDEN_LEGACY_SERVICES = new Set(["respite"]);
const DEFAULT_PROMPT_LEVELS = [
  "Independent",
  "Verbal Prompt",
  "Gesture Prompt",
  "Modeling",
  "Partial Physical Prompt",
  "Hand Over Hand",
  "Full Physical Prompt",
];
const PROMPT_ALIASES = {
  independent: "Independent",
  verbal: "Verbal Prompt",
  "verbal prompt": "Verbal Prompt",
  gesture: "Gesture Prompt",
  gestural: "Gesture Prompt",
  "gesture prompt": "Gesture Prompt",
  model: "Modeling",
  modeling: "Modeling",
  pp: "Partial Physical Prompt",
  "partial physical": "Partial Physical Prompt",
  "partial physical prompt": "Partial Physical Prompt",
  hoh: "Hand Over Hand",
  "hand over hand": "Hand Over Hand",
  "hand over hand prompt": "Hand Over Hand",
  fp: "Full Physical Prompt",
  "full physical": "Full Physical Prompt",
  "full physical prompt": "Full Physical Prompt",
};
const button = { display: "inline-flex", alignItems: "center", justifyContent: "center", minHeight: 42, padding: "9px 15px", borderRadius: 8, border: `1px solid ${C.teal}`, background: C.teal, color: "white", fontWeight: 700, textDecoration: "none", cursor: "pointer" };
const secondary = { ...button, background: "var(--dn-legacy-panel, white)", color: C.blue, borderColor: C.border };
const input = { width: "100%", minHeight: 44, padding: "10px 12px", borderRadius: 8, border: `1px solid ${C.border}`, background: "var(--dn-legacy-panel, white)", fontSize: 16, boxSizing: "border-box" };
const card = { padding: 22, borderRadius: 14, border: `1px solid ${C.border}`, background: "var(--dn-legacy-panel, white)" };
const normalize = (value) => String(value || "").toLowerCase().trim();
function normalizePromptLevel(value) {
  const cleaned = String(value || "").trim().replace(/[–—-]/g, " ").replace(/\s+/g, " ");
  return PROMPT_ALIASES[cleaned.toLowerCase()] || cleaned;
}
function participantPromptLevels(participant) {
  const stored = Array.isArray(participant?.prompt_levels) && participant.prompt_levels.length
    ? participant.prompt_levels
    : DEFAULT_PROMPT_LEVELS;
  const normalized = stored.map(normalizePromptLevel).filter(Boolean);
  return [...new Set(normalized)];
}

export default function AdminDashboard() {
  const [checking, setChecking] = useState(true);
  const [authorized, setAuthorized] = useState(false);
  const [workspaceId, setWorkspaceId] = useState("");
  const [participants, setParticipants] = useState([]);
  const [workers, setWorkers] = useState([]);
  const [assignments, setAssignments] = useState([]);
  const [selectedId, setSelectedId] = useState("");
  const [participantSearch, setParticipantSearch] = useState("");
  const [workerSearch, setWorkerSearch] = useState("");
  const [tab, setTab] = useState("participants");
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const [savingWorker, setSavingWorker] = useState(false);
  const [resettingId, setResettingId] = useState("");
  const [sendingCleAccess, setSendingCleAccess] = useState(false);
  const [newWorker, setNewWorker] = useState({ name: "", email: "", participantId: "" });
  const [setupLink, setSetupLink] = useState("");
  const [selectedServiceNames, setSelectedServiceNames] = useState([]);
  const [savingServices, setSavingServices] = useState(false);
  const [savingContinuousNotes, setSavingContinuousNotes] = useState(false);
  const [serviceMessage, setServiceMessage] = useState("");
  const [selectedPromptLevels, setSelectedPromptLevels] = useState(DEFAULT_PROMPT_LEVELS);
  const [savingPrompts, setSavingPrompts] = useState(false);
  const [editingGoalId, setEditingGoalId] = useState("");
  const [workerMileageTools, setWorkerMileageTools] = useState(false);
  const [savingGoal, setSavingGoal] = useState(false);
  const [renamingCategory, setRenamingCategory] = useState("");
  const [categoryRenameDraft, setCategoryRenameDraft] = useState("");
  const [savingCategoryRename, setSavingCategoryRename] = useState(false);
  const [savingCategoryOrder, setSavingCategoryOrder] = useState(false);
  const [savingOutcome, setSavingOutcome] = useState(false);
  const [editingOutcomeId, setEditingOutcomeId] = useState("");
  const [outcomeDraft, setOutcomeDraft] = useState({ phrase: "", statement: "", actionPlan: "" });
  const [supportCoordinators, setSupportCoordinators] = useState([]);
  const [coordinatorAssignments, setCoordinatorAssignments] = useState([]);
  const [coordinatorForm, setCoordinatorForm] = useState(emptyCoordinator);
  const [savingCoordinator, setSavingCoordinator] = useState(false);
  const [coordinatorSetupLink, setCoordinatorSetupLink] = useState("");
  const [goalDraft, setGoalDraft] = useState({
    categoryName: "",
    goalLabel: "",
    serviceIds: [],
    requiresDetail: false,
    requiresPromptLevel: false,
    detailPrompt: "",
    showInWorkerMileage: true,
  });

  useEffect(() => {
    async function checkAccess() {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return setChecking(false);
      const { data: membership } = await supabase.from("workspace_memberships")
        .select("workspace_id, role").eq("user_id", user.id).eq("active", true)
        .in("role", ["owner", "admin"]).limit(1).maybeSingle();
      if (membership) { setWorkspaceId(membership.workspace_id); setAuthorized(true); }
      setChecking(false);
    }
    checkAccess();
  }, []);

  useEffect(() => { if (authorized && workspaceId) loadData(); }, [authorized, workspaceId]);

  async function loadData() {
    setLoading(true);
    const { data: { session } } = await supabase.auth.getSession();
    const participantResponse = await fetch("/api/admin/participant-config", {
      headers: { Authorization: `Bearer ${session?.access_token || ""}` },
      cache: "no-store",
    });
    const participantResult = await participantResponse.json();
    if (!participantResponse.ok) {
      setMessage(`Could not load participants: ${participantResult.error || "Unknown error"}`);
      setLoading(false);
      return;
    }
    const participantRows = participantResult.participants || [];
    setWorkerMileageTools(participantResult.workerMileageTools === true);
    const ids = (participantRows || []).map((row) => row.id);
    const { data: assignmentRows } = ids.length ? await supabase.from("worker_participants").select("worker_id, participant_id").in("participant_id", ids) : { data: [] };
    const { data: workerRows } = await supabase.from("workers")
      .select("id, name, email, auth_user_id, active")
      .eq("active", true)
      .order("name");
    const coordinatorResponse = await fetch("/api/admin/support-coordinators", {
      headers: { Authorization: `Bearer ${session?.access_token || ""}` }, cache: "no-store",
    });
    const coordinatorResult = await coordinatorResponse.json();
    setParticipants(participantRows || []); setAssignments(assignmentRows || []); setWorkers(workerRows || []);
    if (coordinatorResponse.ok) {
      setSupportCoordinators(coordinatorResult.coordinators || []);
      setCoordinatorAssignments(coordinatorResult.assignments || []);
    }
    setSelectedId((current) => current || participantRows?.[0]?.id || "");
    setNewWorker((current) => ({ ...current, participantId: current.participantId || participantRows?.[0]?.id || "" }));
    setLoading(false);
  }

  const filteredParticipants = useMemo(() => participants.filter((p) => !normalize(participantSearch) || normalize(p.name).includes(normalize(participantSearch))), [participants, participantSearch]);
  const filteredWorkers = useMemo(() => workers.filter((w) => !normalize(workerSearch) || normalize(`${w.name} ${w.email}`).includes(normalize(workerSearch))), [workers, workerSearch]);
  const participant = participants.find((p) => p.id === selectedId);
  const assignedWorkerIds = assignments.filter((a) => a.participant_id === selectedId).map((a) => a.worker_id);
  const assignedWorkers = workers.filter((w) => assignedWorkerIds.includes(w.id));
  const assignedCoordinatorIds = coordinatorAssignments.filter((item) => item.participant_id === selectedId).map((item) => item.support_coordinator_id);
  const assignedCoordinators = supportCoordinators.filter((item) => assignedCoordinatorIds.includes(item.id));
  const assignmentFor = id => coordinatorAssignments.find(row => row.participant_id === selectedId && row.support_coordinator_id === id);
  const editingCoordinator = assignedCoordinators.find(item => item.id === coordinatorForm.id);
  const accessOnly = Boolean(editingCoordinator && editingCoordinator.name === coordinatorForm.name.trim()
    && normalize(editingCoordinator.email) === normalize(coordinatorForm.email));
  const participantNames = (workerId) => { const ids = assignments.filter((a) => a.worker_id === workerId).map((a) => a.participant_id); return participants.filter((p) => ids.includes(p.id)).map((p) => p.name); };
  const activeParticipantServices = (participant?.participant_services || []).filter((service) => service.active && !HIDDEN_LEGACY_SERVICES.has(normalize(service.service_name)));
  const hasActiveLegacyService = (participant?.participant_services || []).some((service) => service.active && HIDDEN_LEGACY_SERVICES.has(normalize(service.service_name)));
  const savedServiceNames = activeParticipantServices.map((service) => service.service_name).sort();
  const servicesDirty = hasActiveLegacyService || JSON.stringify([...selectedServiceNames].sort()) !== JSON.stringify(savedServiceNames);

  useEffect(() => {
    setSelectedServiceNames(activeParticipantServices.map((service) => service.service_name));
    if (!editingGoalId) {
      setGoalDraft((current) => ({ ...current, serviceIds: activeParticipantServices.map((service) => service.id) }));
    }
  }, [selectedId, participant?.participant_services]);

  function toggleParticipantService(serviceName) {
    setSelectedServiceNames((current) =>
      current.includes(serviceName) ? current.filter((name) => name !== serviceName) : [...current, serviceName]
    );
  }

  async function callParticipantConfig(payload) {
    const { data: { session } } = await supabase.auth.getSession();
    const response = await fetch("/api/admin/participant-config", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session?.access_token || ""}`,
      },
      body: JSON.stringify({ participantId: participant?.id, ...payload }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "The change could not be saved.");
    return result;
  }

  async function saveParticipantServices() {
    if (!participant) return;
    if (!selectedServiceNames.length) {
      setServiceMessage("Choose at least one service for this participant.");
      return;
    }
    setSavingServices(true); setMessage(""); setServiceMessage("");
    try {
      const result = await callParticipantConfig({ action: "save_services", serviceNames: selectedServiceNames });
      setServiceMessage(`${result.message} Saved ${new Date(result.savedAt).toLocaleString()}.`);
      await loadData();
    } catch (error) {
      setServiceMessage(`Could not save services: ${error.message}`);
    } finally {
      setSavingServices(false);
    }
  }

  async function setContinuousNotes(enabled) {
    const selected = participant?.id;
    if (!selected || savingContinuousNotes) return;
    setSavingContinuousNotes(true);
    setMessage("");
    try {
      const result = await callParticipantConfig({ action: "set_continuous_notes", enabled });
      setParticipants(current => current.map(row => row.id === selected
        ? { ...row, continuous_notes_enabled: result.enabled } : row));
      setMessage(result.message);
    } catch (error) { setMessage(error.message); }
    finally { setSavingContinuousNotes(false); }
  }
  const availablePromptLevels = useMemo(() => {
    const custom = participantPromptLevels(participant).filter((level) => !DEFAULT_PROMPT_LEVELS.includes(level));
    return [...DEFAULT_PROMPT_LEVELS, ...custom];
  }, [participant]);

  useEffect(() => {
    setSelectedPromptLevels(participantPromptLevels(participant));
  }, [selectedId, participant?.prompt_levels]);

  function togglePromptLevel(level) {
    setSelectedPromptLevels((current) =>
      current.includes(level) ? current.filter((item) => item !== level) : [...current, level]
    );
  }

  async function savePromptLevels() {
    if (!participant) return;
    if (!selectedPromptLevels.length) return setMessage("Choose at least one prompt level.");
    setSavingPrompts(true); setMessage("");
    const ordered = availablePromptLevels.filter((level) => selectedPromptLevels.includes(level));
    const { error } = await supabase.from("participants").update({ prompt_levels: ordered }).eq("id", participant.id);
    setSavingPrompts(false);
    if (error) return setMessage(`Could not save prompt levels: ${error.message}`);
    setMessage(`Prompt levels saved for ${participant.name}.`);
    await loadData();
  }

  const groupedGoals = useMemo(() => managementGoalGroups(participant), [participant]);

  function clearGoalDraft() {
    setEditingGoalId("");
    setGoalDraft({ categoryName: "", goalLabel: "", serviceIds: activeParticipantServices.map((service) => service.id), requiresDetail: false, requiresPromptLevel: false, detailPrompt: "", showInWorkerMileage: true });
  }

  function editGoal(goal) {
    setEditingGoalId(goal.id);
    const activeServiceIds = activeParticipantServices.map((service) => service.id);
    const storedServiceIds = Array.isArray(goal.applicable_service_ids) && goal.applicable_service_ids.length
      ? goal.applicable_service_ids
      : goal.participant_service_id
        ? [goal.participant_service_id]
        : activeServiceIds;
    setGoalDraft({
      categoryName: goal.category_name || "Uncategorized",
      goalLabel: goal.goal_label || "",
      serviceIds: storedServiceIds.filter((id) => activeServiceIds.includes(id)),
      requiresDetail: Boolean(goal.requires_detail),
      requiresPromptLevel: Boolean(goal.requires_prompt_level),
      detailPrompt: goal.detail_prompt || "",
      showInWorkerMileage: goal.show_in_worker_mileage !== false,
    });
    document.getElementById("goal-editor")?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  async function saveGoal(event) {
    event.preventDefault();
    const categoryName = goalDraft.categoryName.trim() || "Uncategorized";
    const goalLabel = goalDraft.goalLabel.trim();
    if (!participant || !goalLabel) return setMessage("Enter the goal description.");
    if (activeParticipantServices.length && !goalDraft.serviceIds.length) {
      return setMessage("Choose at least one service for this goal.");
    }
    setSavingGoal(true); setMessage("");

    try {
      const result = await callParticipantConfig({
        action: "save_goal",
        goal: {
          id: editingGoalId || null,
          categoryName,
          goalLabel,
          serviceIds: goalDraft.serviceIds,
          requiresDetail: goalDraft.requiresDetail,
          requiresPromptLevel: goalDraft.requiresPromptLevel,
          detailPrompt: goalDraft.detailPrompt,
          ...(workerMileageTools ? { showInWorkerMileage: goalDraft.showInWorkerMileage } : {}),
        },
      });
      setMessage(result.message);
      clearGoalDraft();
      await loadData();
      window.setTimeout(() => document.getElementById("goals")?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
    } catch (error) {
      setMessage(`Could not save goal: ${error.message}`);
    } finally {
      setSavingGoal(false);
    }
  }

  async function archiveGoal(goal) {
    if (!window.confirm(`Remove “${goal.goal_label}” from the active note template?`)) return;
    try {
      const result = await callParticipantConfig({ action: "archive_goal", goalId: goal.id });
      if (editingGoalId === goal.id) clearGoalDraft();
      setMessage(result.message); await loadData();
    } catch (error) {
      setMessage(`Could not remove goal: ${error.message}`);
    }
  }

  async function moveGoalCategory(index, direction) {
    if (savingCategoryOrder || servicesDirty) return;
    const categoryOrder = moveCategory(groupedGoals, index, direction);
    if (!categoryOrder) return;
    setSavingCategoryOrder(true);
    try {
      const result = await callParticipantConfig({ action: "reorder_categories", categoryOrder });
      await loadData();
      setMessage(result.message);
    } catch (error) {
      setMessage(`Could not reorder goal categories: ${error.message}`);
    } finally {
      setSavingCategoryOrder(false);
    }
  }

  async function moveGoal(category, goalId, direction) {
    const group = groupedGoals.find((item) => item.category === category);
    if (!group) return;
    const currentIndex = group.goals.findIndex((goal) => goal.id === goalId);
    const nextIndex = currentIndex + direction;
    if (currentIndex < 0 || nextIndex < 0 || nextIndex >= group.goals.length) return;
    const reordered = [...group.goals];
    [reordered[currentIndex], reordered[nextIndex]] = [reordered[nextIndex], reordered[currentIndex]];
    try {
      await callParticipantConfig({ action: "reorder_goals", goalIds: reordered.map((goal) => goal.id) });
      await loadData();
    } catch (error) {
      setMessage(`Could not reorder goals: ${error.message}`);
    }
  }

  async function renameCategory(event, group) {
    event.preventDefault();
    const newCategory = categoryRenameDraft.trim();
    if (!newCategory) return setMessage("Enter a category name.");
    if (newCategory.toLocaleLowerCase() === group.category.toLocaleLowerCase()) {
      setRenamingCategory("");
      setCategoryRenameDraft("");
      return;
    }

    setSavingCategoryRename(true); setMessage("");
    try {
      const result = await callParticipantConfig({
        action: "rename_category",
        oldCategory: group.category,
        newCategory,
        goalIds: group.goals.map((goal) => goal.id),
      });
      if (goalDraft.categoryName.trim().toLocaleLowerCase() === group.category.toLocaleLowerCase()) {
        setGoalDraft((current) => ({ ...current, categoryName: newCategory }));
      }
      setRenamingCategory("");
      setCategoryRenameDraft("");
      setMessage(result.message);
      await loadData();
    } catch (error) {
      setMessage(`Could not rename category: ${error.message}`);
    } finally {
      setSavingCategoryRename(false);
    }
  }

  async function removeCategory(group) {
    if (!window.confirm(`Remove the category “${group.category}”? Its goals will stay on the note under Uncategorized.`)) return;
    try {
      const result = await callParticipantConfig({ action: "remove_category", category: group.category, goalIds: group.goals.map((goal) => goal.id) });
      if (goalDraft.categoryName.trim().toLocaleLowerCase() === group.category.toLocaleLowerCase()) {
        setGoalDraft((current) => ({ ...current, categoryName: "Uncategorized" }));
      }
      setMessage(result.message); await loadData();
    } catch (error) { setMessage(`Could not remove category: ${error.message}`); }
  }

  function editOutcome(outcome) {
    setEditingOutcomeId(outcome.id);
    setOutcomeDraft({ phrase: outcome.outcome_phrase || "", statement: outcome.outcome_statement || "", actionPlan: outcome.outcome_action_plan || "" });
  }
  function clearOutcome() {
    setEditingOutcomeId(""); setOutcomeDraft({ phrase: "", statement: "", actionPlan: "" });
  }
  async function saveOutcome(event) {
    event.preventDefault(); setSavingOutcome(true); setMessage("");
    try {
      const result = await callParticipantConfig({ action: "save_outcome", outcome: { id: editingOutcomeId || null, ...outcomeDraft } });
      clearOutcome(); setMessage(result.message); await loadData();
    } catch (error) { setMessage(`Could not save outcome: ${error.message}`); }
    finally { setSavingOutcome(false); }
  }
  async function deleteOutcome(outcome) {
    if (!window.confirm("Remove this outcome? This does not remove any goals or service notes.")) return;
    try {
      const result = await callParticipantConfig({ action: "delete_outcome", outcomeId: outcome.id });
      if (editingOutcomeId === outcome.id) clearOutcome(); setMessage(result.message); await loadData();
    } catch (error) { setMessage(`Could not remove outcome: ${error.message}`); }
  }

  async function callCoordinator(payload) {
    const { data: { session } } = await supabase.auth.getSession();
    const response = await fetch("/api/admin/support-coordinators", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token || ""}` },
      body: JSON.stringify({ participantId: participant?.id, ...payload }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Support Coordinator access could not be updated.");
    return result;
  }
  async function assignCoordinator(event) {
    event.preventDefault(); setSavingCoordinator(true); setCoordinatorSetupLink(""); setMessage("");
    try {
      const { id, ...values } = coordinatorForm;
      const result = await callCoordinator({ action: accessOnly ? "update_access" : "assign", coordinatorId: id || null, ...values });
      setMessage(result.warning ? `${result.message} (${result.warning})` : result.message);
      setCoordinatorSetupLink(result.setupLink || ""); setCoordinatorForm(emptyCoordinator); await loadData();
    } catch (error) { setMessage(error.message); }
    finally { setSavingCoordinator(false); }
  }
  function chooseCoordinator(coordinator) {
    const prior = coordinator ? assignmentFor(coordinator.id) : null;
    setCoordinatorForm(coordinator ? { id: coordinator.id, name: coordinator.name, email: coordinator.email,
      assignmentRole: prior?.assignment_role || "coordinator", canViewMileage: prior?.can_view_mileage === true } : emptyCoordinator);
    setCoordinatorSetupLink("");
  }
  async function coordinatorAction(action, coordinator) {
    setSavingCoordinator(true); setCoordinatorSetupLink(""); setMessage("");
    try {
      const result = await callCoordinator({ action, coordinatorId: coordinator.id });
      setMessage(result.warning ? `${result.message} (${result.warning})` : result.message);
      setCoordinatorSetupLink(result.setupLink || ""); await loadData();
    } catch (error) { setMessage(error.message); }
    finally { setSavingCoordinator(false); }
  }

  async function addAndInvite(event) {
    event.preventDefault(); setMessage(""); setSetupLink("");
    if (!newWorker.name.trim() || !newWorker.email.trim() || !newWorker.participantId) return setMessage("Enter the worker's name and email, then choose a participant.");
    setSavingWorker(true);
    const { data: { session } } = await supabase.auth.getSession();
    const response = await fetch("/api/admin/invite-worker", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token || ""}` }, body: JSON.stringify(newWorker) });
    const result = await response.json(); setSavingWorker(false);
    if (!response.ok) return setMessage(result.error || "The worker could not be added.");
    setMessage(result.warning ? `${result.message} (${result.warning})` : result.message); setSetupLink(result.setupLink || "");
    setNewWorker({ name: "", email: "", participantId: newWorker.participantId }); await loadData();
  }

  async function resetPassword(worker) {
    setMessage(""); setSetupLink(""); setResettingId(worker.id);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const response = await fetch("/api/admin/reset-worker-password", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token || ""}` }, body: JSON.stringify({ workerId: worker.id }) });
      const result = await response.json();
      setMessage(response.ok ? (result.warning ? `${result.message} (${result.warning})` : result.message) : result.error || "Password help failed.");
      if (response.ok) setSetupLink(result.resetLink || "");
    } catch {
      setMessage("Password help could not be sent. Please try again.");
    } finally {
      setResettingId("");
    }
  }

  async function resendSetup(worker) {
    if (!worker.email) return setMessage(`${worker.name} does not have an email address saved yet.`);
    setMessage(""); setSetupLink(""); setResettingId(worker.id);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const response = await fetch("/api/admin/invite-worker", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token || ""}` },
        body: JSON.stringify({ workerId: worker.id, participantId: selectedId, email: worker.email }),
      });
      const result = await response.json();
      setMessage(response.ok ? (result.warning ? `${result.message} (${result.warning})` : result.message) : result.error || "Setup help failed.");
      if (response.ok) { setSetupLink(result.setupLink || ""); await loadData(); }
    } catch {
      setMessage("Setup help could not be sent. Please try again.");
    } finally {
      setResettingId("");
    }
  }

  async function sendCleAccess() {
    if (!participant?.cle_email) return setMessage(`Add a CLE email for ${participant?.name || "this participant"} first.`);
    setMessage(""); setSetupLink(""); setSendingCleAccess(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const response = await fetch("/api/admin/invite-cle", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token || ""}` },
        body: JSON.stringify({ participantId: participant.id }),
      });
      const result = await response.json();
      if (!response.ok) return setMessage(result.error || "CLE access help could not be sent.");
      setMessage(result.warning ? `${result.message} (${result.warning})` : result.message);
      setSetupLink(result.setupLink || "");
      await loadData();
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch {
      setMessage("CLE access help could not be sent. Please try again.");
    } finally {
      setSendingCleAccess(false);
    }
  }

  async function signOut() { await supabase.auth.signOut(); window.location.href = "/login"; }

  if (checking) return <main style={{ padding: 30 }}>Checking access…</main>;
  if (!authorized) return <main style={{ maxWidth: 620, margin: "70px auto", padding: 24 }}><h1>Administrator access required</h1><p>Please sign in with your DreamNote administrator account.</p><Link href="/login" style={button}>Go to sign in</Link></main>;

  return <main className="dn-workspace" style={{ maxWidth: 1180, margin: "0 auto", padding: "34px 20px 70px", color: C.ink }}>
    <header style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 20, marginBottom: 26 }}><h1 style={{ margin: 0 }}>Administrator</h1><button onClick={signOut} style={secondary}>Sign Out</button></header>
    {message && <div role="status" style={{ padding: 14, marginBottom: 18, borderRadius: 9, background: "var(--dn-warm-panel, #fff8df)", border: "1px solid #ead58a" }}>{message}</div>}
    {setupLink && <div style={{ ...card, marginBottom: 18, background: "var(--dn-yellow-pale)", borderColor: C.yellow }}><strong>Backup access link</strong><p style={{ color: C.muted, margin: "6px 0 10px" }}>Copy this link and send it directly if the email is filtered or its button is not clickable.</p><textarea readOnly value={setupLink} rows={3} style={{ ...input, resize: "vertical" }} /><button type="button" onClick={() => navigator.clipboard.writeText(setupLink)} style={{ ...secondary, marginTop: 8 }}>Copy Link</button></div>}
    <nav className="dn-admin-nav" aria-label="Administrator sections" style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 22 }}>
      <button aria-pressed={tab === "participants"} onClick={() => setTab("participants")} style={{ ...secondary, ...(tab === "participants" ? { background: C.teal, color: "white" } : {}) }}>Participants</button>
      <button aria-pressed={tab === "workers"} onClick={() => setTab("workers")} style={{ ...secondary, ...(tab === "workers" ? { background: C.teal, color: "white" } : {}) }}>Workers</button>
      <Link href="/admin/tools" style={secondary}>Advanced Tools</Link>
    </nav>

    {tab === "participants" && <section className="admin-grid">
      <aside style={{ ...card, padding: 16 }}><h2 style={{ marginTop: 0 }}>Participants</h2><input aria-label="Search participants" value={participantSearch} onChange={(e) => setParticipantSearch(e.target.value)} placeholder="Search participants" style={input} /><div className="dn-participant-list" style={{ marginTop: 12, maxHeight: 570, overflowY: "auto", display: "grid", gap: 7 }}>{filteredParticipants.map((p) => <button key={p.id} aria-pressed={p.id === selectedId} onClick={() => { setSelectedId(p.id); clearGoalDraft(); chooseCoordinator(null); }} style={{ textAlign: "left", padding: 12, borderRadius: 8, cursor: "pointer", fontWeight: 700, border: `1px solid ${p.id === selectedId ? C.teal : C.border}`, color: C.ink, background: p.id === selectedId ? C.pale : "var(--dn-legacy-panel, white)" }}>{p.name}</button>)}{!filteredParticipants.length && <p style={{ color: C.muted }}>No participants found.</p>}</div></aside>
      <div>{loading ? <p>Loading participant…</p> : participant ? <>
        <section style={card}><div className="dn-participant-heading"><h2 style={{ fontSize: 30, margin: "0 0 4px" }}>{participant.name}</h2>
          <CleAccountDetails key={participant.id} participant={participant} saveName={async (cleName, clePplId) => {
            const result = await callParticipantConfig({ action: "save_cle_contact_name", cleName, clePplId,
              cleEmail: participant.cle_email, cleAccountId: participant.cle_auth_user_id });
            setParticipants(current => current.map(row => row.id === participant.id
              ? { ...row, cle_contact_name: result.cleName, cle_ppl_id: result.clePplId } : row));
            return result;
          }} />
        </div>
          <div className="dn-stats" style={{ margin: "20px 0" }}><Summary value={assignedWorkers.length} label="Assigned workers" /><Summary value={(participant.participant_goals || []).filter((g) => g.active).length} label="Active goals" /><Summary value={(participant.participant_services || []).filter((s) => s.active).length || (participant.service_name ? 1 : 0)} label="Services" /></div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}><Link href="#goals" style={button}>Manage Goals</Link><Link href={`/admin/cle-preview/${participant.id}`} style={secondary}>View as CLE</Link><Link href={`/note-template/${participant.id}?returnTo=${encodeURIComponent("/admin")}`} style={secondary}>View Blank Note</Link>{participant.cle_email && <button type="button" onClick={sendCleAccess} disabled={sendingCleAccess} style={{ ...secondary, opacity: sendingCleAccess ? .6 : 1 }}>{sendingCleAccess ? "Preparing CLE link…" : participant.cle_auth_user_id ? "Send CLE Password Help" : "Send CLE Setup Link"}</button>}</div>
        </section>
        <details open style={{ ...card, marginTop: 18 }}>
          <summary style={summaryStyle}>Services</summary>
          <p style={{ color: C.muted, marginTop: 0 }}>Choose the services {participant.name} receives. Workers will select one of these when starting a note.</p>
          <div style={{ display: "grid", gap: 8, maxWidth: 650 }}>
            {[...new Set([...SERVICE_CATALOG.map((service) => service.name), ...(participant.participant_services || []).map((service) => service.service_name)])].filter((serviceName) => !HIDDEN_LEGACY_SERVICES.has(normalize(serviceName))).map((serviceName) => <label key={serviceName} style={{ display: "flex", alignItems: "center", gap: 11, padding: "10px 12px", borderRadius: 9, border: `1px solid ${selectedServiceNames.includes(serviceName) ? C.blue : C.border}`, background: selectedServiceNames.includes(serviceName) ? "var(--dn-blue-pale)" : "var(--dn-legacy-panel, white)", cursor: "pointer" }}>
              <input type="checkbox" checked={selectedServiceNames.includes(serviceName)} onChange={() => toggleParticipantService(serviceName)} />
              <strong>{serviceName}</strong>
              {SERVICE_CODES[serviceName] && <span style={{ marginLeft: "auto", color: C.muted, fontWeight: 700 }}>{SERVICE_CODES[serviceName]}</span>}
            </label>)}
          </div>
          <button onClick={saveParticipantServices} disabled={savingServices || !selectedServiceNames.length || !servicesDirty} style={{ ...button, marginTop: 14, opacity: savingServices || !selectedServiceNames.length || !servicesDirty ? .55 : 1 }}>{savingServices ? "Saving…" : servicesDirty ? "Save Services" : "Services Saved"}</button>
          {serviceMessage && <div role="status" style={{ marginTop: 12, padding: 12, borderRadius: 8, background: serviceMessage.startsWith("Could not") ? "#fff0f0" : "var(--dn-good-panel, #e8faf3)", border: `1px solid ${serviceMessage.startsWith("Could not") ? "#d88" : C.teal}`, fontWeight: 700 }}>{serviceMessage}</div>}
          {!selectedServiceNames.length && <p style={{ color: "var(--dn-error, #9b2c2c)", fontWeight: 700 }}>At least one service is required.</p>}
          {servicesDirty && selectedServiceNames.length > 0 && <p style={{ padding: 10, borderRadius: 8, background: "var(--dn-yellow-pale)", color: C.ink, fontWeight: 700 }}>Save these service changes before adding or editing goals.</p>}
          <div style={{ marginTop: 16, paddingTop: 12, borderTop: `1px solid ${C.border}` }}>
            <label style={checkLabel}><input type="checkbox" checked={participant.continuous_notes_enabled === true}
              disabled={savingContinuousNotes} onChange={e => setContinuousNotes(e.target.checked)} /> Allow back-to-back service blocks in one note</label>
            <small style={{ color: C.muted }}>For workers recording continuous In-Home and Community Supports or Companion services with this participant.</small>
          </div>
        </details>
        <details open id="goals" style={{ ...card, marginTop: 18, scrollMarginTop: 20 }}>
          <summary style={summaryStyle}>Goals</summary>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}><p style={{ color: C.muted, margin: "5px 0 0" }}>Goals are grouped by category. Use the arrows to change their order inside a category.</p><button disabled={servicesDirty} onClick={() => { clearGoalDraft(); document.getElementById("goal-editor")?.scrollIntoView({ behavior: "smooth", block: "center" }); }} style={{ ...button, opacity: servicesDirty ? .5 : 1 }}>Add Goal</button></div>
          {servicesDirty && <p style={{ padding: 10, borderRadius: 8, background: "var(--dn-yellow-pale)", fontWeight: 700 }}>Save the Services section above before changing goals.</p>}
          <div style={{ display: "grid", gap: 14, marginTop: 18 }}>
            {groupedGoals.map((group, categoryIndex) => <section className="dn-goal-category" key={group.category} style={{ border: `1px solid ${C.border}`, borderRadius: 11, overflow: "hidden" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "9px 12px 9px 14px", background: "var(--dn-warm-panel, #fff7cf)", borderLeft: `6px solid ${C.pink}` }}><h3 style={{ margin: 0, color: C.blue }}>{group.category}</h3><div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}><GoalCategoryOrderButtons category={group.category} index={categoryIndex} count={groupedGoals.length} disabled={savingCategoryOrder || savingCategoryRename || servicesDirty} onMove={(direction) => moveGoalCategory(categoryIndex, direction)} style={smallButton} /><button type="button" disabled={servicesDirty || savingCategoryRename} onClick={() => { setRenamingCategory(group.category); setCategoryRenameDraft(group.category); }} style={{ ...smallButton, opacity: servicesDirty || savingCategoryRename ? .45 : 1 }}>Rename</button>{group.category !== "Uncategorized" && <button type="button" disabled={servicesDirty} onClick={() => removeCategory(group)} style={{ ...smallButton, color: "var(--dn-error, #9b2c2c)", opacity: servicesDirty ? .45 : 1 }}>Remove Category</button>}</div></div>
              {renamingCategory === group.category && <form onSubmit={(event) => renameCategory(event, group)} style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, padding: "10px 14px", background: "var(--dn-pink-pale)", borderTop: `1px solid ${C.border}` }}><label style={{ fontWeight: 700 }}>New category name</label><input autoFocus value={categoryRenameDraft} onChange={(event) => setCategoryRenameDraft(event.target.value)} style={{ ...input, flex: "1 1 240px", width: "auto" }} /><button type="submit" disabled={savingCategoryRename || !categoryRenameDraft.trim()} style={{ ...smallButton, background: C.teal, color: "white" }}>{savingCategoryRename ? "Saving…" : "Save"}</button><button type="button" onClick={() => { setRenamingCategory(""); setCategoryRenameDraft(""); }} style={smallButton}>Cancel</button></form>}
              {group.goals.map((goal, index) => {
                const applicableIds = Array.isArray(goal.applicable_service_ids) && goal.applicable_service_ids.length
                  ? goal.applicable_service_ids
                  : goal.participant_service_id
                    ? [goal.participant_service_id]
                    : [];
                const applicableNames = applicableIds.length
                  ? (participant.participant_services || []).filter((service) => applicableIds.includes(service.id)).map((service) => service.service_name)
                  : [];
                return <article key={goal.id} style={{ padding: 14, borderTop: index ? `1px solid ${C.border}` : "none" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}><div><strong>{goal.goal_label}</strong><div style={{ color: C.blue, fontSize: 13, fontWeight: 700, marginTop: 4 }}>{applicableIds.length ? applicableNames.join(" · ") || "No active services" : "All services"}</div>{goal.requires_prompt_level && <span style={tag}>Prompt level</span>}{goal.requires_detail && <span style={tag}>Written detail</span>}</div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}><button aria-label={`Move ${goal.goal_label} up`} disabled={index === 0 || servicesDirty} onClick={() => moveGoal(group.category, goal.id, -1)} style={{ ...smallButton, opacity: index === 0 || servicesDirty ? .4 : 1 }}>↑</button><button aria-label={`Move ${goal.goal_label} down`} disabled={index === group.goals.length - 1 || servicesDirty} onClick={() => moveGoal(group.category, goal.id, 1)} style={{ ...smallButton, opacity: index === group.goals.length - 1 || servicesDirty ? .4 : 1 }}>↓</button><button disabled={servicesDirty} onClick={() => editGoal(goal)} style={{ ...smallButton, opacity: servicesDirty ? .4 : 1 }}>Edit</button><button disabled={servicesDirty} onClick={() => archiveGoal(goal)} style={{ ...smallButton, color: "var(--dn-error, #9b2c2c)", opacity: servicesDirty ? .4 : 1 }}>Remove</button></div>
                  </div>
                </article>;
              })}
            </section>)}
            {!groupedGoals.length && <p style={{ padding: 16, borderRadius: 9, background: C.pale, color: C.muted }}>No active goals yet.</p>}
          </div>

          <form id="goal-editor" onSubmit={saveGoal} style={{ marginTop: 20, padding: 18, borderRadius: 11, background: C.pale, scrollMarginTop: 20 }}>
            <h3 style={{ marginTop: 0 }}>{editingGoalId ? "Edit Goal" : "Add Goal"}</h3>
            <datalist id="participant-goal-categories">{groupedGoals.map((group) => <option key={group.category} value={group.category} />)}</datalist>
            <div className="goal-fields"><Field label="Category"><span style={{ color: C.muted, fontSize: 14, lineHeight: 1.4, whiteSpace: "normal" }}>Choose an existing category from the suggestions, or type a new category.</span><input list="participant-goal-categories" value={goalDraft.categoryName} onChange={(e) => setGoalDraft({ ...goalDraft, categoryName: e.target.value })} placeholder="Select or type a category" style={input} /></Field><Field label="Goal"><textarea value={goalDraft.goalLabel} onChange={(e) => setGoalDraft({ ...goalDraft, goalLabel: e.target.value })} rows={3} style={{ ...input, resize: "vertical" }} /></Field></div>
            {activeParticipantServices.length > 0 && <fieldset style={{ margin: "0 0 14px", padding: 14, borderRadius: 9, border: `1px solid ${C.border}` }}><legend style={{ fontWeight: 800 }}>Services for this goal</legend><p style={{ color: C.muted, marginTop: 0 }}>All services are selected by default. Uncheck any service where this goal should not appear.</p><div style={{ display: "grid", gap: 8 }}>{activeParticipantServices.map((service) => <label key={service.id} style={{ display: "flex", alignItems: "center", gap: 9 }}><input type="checkbox" checked={goalDraft.serviceIds.includes(service.id)} onChange={(e) => setGoalDraft({ ...goalDraft, serviceIds: e.target.checked ? [...goalDraft.serviceIds, service.id] : goalDraft.serviceIds.filter((id) => id !== service.id) })} /><span>{service.service_name}{SERVICE_CODES[service.service_name] ? ` · ${SERVICE_CODES[service.service_name]}` : ""}</span></label>)}</div>{!goalDraft.serviceIds.length && <p style={{ color: "var(--dn-error, #9b2c2c)", fontWeight: 700, marginBottom: 0 }}>Choose at least one service.</p>}</fieldset>}
            <label style={checkLabel}><input type="checkbox" checked={goalDraft.requiresPromptLevel} onChange={(e) => setGoalDraft({ ...goalDraft, requiresPromptLevel: e.target.checked })} /> Ask the worker to select a prompt level</label>
            <label style={checkLabel}><input type="checkbox" checked={goalDraft.requiresDetail} onChange={(e) => setGoalDraft({ ...goalDraft, requiresDetail: e.target.checked })} /> Ask the worker for written details</label>
            {goalDraft.requiresDetail && <Field label="Detail question"><input value={goalDraft.detailPrompt} onChange={(e) => setGoalDraft({ ...goalDraft, detailPrompt: e.target.value })} placeholder="What should the worker describe?" style={input} /></Field>}
            {workerMileageTools && <div style={{ marginBottom: 14 }}>
              <label style={{ ...checkLabel, marginBottom: 0 }}><input type="checkbox" checked={goalDraft.showInWorkerMileage}
                aria-describedby="goal-mileage-explanation"
                onChange={(e) => setGoalDraft({ ...goalDraft, showInWorkerMileage: e.target.checked })} /> Show in standalone mileage logs</label>
              <small id="goal-mileage-explanation" style={{ color: C.muted }}>Controls whether workers and CLEs can pick this goal as a trip purpose on a mileage-only log. Service notes are unchanged.</small>
            </div>}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}><button type="submit" disabled={savingGoal || servicesDirty} style={{ ...button, opacity: savingGoal || servicesDirty ? .6 : 1 }}>{savingGoal ? "Saving…" : editingGoalId ? "Save Changes" : "Add Goal"}</button>{editingGoalId && <button type="button" onClick={clearGoalDraft} style={secondary}>Cancel</button>}</div>
          </form>
        </details>
        <details style={{ ...card, marginTop: 18 }}>
          <summary style={summaryStyle}>Prompt Levels</summary>
          <p style={{ color: C.muted, marginTop: 0 }}>Choose which prompt levels workers can select for {participant.name}. They appear in this hierarchy whenever a goal requires a prompt level.</p>
          <div style={{ display: "grid", gap: 8, maxWidth: 620 }}>
            {availablePromptLevels.map((level, index) => <label key={level} style={{ display: "flex", alignItems: "center", gap: 11, padding: "10px 12px", borderRadius: 9, border: `1px solid ${selectedPromptLevels.includes(level) ? C.pink : C.border}`, background: selectedPromptLevels.includes(level) ? "var(--dn-pink-pale)" : "var(--dn-legacy-panel, white)", cursor: "pointer" }}>
              <input type="checkbox" checked={selectedPromptLevels.includes(level)} onChange={() => togglePromptLevel(level)} />
              <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", minWidth: 27, height: 27, borderRadius: 14, background: selectedPromptLevels.includes(level) ? C.yellow : C.pale, color: C.ink, fontSize: 13, fontWeight: 800 }}>{index + 1}</span>
              <strong>{level}</strong>
            </label>)}
          </div>
          <button onClick={savePromptLevels} disabled={savingPrompts || !selectedPromptLevels.length} style={{ ...button, marginTop: 14, opacity: savingPrompts || !selectedPromptLevels.length ? .55 : 1 }}>{savingPrompts ? "Saving…" : "Save Prompt Levels"}</button>
          {!selectedPromptLevels.length && <p style={{ color: "var(--dn-error, #9b2c2c)", fontWeight: 700 }}>At least one prompt level is required.</p>}
        </details>
        <details style={{ ...card, marginTop: 18 }}>
          <summary style={summaryStyle}>Support Coordinator Access</summary>
          <p style={{ color: C.muted }}>Assign a coordinator or a supervisor to this participant. Both can download submitted notes. Signed mileage logs are a separate permission. They cannot see drafts or change participant settings.</p>
          {assignedCoordinators.map((coordinator) => <article key={coordinator.id} style={{ padding: "12px 0", borderBottom: `1px solid ${C.border}` }}><strong>{coordinator.name}</strong><div style={{ color: C.muted }}>{coordinator.email}</div><div style={{ color: C.muted }}>{assignmentFor(coordinator.id)?.assignment_role === "supervisor" ? "Supervisor" : "Coordinator"}{assignmentFor(coordinator.id)?.can_view_mileage ? " · Signed mileage access" : ""}</div><div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}><button type="button" disabled={savingCoordinator} onClick={() => chooseCoordinator(coordinator)} style={secondary}>Edit Access</button>{coordinator.auth_user_id && <button disabled={savingCoordinator} onClick={() => coordinatorAction("send_help", coordinator)} style={secondary}>Send Password Help</button>}<button disabled={savingCoordinator} onClick={() => window.confirm(`Remove ${coordinator.name}'s access to ${participant.name}?`) && coordinatorAction("remove_access", coordinator)} style={{ ...secondary, color: "var(--dn-error, #9b2c2c)" }}>Remove Access</button></div></article>)}
          {!assignedCoordinators.length && <p style={{ color: C.muted }}>No Support Coordinator has access yet.</p>}
          <form onSubmit={assignCoordinator} style={{ marginTop: 15, padding: 15, borderRadius: 10, background: C.pale }}>
            <h3 style={{ marginTop: 0 }}>{editingCoordinator ? "Edit Coordinator Access" : "Assign a Coordinator or Supervisor"}</h3>
            {coordinatorForm.id && <p>Editing this existing coordinator preserves their participant assignments. Changing their email updates their login access for all assigned participants.</p>}
            {supportCoordinators.length > 0 && <Field label="Use an existing account (optional)"><select value={coordinatorForm.id} onChange={(e) => chooseCoordinator(supportCoordinators.find((item) => item.id === e.target.value))} style={input}><option value="">Enter a new account below</option>{supportCoordinators.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.email}</option>)}</select></Field>}
            <Field label="Name"><input value={coordinatorForm.name} onChange={(e) => setCoordinatorForm({ ...coordinatorForm, name: e.target.value })} style={input} /></Field>
            <Field label="Email"><input type="email" value={coordinatorForm.email} onChange={(e) => setCoordinatorForm({ ...coordinatorForm, email: e.target.value })} style={input} /></Field>
            <Field label="Role for this participant"><select value={coordinatorForm.assignmentRole} onChange={(e) => setCoordinatorForm({ ...coordinatorForm, assignmentRole: e.target.value })} style={input}><option value="coordinator">Support Coordinator</option><option value="supervisor">Support Coordinator Supervisor</option></select></Field>
            <label style={checkLabel}><input type="checkbox" checked={coordinatorForm.canViewMileage} onChange={(e) => setCoordinatorForm({ ...coordinatorForm, canViewMileage: e.target.checked })} /> Allow access to signed mileage PDFs for this participant</label>
            <button disabled={savingCoordinator || !coordinatorForm.name.trim() || !coordinatorForm.email.trim()} style={button}>{savingCoordinator ? "Saving access…" : accessOnly ? "Save Access" : "Assign & Send Setup Link"}</button>
            {coordinatorSetupLink && <div style={{ marginTop: 14 }}><strong>Backup link</strong><textarea readOnly value={coordinatorSetupLink} rows={3} style={{ ...input, marginTop: 6 }} /><button type="button" onClick={() => navigator.clipboard.writeText(coordinatorSetupLink)} style={{ ...secondary, marginTop: 7 }}>Copy Link</button></div>}
          </form>
        </details>
        <details style={{ ...card, marginTop: 18 }}><summary style={summaryStyle}>Assigned Workers</summary>
          {assignedWorkers.length ? assignedWorkers.map((w) => <div key={w.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12, padding: "13px 0", borderBottom: `1px solid ${C.border}` }}>
            <div><strong>{w.name}</strong><div style={{ color: C.muted }}>{w.email || "No email account linked"}</div><div style={{ color: w.auth_user_id ? C.teal : "#9b6500", fontSize: 13, fontWeight: 700, marginTop: 3 }}>{w.auth_user_id ? "Email/password account linked" : "Setup not completed"}</div></div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <Link href={`/note-template/${participant.id}?workerId=${encodeURIComponent(w.id)}&returnTo=%2Fadmin`} style={secondary}>View as worker</Link>
              {w.email && <button onClick={() => w.auth_user_id ? resetPassword(w) : resendSetup(w)} disabled={resettingId === w.id} style={secondary}>{resettingId === w.id ? "Preparing link…" : w.auth_user_id ? "Send Password Help" : "Send Setup Link"}</button>}
            </div>
          </div>) : <p style={{ color: C.muted }}>No workers assigned.</p>}
          <button onClick={() => { setTab("workers"); setNewWorker((current) => ({ ...current, participantId: participant.id })); }} style={{ ...button, marginTop: 14 }}>Add a Worker</button>
        </details>
        <MileageAdmin key={participant.id} participantId={participant.id} participantName={participant.name} workers={assignedWorkers} />
        <details style={{ ...card, marginTop: 18 }}>
          <summary style={summaryStyle}>Outcomes</summary>
          <p style={{ color: C.muted }}>A participant may have more than one outcome.</p>
          <div style={{ display: "grid", gap: 10 }}>
            {(participant.participant_outcomes || []).map((outcome) => <article key={outcome.id} style={{ padding: 14, border: `1px solid ${C.border}`, borderRadius: 10, background: C.pale }}>
              <strong>{outcome.outcome_phrase || "Outcome"}</strong>
              {outcome.outcome_statement && <p style={{ whiteSpace: "pre-wrap" }}>{outcome.outcome_statement}</p>}
              {outcome.outcome_action_plan && <p style={{ whiteSpace: "pre-wrap", color: C.muted }}>{outcome.outcome_action_plan}</p>}
              <div style={{ display: "flex", gap: 8 }}><button onClick={() => editOutcome(outcome)} style={smallButton}>Edit</button><button onClick={() => deleteOutcome(outcome)} style={{ ...smallButton, color: "var(--dn-error, #9b2c2c)" }}>Remove</button></div>
            </article>)}
            {!participant.participant_outcomes?.length && <p style={{ color: C.muted }}>No outcomes have been added.</p>}
          </div>
          <form onSubmit={saveOutcome} style={{ marginTop: 16, padding: 16, borderRadius: 10, background: "var(--dn-blue-pale)" }}>
            <h3 style={{ marginTop: 0 }}>{editingOutcomeId ? "Edit Outcome" : "Add Outcome"}</h3>
            <Field label="Outcome phrase"><input value={outcomeDraft.phrase} onChange={(e) => setOutcomeDraft({ ...outcomeDraft, phrase: e.target.value })} style={input} /></Field>
            <Field label="Outcome statement"><textarea value={outcomeDraft.statement} onChange={(e) => setOutcomeDraft({ ...outcomeDraft, statement: e.target.value })} rows={3} style={{ ...input, resize: "vertical" }} /></Field>
            <Field label="Action plan"><textarea value={outcomeDraft.actionPlan} onChange={(e) => setOutcomeDraft({ ...outcomeDraft, actionPlan: e.target.value })} rows={3} style={{ ...input, resize: "vertical" }} /></Field>
            <div style={{ display: "flex", gap: 8 }}><button disabled={savingOutcome} style={button}>{savingOutcome ? "Saving…" : editingOutcomeId ? "Save Changes" : "Add Outcome"}</button>{editingOutcomeId && <button type="button" onClick={clearOutcome} style={secondary}>Cancel</button>}</div>
          </form>
        </details>
      </> : <p>Select a participant.</p>}</div>
    </section>}

    {tab === "workers" && <section className="worker-grid">
      <form onSubmit={addAndInvite} style={{ ...card, alignSelf: "start", background: C.pale }}><h2 style={{ marginTop: 0 }}>Add & Invite Worker</h2><p style={{ color: C.muted }}>Create the account, assign the participant, and send one setup link.</p>
        <Field label="Worker name"><input value={newWorker.name} onChange={(e) => setNewWorker({ ...newWorker, name: e.target.value })} style={input} /></Field>
        <Field label="Email"><input type="email" value={newWorker.email} onChange={(e) => setNewWorker({ ...newWorker, email: e.target.value })} style={input} /></Field>
        <Field label="Participant"><select value={newWorker.participantId} onChange={(e) => setNewWorker({ ...newWorker, participantId: e.target.value })} style={input}><option value="">Choose participant</option>{participants.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
        <button type="submit" disabled={savingWorker} style={{ ...button, width: "100%", opacity: savingWorker ? .6 : 1 }}>{savingWorker ? "Creating access…" : "Create Access & Send Link"}</button>
        {setupLink && <div style={{ marginTop: 16 }}><strong>Backup setup link</strong><p style={{ color: C.muted, fontSize: 14 }}>Copy this if the email is filtered or its button is not clickable.</p><textarea readOnly value={setupLink} rows={4} style={{ ...input, resize: "vertical" }} /><button type="button" onClick={() => navigator.clipboard.writeText(setupLink)} style={{ ...secondary, marginTop: 8 }}>Copy Link</button></div>}
      </form>
      <div style={card}><h2 style={{ marginTop: 0 }}>Worker Directory</h2><input value={workerSearch} onChange={(e) => setWorkerSearch(e.target.value)} placeholder="Search workers by name or email" style={input} /><div style={{ marginTop: 12, maxHeight: 650, overflowY: "auto" }}>{filteredWorkers.map((w) => <article key={w.id} style={{ padding: "14px 4px", borderBottom: `1px solid ${C.border}` }}><strong style={{ fontSize: 18 }}>{w.name}</strong><div style={{ color: C.muted }}>{w.email || "No email account linked"}</div><div style={{ margin: "5px 0 10px", fontSize: 14 }}>Participants: {participantNames(w.id).join(", ") || "None"}</div>{w.auth_user_id && w.email && <button onClick={() => resetPassword(w)} disabled={resettingId === w.id} style={secondary}>{resettingId === w.id ? "Sending…" : "Send Password Reset"}</button>}</article>)}{!filteredWorkers.length && <p style={{ color: C.muted }}>No workers found.</p>}</div></div>
    </section>}
    <style jsx global>{`.admin-grid{display:grid;grid-template-columns:minmax(230px,320px) minmax(0,1fr);gap:20px}.worker-grid{display:grid;grid-template-columns:minmax(280px,420px) minmax(0,1fr);gap:20px}.goal-fields{display:grid;grid-template-columns:minmax(180px,.7fr) minmax(260px,1.3fr);gap:12px}@media(max-width:760px){.admin-grid,.worker-grid,.goal-fields{grid-template-columns:1fr}main header{align-items:stretch!important;flex-direction:column}main header button{align-self:flex-start}}`}</style>
  </main>;
}

function CleAccountDetails({ participant, saveName }) {
  const [editing, setEditing] = useState(false), [busy, setBusy] = useState(false);
  const [name, setName] = useState(participant.cle_contact_name ?? ""), [message, setMessage] = useState("");
  const [pplId, setPplId] = useState(participant.cle_ppl_id || "");
  const currentName = participant.cle_contact_name || "";
  const canEdit = participant.cle_contact_name !== undefined && Boolean(participant.cle_email || participant.cle_auth_user_id);
  return <div style={{ marginBottom: 14, overflowWrap: "anywhere" }}>
    <p style={{ color: C.muted, margin: "0 0 5px" }}>
      <strong>CLE:</strong> {currentName || (participant.cle_email ? "Name not set" : "Not assigned")}
      {participant.cle_email && <> · {participant.cle_email}</>}{" "}
      {!editing && canEdit && <button type="button" style={smallButton} onClick={() => {
        setName(currentName); setPplId(participant.cle_ppl_id || ""); setMessage(""); setEditing(true);
      }}>{currentName ? "Edit CLE details" : "Add CLE name"}</button>}
    </p>
    {editing && <form onSubmit={async event => {
      event.preventDefault(); setBusy(true); setMessage("");
      try { const result = await saveName(name, name.trim() ? pplId : ""); setMessage(result.message); setEditing(false); }
      catch (error) { setMessage(error.message); } finally { setBusy(false); }
    }} style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", gap: 8 }}>
      <label style={{ fontWeight: 700 }}>CLE name<input style={{ ...input, display: "block" }} autoFocus
        maxLength={130} value={name} placeholder="Full name as it appears with PPL" disabled={busy}
        onChange={event => setName(event.target.value)} /></label>
      <label style={{ fontWeight: 700 }}>CLE PPL ID<input style={{ ...input, display: "block" }}
        maxLength={30} value={pplId} placeholder="Only needed if the CLE claims mileage" disabled={busy}
        onChange={event => setPplId(event.target.value)} /></label>
      <button type="submit" style={smallButton} disabled={busy}>Save name</button>
      <button type="button" style={smallButton} disabled={busy} onClick={() => { setEditing(false); setMessage(""); }}>Cancel</button>
    </form>}
    {message && <p role="status" style={{ margin: "5px 0", color: C.muted }}>{message}</p>}
  </div>;
}

function Summary({ value, label }) { return <div className="dn-stat"><strong>{value}</strong><span>{label}</span></div>; }
function Field({ label, children }) { return <label style={{ display: "grid", gap: 6, marginBottom: 13 }}><strong>{label}</strong>{children}</label>; }

const smallButton = { minHeight: 34, padding: "5px 9px", borderRadius: 7, border: `1px solid ${C.border}`, background: "var(--dn-legacy-panel, white)", color: C.ink, fontWeight: 700, cursor: "pointer" };
const tag = { display: "inline-block", margin: "7px 6px 0 0", padding: "3px 7px", borderRadius: 12, background: C.pale, color: C.muted, fontSize: 12, border: `1px solid ${C.border}` };
const checkLabel = { display: "flex", alignItems: "center", gap: 9, margin: "12px 0", fontWeight: 600 };
const summaryStyle = { cursor: "pointer", fontSize: 23, fontWeight: 800, color: C.ink, marginBottom: 10 };
