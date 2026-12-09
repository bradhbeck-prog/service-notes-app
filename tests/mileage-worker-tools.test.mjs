import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { knownMileageTripFields } from "../lib/mileage.mjs";
import { listOwnedSharedMileageRoutes, listPersonalMileageRoutes, parsePersonalMileageRoute } from "../lib/mileage-worker-tools.mjs";

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const [workspace, participant, worker, workerLogin, cle, claim, goal, other] = [1, 2, 3, 4, 5, 6, 7, 8].map(id);
const draft = { origin: "1 Fiction Road", destination: "2 Example Ave", distance: "5.5", goalId: goal };
const route = { id: id(12), ...draft, label: "Grocery run", personal: true };

test("personal routes validate and use either direction with the driver's editable miles", () => {
  assert.ok(parsePersonalMileageRoute({ ...route, destination: " 1   Fiction road " }).error);
  assert.ok(parsePersonalMileageRoute({ ...route, distance: "-5" }).error);
  assert.equal(parsePersonalMileageRoute(route).route.distance, "5.5");
  assert.equal(knownMileageTripFields({}, route, true, [route]).distance, "5.5");
  assert.equal(knownMileageTripFields({}, route, true, [
    route, { origin: route.destination, destination: route.origin, distance: "6" },
  ]).distance, "6");
});

test("the personal route query scopes both worker and participant", async () => {
  const filters = [];
  const query = { select: () => query, eq: (...pair) => { filters.push(pair); return query; }, order: () => query };
  const tables = [];
  const db = { from(name) { tables.push(name); return query; } };
  await listPersonalMileageRoutes({ db, participant: { id: participant }, worker: { id: worker } });
  await listOwnedSharedMileageRoutes({ db, participant: { id: participant }, worker: { id: worker } });
  assert.deepEqual(tables, ["mileage_worker_saved_routes", "mileage_saved_routes"]);
  assert.deepEqual(filters, [["participant_id", participant], ["worker_id", worker],
    ["participant_id", participant], ["created_by_worker_id", worker]]);
});

