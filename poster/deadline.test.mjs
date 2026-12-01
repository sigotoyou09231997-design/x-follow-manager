import { test } from "node:test";
import assert from "node:assert/strict";
import { HungError, hungPattern, withDeadline } from "./deadline.mjs";

test("期限内に終われば、その結果をそのまま返す", async () => {
  assert.equal(await withDeadline(Promise.resolve(7), 1000, "投稿"), 7);
});

test("期限内の失敗は、元のエラーのまま投げる（固まったとは見なさない）", async () => {
  await assert.rejects(withDeadline(Promise.reject(new Error("ログインが切れています")), 1000, "投稿"), /ログインが切れています/);
});

test("返ってこない操作は、期限で HungError にして投げる", async () => {
  const never = new Promise(() => {});
  const err = await withDeadline(never, 20, "投稿").catch((e) => e);
  assert.ok(err instanceof HungError);
  assert.match(err.message, hungPattern);
  assert.match(err.message, /^投稿が/);
});

test("打ち切ったあとで元の操作が失敗しても、プロセスは落ちない", async () => {
  let fail;
  const late = new Promise((_, reject) => (fail = reject));
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    await withDeadline(late, 10, "投稿").catch(() => {});
    fail(new Error("Target closed"));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
