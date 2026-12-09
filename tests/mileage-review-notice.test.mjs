import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mileageReviewPath, mileageReviewTarget } from "../lib/mileage-review-link.mjs";

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const participantId = uuid(10), id = uuid(20), cleId = uuid(30);
const source = (await readFile(new URL("../lib/mileage-email.js", import.meta.url), "utf8"))
  .replace('import { Resend } from "resend";', "function Resend(...args) { return new globalThis.reviewTestResend(...args); }")
  .replace(/from "(\.\/[^"]+\.mjs)"/g, (_, path) => "from " + JSON.stringify(new URL("../lib/" + path.slice(2), import.meta.url).href));
const { notifyMileageReview } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));

test("the review link survives sign-in and rejects an arbitrary redirect or nonworker log", () => {
  for (const source of ["worker", "worker-standalone"]) {
    const target = { participantId, id, source };
    const signedOut = new URL(mileageReviewPath(target, "/login"), "https://example.invalid");
    assert.equal(signedOut.pathname, "/login");
    assert.deepEqual(mileageReviewTarget(signedOut.searchParams), target);
    assert.ok(mileageReviewPath(mileageReviewTarget(signedOut.searchParams)).startsWith("/cle?"));
  }
  for (const params of ["redirect=https://example.invalid", `participantId=${participantId}&reviewMileage=${id}&source=cle`]) {
    assert.equal(mileageReviewTarget(new URLSearchParams(params)), null);
  }
});

test("new mileage emails only the verified CLE, with a private review link and the main signing instruction", async () => {
  const previousKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = "local-fixture";
  const sent = [];
  let confirmed = true, providerWorks = true;
  globalThis.reviewTestResend = class {
    emails = { send: async (...args) => {
      sent.push(args);
      return providerWorks ? { data: { id: "fixture" } } : { error: { message: "Failed" } };
    } };
  };
  const scopes = [];
  const db = {
    from(table) {
      assert.equal(table, "participants");
      const query = {
        select: () => query,
        eq: (...args) => { scopes.push(args); return query; },
        maybeSingle: async () => ({ data: { cle_auth_user_id: cleId, name: "Must never appear" } }),
      };
      return query;
    },
    auth: { admin: { getUserById: async lookup => {
      assert.equal(lookup, cleId);
      return { data: { user: { email: "cle@example.invalid", email_confirmed_at: confirmed ? "2026-12-01" : null } } };
    } } },
  };
  try {
    for (const source of ["worker", "worker-standalone"]) {
      assert.equal(await notifyMileageReview(db, participantId, id, source), true);
      const [message, options] = sent.at(-1);
      assert.equal(message.to, "cle@example.invalid");
      assert.equal(message.cc, undefined);
      assert.equal(message.attachments, undefined);
      assert.match(message.text, /Sign & email to PPL/);
      assert.doesNotMatch(message.text, /sign without sending|must never appear/i);
      assert.ok(message.text.includes("https://notes.supportsbroker.com" + mileageReviewPath({ participantId, id, source })));
      assert.match(options.idempotencyKey, /^mileage-review\//);
    }
    assert.notEqual(sent[0][1].idempotencyKey, sent[1][1].idempotencyKey);
    assert.deepEqual(scopes.slice(0, 2), [["id", participantId], ["active", true]]);
    confirmed = false;
    assert.equal(await notifyMileageReview(db, participantId, id), false);
    assert.equal(sent.length, 2);
    confirmed = true; providerWorks = false;
    assert.equal(await notifyMileageReview(db, participantId, id), false);
  } finally {
    if (previousKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousKey;
    delete globalThis.reviewTestResend;
  }
});
