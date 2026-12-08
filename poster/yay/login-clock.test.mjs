import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOGIN_LIFETIME_MS, loginRefreshDue, readLoginAt, writeLoginAt } from "./login-clock.mjs";

const H = 60 * 60 * 1000;
const cycleMs = 15 * 60 * 1000;

test("ログインした時刻が分からなければ、自分からは入り直さない（切れてから入り直す今までの動き）", () => {
  assert.equal(loginRefreshDue({ loginAt: null, now: Date.now(), cycleMs }), false);
});

test("次の周回の途中で切れる前に入り直す（12/7 23:23 にログイン → 12/8 22:53 からは入り直す）", () => {
  const loginAt = Date.parse("2026-12-07T23:23:28+09:00");
  assert.equal(loginRefreshDue({ loginAt, now: Date.parse("2026-12-08T22:50:00+09:00"), cycleMs }), false);
  assert.equal(loginRefreshDue({ loginAt, now: Date.parse("2026-12-08T22:54:00+09:00"), cycleMs }), true);
  // 実際に切れたのは 23:23:56。その周回より前に入り直せている
  assert.ok(loginAt + LOGIN_LIFETIME_MS - cycleMs - 15 * 60 * 1000 < Date.parse("2026-12-08T23:23:56+09:00") - cycleMs);
});

test("入り直した直後は、また入り直さない", () => {
  const now = Date.now();
  assert.equal(loginRefreshDue({ loginAt: now - H, now, cycleMs }), false);
});

test("控えを書いて読める・壊れた控えは null", () => {
  const dir = mkdtempSync(join(tmpdir(), "login-clock-"));
  const file = join(dir, "login.json");
  assert.equal(readLoginAt(file), null);
  writeLoginAt(file, Date.parse("2026-12-08T14:30:07Z"));
  assert.equal(readLoginAt(file), Date.parse("2026-12-08T14:30:07Z"));
  writeFileSync(file, "{壊れた");
  assert.equal(readLoginAt(file), null);
  writeFileSync(file, JSON.stringify({ at: "いつか" }));
  assert.equal(readLoginAt(file), null);
});
