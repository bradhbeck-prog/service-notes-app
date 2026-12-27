import test from "node:test";
import assert from "node:assert/strict";
import { noteMileageDates, noteMileageUnavailableReason } from "../lib/mileage.mjs";
import { activitiesSupportPrompt } from "../lib/note-form-copy.mjs";

const block = { service: "In-Home and Community Supports", startDate: "2026-12-16",
  endDate: "2026-12-16", startTime: "09:00", endTime: "09:00" };

test("the initial matching shift times explain why mileage is not yet available", () => {
  assert.deepEqual(noteMileageDates([block]), []);
  assert.match(noteMileageUnavailableReason([block]), /end must be after the start/);
  assert.deepEqual(noteMileageDates([{ ...block, endTime: "10:00" }]), ["2026-12-16"]);
});

test("an ineligible service does not masquerade as a time entry problem", () => {
  const companion = { ...block, service: "Companion", endTime: "10:00" };
  assert.deepEqual(noteMileageDates([companion]), []);
  assert.match(noteMileageUnavailableReason([companion]), /service selected/);
  assert.match(noteMileageUnavailableReason([{ ...block, service: "" }]), /choose the service/i);
});

test("the shared Activities & Support prompt asks workers to name places", () => {
  assert.match(activitiesSupportPrompt, /Name any community places visited/);
});