test("standalone submit requires a date, independent goal validation and attestation; no fake note is created", async () => {
  let writes = [], canOpen = true;
  const goalRows = [
    { id: goal, goal_label: "Grocery shopping", participant_id: participant, active: true, show_in_worker_mileage: true },
    { id: other, goal_label: "Wash dishes", participant_id: participant, active: true, show_in_worker_mileage: false },
    { id: id(9), goal_label: "Inactive outing", participant_id: participant, active: false, show_in_worker_mileage: true },
    { id: id(10), goal_label: "Another participant's outing", participant_id: other, active: true, show_in_worker_mileage: true },
  ];
  globalThis.testMileageWorkerCtx = { db: { from(name) {
    const filters = [];
    const chain = { select: () => chain, eq: (...pair) => { filters.push(pair); return chain; }, order: () => chain, maybeSingle: async () => ({
      data: name === "mileage_participants" ? { enabled: true } : { worker_id: worker },
    }), then: resolve => {
      if (["mileage_worker_saved_routes", "mileage_saved_routes"].includes(name)) return resolve({ data: [] });
      assert.equal(name, "participant_goals");
      return resolve({ data: goalRows.filter(row => filters.every(([key, value]) => row[key] === value))
        .map(({ id, goal_label }) => ({ id, goal_label })) });
    } };
    return chain;
  }, rpc: async (...args) => { writes.push(args); return { data: args[0] === "dreamnote_worker_shared_mileage_route" ? "saved" : true }; } }, user: { id: workerLogin },
  participant: { id: participant, workspace_id: workspace }, worker: { id: worker } };
  globalThis.testMileageWorkerAccess = () => canOpen ? globalThis.testMileageWorkerCtx : { response: Response.json({}, { status: 403 }) };
  const source = (await readFile(new URL("../app/api/mileage/worker-tools/route.js", import.meta.url), "utf8"))
    .replace(/^import .*mileage-access\.js";$/m,
      "const mileageAccess = (...args) => globalThis.testMileageWorkerAccess(...args); const json = (body, status) => Response.json(body, { status });")
    .replace(/^import .*mileage-signature\.mjs";$/m, 'const normalizeMileageSignature = value => value === "fixture" ? value : null;')
    .replace(/^import .*mileage-email\.js";$/m, 'const mileageReviewWarning = "Check with your CLE."; const notifyMileageReview = async (...args) => { globalThis.workerReviewNotices.push(args.slice(1)); return true; };')
    .replace(/from "\.\.\/\.\.\/\.\.\/\.\.\/lib\/([^"]+\.mjs)"/g,
      (_, file) => "from " + JSON.stringify(new URL("../lib/" + file, import.meta.url).href));
  const { GET, POST } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
  const original = process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED;
  const post = fields => POST(new Request("https://test.invalid", { method: "POST", body: JSON.stringify({
    action: "submit-log", claimId: claim, participantId: participant, serviceDate: "2026-11-01",
    attested: true, notAlreadyLogged: true, signature: "fixture", trips: [draft], ...fields,
  }) }));
  try {
    globalThis.workerReviewNotices = [];
    process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED = "false";
    assert.equal((await post({})).status, 404);
    process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED = "true";
    canOpen = false;
    assert.equal((await post({})).status, 403);
    canOpen = true;
    assert.deepEqual(await (await GET(new Request("https://test.invalid?status=1&participantId=" + participant))).json(), { ready: true });
    const mileage = await (await GET(new Request("https://test.invalid?participantId=" + participant))).json();
    assert.deepEqual(mileage.goals, [{ id: goal, goal_label: "Grocery shopping" }]);
    assert.equal((await post({ notAlreadyLogged: false })).status, 400);
    assert.equal((await post({ signature: "" })).status, 400);
    assert.equal((await post({ serviceDate: "2099-09-09" })).status, 400);
    assert.equal((await post({ trips: [{ ...draft, goalId: other }] })).status, 400);
    assert.equal((await post({ trips: [{ ...draft, goalId: id(9) }] })).status, 400);
    assert.equal((await post({ trips: [{ ...draft, goalId: id(10) }] })).status, 400);
    assert.equal(writes.length, 0);
    assert.equal((await post({ noteId: other, workerId: other })).status, 200);
    assert.equal(writes.length, 1);
    assert.deepEqual(globalThis.workerReviewNotices, [[participant, claim, "worker-standalone"]]);
    const [[action, args]] = writes;
    assert.equal(action, "dreamnote_create_worker_mileage_claim");
    assert.equal(args.p_worker_id, worker);
    assert.equal(args.p_id, claim);
    assert.equal(args.p_trips[0].miles, 5);
    assert.equal(args.p_trips[0].purpose, "Grocery shopping");
    assert.ok(!("p_note_id" in args));
    writes = [];
    assert.equal((await post({ action: "save-route", ...draft })).status, 409, "stale clients must never accidentally publish");
    assert.equal((await post({ action: "share-route", routeId: route.id })).status, 400);
    assert.equal(writes.length, 0);
    assert.equal((await post({ action: "save-route", ...draft, shareWithTeam: true })).status, 200);
    assert.equal(writes.length, 1);
    const [[shareAction, shareArgs]] = writes;
    assert.equal(shareAction, "dreamnote_worker_shared_mileage_route");
    assert.equal(shareArgs.p_action, "save");
    assert.equal(shareArgs.p_worker_id, worker);
    assert.equal(shareArgs.p_participant_id, participant);
  } finally {
    if (original === undefined) delete process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED;
    else process.env.DREAMNOTE_WORKER_MILEAGE_TOOLS_ENABLED = original;
    delete globalThis.testMileageWorkerCtx;
    delete globalThis.testMileageWorkerAccess;
    delete globalThis.workerReviewNotices;
  }
});

