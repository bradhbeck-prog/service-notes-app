import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { blocks, ihcs } from "./fixtures/continuous-service-blocks.mjs";

// Optional isolated migration test. Never points at a hosted database.
test("mileage migration finalizes one log atomically and keeps billing records private", {
  skip: !process.env.DREAMNOTE_TEST_PGLITE,
}, async () => {
  const { PGlite } = await import(pathToFileURL(process.env.DREAMNOTE_TEST_PGLITE));
  const db = new PGlite();
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const [workspace, participant, worker, user, note, wrongParticipant] = [1, 2, 3, 4, 5, 6].map(id);
  const draftTrips = JSON.stringify([{ origin: "1 Example Rd", destination: "2 Example Rd", miles: 5 }]);
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create table workspaces (id uuid primary key);
      create table participants (id uuid primary key, workspace_id uuid not null references workspaces, active boolean not null);
      create table workspace_memberships (workspace_id uuid not null, user_id uuid not null, role text not null, active boolean not null);
      create table workers (id uuid primary key, auth_user_id uuid not null, active boolean not null);
      create table worker_participants (participant_id uuid not null references participants, worker_id uuid not null references workers);
      create table service_notes (
        id uuid primary key, participant_id uuid references participants, worker_id uuid references workers,
        signature_attested boolean, signed_at timestamptz, signed_by_user_id uuid, status text,
        date_completed date, shift_date date, shift_end_date date,
        time_in time, time_out time,
        late_submission_reason text, service text, worker_signature_mode text, worker_drawn_signature text
      );
      grant select, insert, update, delete on all tables in schema public to service_role;
      insert into workspaces values ('${workspace}');
      insert into workers values ('${worker}', '${user}', true);
      insert into participants values ('${participant}', '${workspace}', true), ('${wrongParticipant}', '${workspace}', true);
      insert into worker_participants values ('${participant}', '${worker}');
      insert into service_notes (id, participant_id, worker_id, status, shift_date, shift_end_date, service, worker_signature_mode, worker_drawn_signature)
        values ('${note}', '${participant}', '${worker}', 'draft', '2026-11-29', '2026-11-29', 'Day Respite', 'draw', 'drawn-test');
    `);
    await db.exec(await readFile(new URL("../outputs/DreamNote-Transportation-Mileage.sql", import.meta.url), "utf8"));
    for (const file of ["DreamNote-Continuous-Service-Notes.sql", "DreamNote-Dated-Note-Mileage.sql"]) {
      await db.exec(await readFile(new URL(`../outputs/${file}`, import.meta.url), "utf8"));
    }
    await db.exec("update service_notes set time_in='09:00', time_out='14:00'");
    await db.exec(`
      insert into mileage_participants(participant_id, first_name, last_name, ppl_id, home_address, enabled)
        values ('${participant}', 'Jordan', 'Sample', 'P001', '10 Example Rd', true);
      insert into mileage_workers values ('${workspace}', '${worker}', 'Jamie', 'Sample', 'W002');
    `);
    await db.exec("set role authenticated");
    await assert.rejects(db.query("select * from mileage_logs"), /permission denied/);
    await assert.rejects(db.query("select * from mileage_participants"), /permission denied/);
    await assert.rejects(db.query("select * from mileage_workers"), /permission denied/);
    await assert.rejects(db.query("select * from mileage_drafts"), /permission denied/);
    await assert.rejects(db.query("select * from mileage_saved_routes"), /permission denied/);
    await assert.rejects(db.query("select * from mileage_pilot_participants"), /permission denied/);
    await assert.rejects(db.query("select dreamnote_save_mileage_draft($1,$2,$3,$4)", [note, participant, worker, draftTrips]), /permission denied/);
    await assert.rejects(db.query("select * from dreamnote_mileage_route_suggestions($1,$2,$3,$4,$5)",
      [participant, worker, user, "1 Example Rd", "2 Example Rd"]), /permission denied/);
    await db.exec("reset role; set role service_role");
    await assert.rejects(db.query("update mileage_participants set cle_printed_name = 'Unbound Name'"), /mileage_cle_signing_name_pair/);
    await db.query("update mileage_participants set cle_printed_name = 'Test Signer', cle_signer_user_id = $1", [user]);
    const save = p => db.query("select dreamnote_save_mileage_draft($1,$2,$3,$4) as saved", [note, p, worker, draftTrips]);
    assert.equal((await save(wrongParticipant)).rows[0].saved, false);
    assert.equal((await save(participant)).rows[0].saved, true);
    const finalize = signature => db.query("select * from dreamnote_submit_note_with_mileage($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [note, participant, worker, user, "2026-11-29", "2026-11-30T02:30:00Z", null, signature, draftTrips]);
    await assert.rejects(finalize("wrong-signature"), /signed draft/);
    assert.equal((await db.query("select status from service_notes")).rows[0].status, "draft");
    assert.equal((await db.query("select * from mileage_logs")).rows.length, 0);
    assert.equal((await finalize("drawn-test")).rows[0].id, note);
    assert.equal((await db.query("select status from service_notes")).rows[0].status, "submitted");
    assert.equal((await db.query("select * from mileage_drafts")).rows.length, 0);
    assert.equal((await save(participant)).rows[0].saved, false);
    await assert.rejects(finalize("drawn-test"));
    const { rows: logs } = await db.query("select * from mileage_logs");
    assert.equal(logs.length, 1);
    assert.equal(logs[0].participant_identity.ppl_id, "P001");
    assert.equal(logs[0].cle_signed_at, null);
    assert.equal(logs[0].delivery_status, "not_sent");

    const routes = (p, from, to = "", login = user) =>
      db.query("select * from dreamnote_mileage_route_suggestions($1,$2,$3,$4,$5)", [p, worker, login, from, to]);
    assert.equal((await routes(participant, "1 Example Rd")).rows.length, 0, "An unsigned log never supplies miles");
    await db.query(`insert into mileage_saved_routes (participant_id,origin,destination,origin_key,destination_key,label,distance)
      values ($1, '123 Home Rd', 'Stop 12', '123 home rd', 'stop 12', 'Pharmacy', '4.5')`, [participant]);
    assert.deepEqual((await routes(participant, "123 Home Rd", "Stop 12")).rows[0], {
      destination: "Stop 12", distance: "4.5", matches_destination: true,
      saved: true, label: "Pharmacy", from_approved_log: false,
    });
    const seedLog = async (n, p, date, origin, destination, distance, approved = true) => {
      await db.query("insert into service_notes (id, participant_id, worker_id, status) values ($1,$2,$3,'submitted')", [id(n), p, worker]);
      await db.query(`insert into mileage_logs
        (note_id, participant_id, worker_id, service_date, trips, worker_identity, participant_identity, worker_signature,
         worker_signed_at, worker_signed_by, cle_signed_at) values ($1,$2,$3,$4,$5,'{}','{}','drawn-test',now(),$6,$7)`,
        [id(n), p, worker, date, JSON.stringify([{ origin, destination, miles: Math.floor(Number(distance)), reportedDistance: distance }]),
          user, approved ? "2026-11-30T18:00:00Z" : null]);
    };
    for (let i = 1; i <= 12; i++) {
      await seedLog(20 + i, participant, `2026-11-${String(i).padStart(2, "0")}`, "123 Home Rd", `Stop ${i}`, "5");
    }
    await seedLog(40, participant, "2026-11-20", "123 Home Rd", "STOP 12", "5.9");
    await seedLog(41, participant, "2026-11-21", "123 Home Rd", "Stop 12", "9", false);
    await seedLog(42, participant, "2026-11-22", "Stop 12", "123 Home Rd", "6");
    await seedLog(43, wrongParticipant, "2026-11-23", "123 Home Rd", "Other participant stop", "7");
    const all = (await routes(participant, "  123   HOME RD  ")).rows;
    const recent = all.filter(row => !row.saved);
    assert.equal(recent.length, 10);
    assert.equal(recent[0].destination, "STOP 12");
    assert.equal(recent[0].distance, "5.9");
    assert.equal(all.find(row => row.saved).distance, "5.9");
    assert.equal(all.find(row => row.saved).from_approved_log, true);
    assert.equal(recent.some(row => row.destination === "Other participant stop"), false);
    const older = (await routes(participant, "123 Home Rd", "Stop 1")).rows;
    assert.equal(older.length, 12);
    assert.deepEqual(older.find(row => row.matches_destination), {
      destination: "Stop 1", distance: "5", matches_destination: true, saved: false, label: "", from_approved_log: true,
    });
    assert.equal((await routes(participant, "Stop 12", "123 Home Rd")).rows[0].distance, "6");
    assert.equal((await routes(wrongParticipant, "123 Home Rd")).rows.length, 0);
    assert.equal((await routes(participant, "123 Home Rd", "", id(999))).rows.length, 0);

    const nightNote = id(44);
    await db.query("update participants set continuous_notes_enabled = true where id = $1", [participant]);
    await db.query(`insert into service_notes (id, participant_id, worker_id, status, shift_date, shift_end_date,
      time_in, time_out, service, service_segments, worker_signature_mode, worker_drawn_signature)
      values ($1, $2, $3, 'draft', '2026-11-13', '2026-11-14', '21:00', '09:00', $4, $5, 'draw', 'drawn-test')`,
      [nightNote, participant, worker, ihcs, JSON.stringify(blocks)]);
    const submitNight = trips => db.query("select * from dreamnote_submit_note_with_mileage($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [nightNote, participant, worker, user, "2026-11-14", "2026-11-14T20:30:00Z", null, "drawn-test", JSON.stringify(trips)]);
    const [leg] = JSON.parse(draftTrips);
    await assert.rejects(submitNight([leg]), /trip date/i);
    await assert.rejects(submitNight([{ ...leg, serviceDate: "2026-11-15" }]), /trip date/i);
    assert.equal((await db.query("select * from mileage_logs where note_id = $1", [nightNote])).rows.length, 0);
    const dated = [{ ...leg, serviceDate: "2026-11-14" }, { ...leg, serviceDate: "2026-11-13" }];
    assert.equal((await submitNight(dated)).rows[0].id, nightNote);
    const nightLogs = (await db.query("select service_date::text, trips from mileage_logs where note_id = $1", [nightNote])).rows;
    assert.deepEqual(nightLogs, [{ service_date: "2026-11-13", trips: dated }]);
    await db.query("update mileage_participants set enabled = false where participant_id = $1", [participant]);
    assert.equal((await routes(participant, "123 Home Rd")).rows.length, 0);

    await db.exec("reset role");
    await db.exec("alter table participants add column cle_email text, add column cle_auth_user_id uuid");
    await db.query("update participants set cle_email = 'sample@example.invalid', cle_auth_user_id = $1 where id = $2", [user, participant]);
    await db.query("insert into workspace_memberships values ($1,$2,'admin',true)", [workspace, id(50)]);
    for (const file of ["DreamNote-CLE-Account-Names.sql", "DreamNote-Mileage-CLE-Pilot.sql", "DreamNote-Mileage-Delivery-Failsafe.sql"]) {
      await db.exec(await readFile(new URL(`../outputs/${file}`, import.meta.url), "utf8"));
    }
    await db.exec("set role authenticated");
    await assert.rejects(db.query("select * from mileage_cle_logs"), /permission denied/);
    await assert.rejects(db.query("select * from mileage_signed_history"), /permission denied/);
    await assert.rejects(db.query("select dreamnote_admin_set_mileage($1,$2,$3)", [participant, id(50), true]), /permission denied/);
    await db.exec("reset role; set role service_role");
    assert.equal((await db.query("select signed_pdf_seal from mileage_logs where note_id = $1", [note])).rows[0].signed_pdf_seal, null);
    await assert.rejects(db.query("update mileage_logs set signed_pdf_seal = 'invalid' where note_id = $1", [note]), /check constraint/);
    await db.query("update mileage_logs set signed_pdf_seal = $1 where note_id = $2", ["a".repeat(64), note]);
    const enroll = async (actor, enabled) => (await db.query(
      "select dreamnote_admin_set_mileage($1,$2,$3) as saved", [participant, actor, enabled])).rows[0].saved;
    assert.equal(await enroll(id(51), true), false);
    assert.equal((await db.query("select * from mileage_pilot_participants")).rows.length, 0);
    assert.equal(await enroll(id(50), null), true, "A family can use CLE mileage without enabling workers");
    assert.equal((await db.query("select enabled from mileage_participants")).rows[0].enabled, false);
    assert.equal(await enroll(id(50), true), true);
    assert.equal((await db.query("select enabled from mileage_participants")).rows[0].enabled, true);
    assert.equal(await enroll(id(50), false), true);
    assert.equal((await db.query("select * from mileage_pilot_participants")).rows.length, 1);
    assert.equal((await db.query("select dreamnote_set_cle_mileage_contact($1,$2,$3,$4,$5,$6) as saved",
      [participant, workspace, "sample@example.invalid", user, "Test Signer", "CLE001"])).rows[0].saved, true);
    const createClaim = async (login, date = "2025-11-29", pplId = "CLE001") => (await db.query(
      "select dreamnote_create_cle_mileage($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as saved", [id(51), participant, login,
        date, "Test Signer", pplId, JSON.stringify({ first_name: "Jordan", last_name: "Sample", ppl_id: "P001" }),
        JSON.stringify([{ origin: "1 Example Rd", destination: "2 Example Rd", miles: 5, reportedDistance: "5.6" }]),
        "drawn", "2025-11-30T18:00:00Z", "private-pdf"])).rows[0].saved;
    assert.equal(await createClaim(id(51)), false, "Another account cannot sign");
    assert.equal(await createClaim(user, "2099-11-29"), false, "Future claims are rejected");
    assert.equal(await createClaim(user, "2025-11-29", "OtherID"), false, "The signed identity is verified at write");
    assert.equal(await createClaim(user), true);
    assert.equal(await createClaim(user), false, "Duplicate request leaves the existing claim untouched");
    assert.equal((await db.query("select count(*)::int as count from service_notes where id = $1", [id(51)])).rows[0].count, 0);
    assert.deepEqual((await db.query("select source, claimant_name from mileage_signed_history where note_id = $1", [id(51)])).rows,
      [{ source: "cle", claimant_name: "Test Signer" }]);
    const cleRoutes = (p, who) => db.query("select * from dreamnote_cle_mileage_route_suggestions($1,$2,$3,$4)",
      [p, who, "1 Example Rd", "2 Example Rd"]);
    assert.equal((await cleRoutes(participant, user)).rows[0].distance, "5.6");
    assert.equal((await cleRoutes(participant, id(51))).rows.length, 0);
    assert.equal((await cleRoutes(wrongParticipant, user)).rows.length, 0);
  } finally { await db.close(); }
});

test("CLE account names migrate, stay private, and follow only the matching CLE", {
  skip: !process.env.DREAMNOTE_TEST_PGLITE,
}, async () => {
  const { PGlite } = await import(pathToFileURL(process.env.DREAMNOTE_TEST_PGLITE));
  const { currentCleName } = await import("../lib/cle-account-name.mjs");
  const db = new PGlite();
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const [workspace, otherWorkspace, participant, pending, cle, formerCle, note] = [1, 2, 3, 4, 5, 6, 7].map(id);
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create table participants (id uuid primary key, workspace_id uuid not null, active boolean not null,
        cle_email text, cle_auth_user_id uuid);
      create table mileage_participants (participant_id uuid primary key, cle_printed_name text, cle_signer_user_id uuid);
      create table mileage_logs (note_id uuid primary key, cle_name text);
      insert into participants values
        ('${participant}', '${workspace}', true, ' CLE@EXAMPLE.TEST ', '${cle}'),
        ('${pending}', '${workspace}', true, 'pending@example.test', null);
      insert into mileage_participants values
        ('${participant}', 'Existing CLE', '${cle}'),
        ('${pending}', 'Former CLE', '${formerCle}');
      insert into mileage_logs values ('${note}', 'Original Signed Name');
      grant select, update on participants to service_role;
    `);
    await db.exec(await readFile(new URL("../outputs/DreamNote-CLE-Account-Names.sql", import.meta.url), "utf8"));
    await db.exec("set role authenticated");
    await assert.rejects(db.query("select * from participant_cle_contact_names"), /permission denied/);
    await assert.rejects(db.query("select dreamnote_set_cle_printed_name($1,$2,$3,$4,$5)",
      [participant, workspace, "cle@example.test", cle, "Blocked Name"]), /permission denied/);
    await db.exec("reset role; set role service_role");
    const save = async (p, w, email, user, name) => (await db.query(
      "select dreamnote_set_cle_printed_name($1,$2,$3,$4,$5) as saved", [p, w, email, user, name],
    )).rows[0].saved;
    const name = async p => {
      const { rows: [record] } = await db.query("select * from participants where id = $1", [p]);
      const { rows: [contact] } = await db.query("select * from participant_cle_contact_names where participant_id = $1", [p]);
      return currentCleName(record, contact);
    };
    assert.equal(await name(participant), "Existing CLE");
    assert.equal(await name(pending), "");
    assert.equal(await save(participant, otherWorkspace, "cle@example.test", cle, "Wrong Workspace"), false);
    assert.equal(await save(participant, workspace, "old@example.test", cle, "Wrong Email"), false);
    assert.equal(await save(participant, workspace, "cle@example.test", formerCle, "Wrong Account"), false);
    assert.equal(await save(pending, workspace, "pending@example.test", null, " New CLE "), true);
    assert.equal(await name(pending), "New CLE");
    await db.query("update participants set cle_auth_user_id = $1 where id = $2", [cle, pending]);
    assert.equal(await name(pending), "New CLE");
    await db.query("update participants set cle_auth_user_id = $1 where id = $2", [formerCle, pending]);
    assert.equal(await name(pending), "");
    await db.query("update participants set cle_email = 'replacement@example.test' where id = $1", [participant]);
    assert.equal(await name(participant), "");
    assert.equal(await save(participant, workspace, "replacement@example.test", cle, "Replacement CLE"), true);
    assert.equal(await name(participant), "Replacement CLE");
    assert.equal(await save(participant, workspace, "replacement@example.test", cle, ""), true);
    assert.equal(await name(participant), "");
    await db.exec("reset role");
    assert.equal((await db.query("select cle_name from mileage_logs")).rows[0].cle_name, "Original Signed Name");
  } finally { await db.close(); }
});
