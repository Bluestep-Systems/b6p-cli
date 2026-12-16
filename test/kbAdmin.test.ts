import { test } from "node:test";
import assert from "node:assert/strict";
import { accessText, describeDetail, parseAccess, publicWarning } from "../src/commands/kb";

test("parseAccess takes public, private, true-supers (or its old name fleet-supers) and supers, nothing, and refuses the rest", () => {
  assert.deepEqual(parseAccess(undefined), { ok: true, access: undefined });
  assert.deepEqual(parseAccess("public"), { ok: true, access: "public" });
  assert.deepEqual(parseAccess("private"), { ok: true, access: "private" });
  assert.deepEqual(parseAccess("true-supers"), { ok: true, access: "true-supers" });
  assert.deepEqual(parseAccess("fleet-supers"), { ok: true, access: "true-supers" });
  assert.deepEqual(parseAccess("supers"), { ok: true, access: "supers" });
  for (const bad of [
    "Public",
    "Supers",
    "fleet_supers",
    "fleet-supers ",
    "true_supers",
    "True-Supers",
    "toString",
    "world",
    "",
  ]) {
    assert.equal(parseAccess(bad).ok, false);
  }
});

const base = {
  id: "i",
  ref: "global/docs",
  name: "docs",
  title: "Docs",
  liveBranch: "master",
  gitUrl: "https://g/x.git",
};

test("accessText: not reported when absent, unknown for an unknown kind, never public by guess", () => {
  assert.match(accessText(undefined), /^not reported/);
  assert.match(accessText({ kind: "unknown", rawKind: "scoped", raw: { kind: "scoped" } }), /^unknown .*update b6p/);
  assert.match(accessText({ kind: "unknown", rawKind: null, raw: 5 }), /^unknown/);
  assert.equal(accessText({ kind: "true-supers" }), "true-supers");
  assert.equal(accessText({ kind: "supers" }), "supers");
  assert.equal(accessText({ kind: "public" }), "public");
  assert.equal(accessText({ kind: "private" }), "private");
});

test("describeDetail and publicWarning say what matters", () => {
  assert.match(describeDetail(base), /access: not reported/);
  assert.match(describeDetail({ ...base, access: { kind: "public" } }), /access: public/);
  const warning = publicWarning("docs");
  assert.match(warning, /Anyone on the internet will be able to read docs with no sign-in/);
  assert.match(warning, /every commit reachable from its live branch, including files since deleted from it/);
  assert.match(warning, /Anything that was ever committed there becomes public/);
});

test("describeDetail prints the internal kinds by name", () => {
  assert.match(describeDetail({ ...base, access: { kind: "true-supers" } }), /access: true-supers/);
  assert.match(describeDetail({ ...base, access: { kind: "supers" } }), /access: supers/);
});

test("the unknown-kind refusal of parseAccess names every accepted kind", () => {
  const r = parseAccess("nope");
  assert.ok(!r.ok);
  assert.match(r.message, /public, private, true-supers or supers/);
  assert.ok(!r.message.includes("fleet-supers"), "the old name is accepted, never offered");
});
