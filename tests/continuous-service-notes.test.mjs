import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { goalAppliesToServices, nextServiceBlock, noteCoversDate, noteServiceNames, validateContinuousBlocks } from "../lib/continuous-service-notes.mjs";
import { blocks, ihcs, services } from "./fixtures/continuous-service-blocks.mjs";

test("keeps three contiguous services and the unsplit overnight block", () => {
  assert.deepEqual(validateContinuousBlocks(blocks, services), { segments: blocks, serviceIds: ["ihcs", "companion"] });
  assert.deepEqual(noteServiceNames({ service: ihcs, service_segments: blocks }), [ihcs, "Companion"]);
  assert.ok(noteCoversDate({ shift_date: "2026-11-13", shift_end_date: "2026-11-14" }, "2026-11-14"));
});

test("defaults a new block to the previous end without guessing its service or location", () => {
  const { key, ...next } = nextServiceBlock({ ...blocks[1], endDate: null });
  assert.ok(key);
  assert.deepEqual(next, { service: "", location: "", startDate: "2026-11-14", startTime: "07:00", endDate: null, endTime: "07:00" });
});

test("rejects gaps, overlaps, inactive services, unknown services and bad dates", () => {
  const updated = attributes => [blocks[0], { ...blocks[1], ...attributes }, blocks[2]];
  assert.match(validateContinuousBlocks(updated({ startTime: "23:01" }), services).error, /break/);
  assert.match(validateContinuousBlocks(updated({ startTime: "22:59" }), services).error, /overlaps/);
  assert.match(validateContinuousBlocks(updated({ endDate: "2026-11-31" }), services).error, /end date/);
  assert.match(validateContinuousBlocks(updated({ location: "" }), services).error, /where/);
  assert.match(validateContinuousBlocks(updated({ service: "Day Respite" }), services).error, /eligible/);
  assert.match(validateContinuousBlocks(blocks, [services[0], { ...services[1], active: false }]).error, /eligible/);
  assert.match(validateContinuousBlocks([blocks[0]], services).error, /between/);
});

test("one checklist includes each matching goal once and keeps legacy service ties", () => {
  const goals = [
    { id: "all" },
    { id: "home", applicable_service_ids: ["ihcs"] },
    { id: "overnight", participant_service_id: "companion", applicable_service_ids: [] },
    { id: "shared", applicable_service_ids: ["ihcs", "companion"] },
    { id: "other", applicable_service_ids: ["respite"], participant_service_id: "companion" },
  ];
  assert.deepEqual(goals.filter(goal => goalAppliesToServices(goal, ["ihcs", "companion"])).map(goal => goal.id),
    ["all", "home", "overnight", "shared"]);
  assert.deepEqual(goals.filter(goal => goalAppliesToServices(goal, ["ihcs"])).map(goal => goal.id), ["all", "home", "shared"]);
});

test("database update defaults to off and does not alter old signed notes", { skip: !process.env.DREAMNOTE_TEST_PGLITE }, async () => {
  const { PGlite } = await import(pathToFileURL(process.env.DREAMNOTE_TEST_PGLITE));
  const db = new PGlite();
  try {
    await db.exec(`create table participants (id int primary key);
      create table service_notes (id int primary key, status text);
      insert into participants values (1);
      insert into service_notes values (1, 'submitted');`);
    await db.exec(await readFile(new URL("../outputs/DreamNote-Continuous-Service-Notes.sql", import.meta.url), "utf8"));
    assert.deepEqual((await db.query("select * from participants")).rows, [{ id: 1, continuous_notes_enabled: false }]);
    assert.deepEqual((await db.query("select * from service_notes")).rows, [{ id: 1, status: "submitted", service_segments: null }]);
    await db.query("insert into service_notes values (2, 'draft', $1::jsonb)", [JSON.stringify(blocks)]);
    await assert.rejects(db.query("insert into service_notes values (3, 'draft', '[]')"), { code: "23514" });
    assert.deepEqual((await db.query("select service_segments from service_notes where id = 2")).rows[0].service_segments, blocks);
  } finally {
    await db.close();
  }
});
