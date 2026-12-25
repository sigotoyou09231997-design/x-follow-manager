import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { intervalNow, isAwake, readAwakeUntil } from "./awake.mjs";

const NOW = Date.parse("2026-12-26T03:30:00+09:00");
const UNTIL = Date.parse("2026-12-26T08:00:00+09:00");
const idle = { idle: true, paused: true, pausedAt: null };

test("時間帯の休みは、印が有効なあいだだけ無視する", () => {
  assert.equal(isAwake(idle, UNTIL, NOW), true);
  assert.equal(isAwake(idle, UNTIL, UNTIL), false);
  assert.equal(isAwake(idle, 0, NOW), false);
});

test("画面で止めた分と、休みでない返事には効かない", () => {
  assert.equal(isAwake({ ...idle, pausedAt: "2026-12-25T00:00:00Z" }, UNTIL, NOW), false);
  assert.equal(isAwake({ idle: false, paused: false, pausedAt: null }, UNTIL, NOW), false);
});

test("印のファイルは時刻として読み、無い・壊れているときは 0", () => {
  const dir = mkdtempSync(join(tmpdir(), "awake-"));
  const file = join(dir, "AWAKE");
  assert.equal(readAwakeUntil(file), 0);
  writeFileSync(file, "2026-12-26T08:00:00+09:00\n");
  assert.equal(readAwakeUntil(file), UNTIL);
  writeFileSync(file, "あとで");
  assert.equal(readAwakeUntil(file), 0);
});

test("間隔は、印が有効なあいだだけ差し替える", () => {
  const file = join(mkdtempSync(join(tmpdir(), "awake-")), "AWAKE");
  assert.equal(intervalNow(file, 1800, NOW), 1800);
  writeFileSync(file, "2026-12-26T08:00:00+09:00 1200\n");
  assert.equal(readAwakeUntil(file), UNTIL);
  assert.equal(intervalNow(file, 1800, NOW), 1200);
  assert.equal(intervalNow(file, 1800, UNTIL), 1800);
  writeFileSync(file, "2026-12-26T08:00:00+09:00");
  assert.equal(intervalNow(file, 1800, NOW), 1800);
});