test("standalone mileage migration enforces enrollment, immutable claims and CLE-only approval", {
  skip: !process.env.DREAMNOTE_TEST_PGLITE,
}, async () => {
  const { PGlite } = await import(pathToFileURL(process.env.DREAMNOTE_TEST_PGLITE));
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create table participants (id uuid primary key, active boolean, workspace_id uuid, cle_auth_user_id uuid);
      create table participant_goals (id uuid primary key, participant_id uuid, active boolean);
      create table workers (id uuid primary key, auth_user_id uuid, active boolean);
      create table worker_participants (participant_id uuid, worker_id uuid);
      create table mileage_pilot_participants (participant_id uuid);
      create table mileage_participants (participant_id uuid, enabled boolean, first_name text, last_name text, ppl_id text);
      create table mileage_workers (workspace_id uuid, worker_id uuid, first_name text, last_name text, ppl_id text);
      create table mileage_saved_routes (id uuid primary key default gen_random_uuid(), participant_id uuid,
        origin text not null, destination text not null, origin_key text not null, destination_key text not null,
        label text not null default '', distance text not null, unique(participant_id,origin_key,destination_key));
      alter table mileage_saved_routes enable row level security;
      create table mileage_logs (note_id uuid, participant_id uuid, service_date date, worker_identity jsonb,
        trips jsonb, cle_signed_at timestamptz, delivery_status text, cle_signed_by uuid);
      create table mileage_cle_logs (id uuid, participant_id uuid, service_date date, claimant_name text, trips jsonb,
        cle_signed_at timestamptz, cle_signed_by uuid, signed_pdf text);
      create function dreamnote_create_cle_mileage(uuid,uuid,uuid,date,text,text,jsonb,jsonb,text,timestamptz,text)
        returns boolean language plpgsql as $$
        begin
          if not exists(select 1 from participants p where p.id=$2 and p.cle_auth_user_id=$3) then return false; end if;
          if exists(select 1 from mileage_cle_logs where id=$1) then return false; end if;
          insert into mileage_cle_logs values($1,$2,$4,$5,$8,$10,$3,$11);
          return true;
        end $$;
      create table support_coordinator_participants (support_coordinator_id uuid, participant_id uuid);
      insert into support_coordinator_participants values ('${other}', '${participant}');
      grant select, update on all tables in schema public to service_role;
      grant insert on mileage_cle_logs to service_role;
      grant insert, delete on mileage_saved_routes to service_role;
      revoke update on mileage_pilot_participants from service_role;
      insert into participants values ('${participant}', true, '${workspace}', '${cle}');
      insert into participant_goals values ('${goal}', '${participant}', true);
      insert into workers values ('${worker}', '${workerLogin}', true);
      insert into worker_participants values ('${participant}', '${worker}');
      insert into mileage_pilot_participants values ('${participant}');
      insert into mileage_participants values ('${participant}', true, 'Fiction', 'Participant', 'P-1');
      insert into mileage_workers values ('${workspace}', '${worker}', 'Fiction', 'Worker', 'W-1');
    `);
    await db.exec(await readFile(new URL("../outputs/DreamNote-Worker-Mileage-Tools.sql", import.meta.url), "utf8"));
    await db.exec(await readFile(new URL("../outputs/DreamNote-Automatic-Mileage-Delivery.sql", import.meta.url), "utf8"));
    await db.exec(await readFile(new URL("../outputs/DreamNote-Coordinator-Supervisors.sql", import.meta.url), "utf8"));
    assert.deepEqual((await db.query("select ppl_auto_send from mileage_participants")).rows, [{ ppl_auto_send: false }]);
    assert.deepEqual((await db.query("select assignment_role, can_view_mileage from support_coordinator_participants")).rows,
      [{ assignment_role: "coordinator", can_view_mileage: false }]);
    const goalMigration = await readFile(new URL("../outputs/DreamNote-Worker-Mileage-Goal-Visibility.sql", import.meta.url), "utf8");
    await db.exec(goalMigration);
    const loadGoalVisibility = async goalId => (await db.query(
      "select active, show_in_worker_mileage from participant_goals where id = $1", [goalId],
    )).rows[0];
    assert.deepEqual(await loadGoalVisibility(goal), { active: true, show_in_worker_mileage: true });
    await db.query("update participant_goals set show_in_worker_mileage = false where id = $1", [goal]);
    await db.exec(goalMigration);
    assert.deepEqual(await loadGoalVisibility(goal), { active: true, show_in_worker_mileage: false });
    await db.query("insert into participant_goals (id, participant_id, active) values ($1, $2, true)", [other, participant]);
    assert.deepEqual(await loadGoalVisibility(other), { active: true, show_in_worker_mileage: true });
    const make = async (who, date = "2026-11-01", which = participant) => (await db.query(
      "select dreamnote_create_worker_mileage_claim($1,$2,$3,$4,$5,$6,$7,$8) as made",
      [claim, which, worker, who, date, JSON.stringify([draft]), "fixture", "2026-11-03T18:00:00Z"],
    )).rows[0].made;
    const sign = async (who, which = participant) => (await db.query(
      "select dreamnote_approve_worker_mileage_for_delivery($1,$2,$3,$4,$5,$6,$7,$8,$9) as signed",
      [claim, which, who, "Fiction CLE", "fixture", "2026-11-04T18:00:00Z", "fixture-pdf", "a".repeat(64), "test@example.invalid"],
    )).rows[0].signed;
    await db.exec("set role authenticated");
    await assert.rejects(db.query("select * from mileage_worker_claims"), /permission denied/);
    await assert.rejects(db.query("select * from mileage_worker_saved_routes"), /permission denied/);
    await assert.rejects(make(workerLogin), /permission denied/);
    await db.exec("reset role; set role service_role");
    assert.equal(await make(other), false);
    assert.equal(await make(workerLogin, "2026-11-09"), false);
    assert.equal(await make(workerLogin, "2026-11-01", other), false);
    assert.equal(await make(workerLogin), true);
    assert.equal(await make(workerLogin), false, "retry must not duplicate the claim");
    assert.deepEqual((await db.query("select worker_identity->>'ppl_id' as pid, cle_signed_at from mileage_worker_claims")).rows,
      [{ pid: "W-1", cle_signed_at: null }]);
    assert.deepEqual((await db.query("select source from mileage_signed_history")).rows, []);
    assert.equal(await sign(other), false);
    assert.equal(await sign(cle, other), false);
    assert.equal(await sign(cle), true);
    assert.equal(await sign(cle), false);
    assert.deepEqual((await db.query("select source, delivery_status from mileage_signed_history")).rows,
      [{ source: "worker-standalone", delivery_status: "not_sent" }]);
    await assert.rejects(db.query("update mileage_worker_claims set worker_signature = 'changed'"), /permission denied/);
    await db.exec("reset role");
    const legacy = parsePersonalMileageRoute(route).route;
    await db.query(`insert into mileage_worker_saved_routes(id,participant_id,worker_id,origin,destination,origin_key,destination_key,label,distance)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [route.id, participant, worker, legacy.origin, legacy.destination,
      legacy.origin_key, legacy.destination_key, legacy.label, legacy.distance]);
    await db.exec(await readFile(new URL("../outputs/DreamNote-Shared-Worker-Mileage-Routes.sql", import.meta.url), "utf8"));
    assert.equal((await db.query("select id from mileage_saved_routes")).rows.length, 0, "migration does not publish existing routes");
    const changeShared = async (action, { who = worker, login = workerLogin, pid = participant, routeId = route.id, values = legacy } = {}) => (await db.query(
      "select dreamnote_worker_shared_mileage_route($1,$2,$3,$4,$5,$6) as result",
      [pid, who, login, action, routeId, values ? JSON.stringify(values) : null],
    )).rows[0].result;
    const secondWorker = id(15), secondLogin = id(16);
    await db.query("insert into workers values ($1,$2,true)", [secondWorker, secondLogin]);
    await db.query("insert into worker_participants values ($1,$2)", [participant, secondWorker]);
    await db.query("insert into mileage_workers values ($1,$2,'Another','Worker','W-2')", [workspace, secondWorker]);
    await db.exec("set role authenticated");
    await assert.rejects(changeShared("share"), /permission denied/);
    await db.exec("reset role; set role service_role");
    assert.equal(await changeShared("share", { who: secondWorker, login: secondLogin }), "missing");
    assert.equal(await changeShared("share", { pid: other }), "not_allowed");
    assert.equal(await changeShared("share"), "shared");
    assert.equal((await db.query("select id from mileage_worker_saved_routes")).rows.length, 0);
    assert.deepEqual((await db.query("select participant_id,created_by_worker_id,distance from mileage_saved_routes")).rows,
      [{ participant_id: participant, created_by_worker_id: worker, distance: legacy.distance }]);
    assert.equal(await changeShared("save", { who: secondWorker, login: secondLogin }), "missing");
    assert.equal(await changeShared("remove", { who: secondWorker, login: secondLogin }), "missing");
    await assert.rejects(changeShared("save", { routeId: null }), /duplicate key/);
    const reversed = parsePersonalMileageRoute({ origin: legacy.destination, destination: legacy.origin, distance: "6" }).route;
    assert.equal(await changeShared("save", { who: secondWorker, login: secondLogin, routeId: null, values: reversed }), "saved");
    assert.equal(await changeShared("remove"), "removed");
    await db.exec("reset role");
    await db.query("delete from worker_participants where worker_id=$1", [secondWorker]);
    await db.exec("set role service_role");
    assert.equal(await changeShared("save", { who: secondWorker, login: secondLogin, routeId: null }), "not_allowed");
  } finally { await db.close(); }
});
